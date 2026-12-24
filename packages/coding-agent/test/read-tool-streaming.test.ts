import { createReadStream, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReadTool } from "../src/core/tools/read.ts";

// 这些 case 都要求文件 > 10MB(流式路径阈值),覆盖大文件的范围读、越界、首行超限、
// 以及设备/二进制护栏;小文件行为由 test/tools.test.ts 里原有 case 覆盖。

const readTool = createReadTool(process.cwd());
// 700000 行 + 末尾换行 = 700001 行(split("\n") 语义)。
const BIG_LINES = 700_000;
const BIG_TOTAL_LINES = BIG_LINES + 1;

function getTextOutput(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n");
}

let dir: string;

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "lingcode-read-"));
	// 11.2MB:16 字节一行,远超 10MB 阈值。
	const lines = new Array<string>(BIG_LINES);
	for (let index = 0; index < BIG_LINES; index++) {
		lines[index] = `${String(index).padStart(8, "0")}line-x\n`;
	}
	writeFileSync(join(dir, "big-lines.txt"), lines.join(""));
	writeFileSync(join(dir, "big-single-line.txt"), "x".repeat(12 * 1024 * 1024));
	writeFileSync(join(dir, "big-byte-limit.txt"), `${"y".repeat(199)}\n`.repeat(60_000));
});

afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("大文件流式读", () => {
	it("默认读前 2000 行,并给出精确总行数", async () => {
		const result = await readTool.execute("big-1", { file_path: join(dir, "big-lines.txt") });
		const output = getTextOutput(result);

		expect(output).toContain("[Showing lines 1-2000 of 700001. Use offset=2001 to continue.]");
		expect(result.details?.truncation?.truncatedBy).toBe("lines");
		expect(result.details?.truncation?.outputLines).toBe(2000);
		// 与整文件路径一致:truncation.totalLines 走 splitLinesForCounting(末尾空段不计),
		// 而续读提示里的总行数用 split("\n").length。两者相差末尾换行,是既有行为。
		expect(result.details?.truncation?.totalLines).toBe(BIG_LINES);
		// 内容与整文件路径一致:第 1 行原样、第 2000 行在、第 2001 行不在。
		expect(output.startsWith("00000000line-x")).toBe(true);
		expect(output).toContain("00001999line-x");
		expect(output).not.toContain("00002000line-x");
	});

	it("offset/limit 只读尾部,续读提示与整文件路径一致", async () => {
		const result = await readTool.execute("big-2", {
			file_path: join(dir, "big-lines.txt"),
			offset: 699_990,
			limit: 5,
		});
		const output = getTextOutput(result);

		expect(output.startsWith("00699989line-x")).toBe(true);
		expect(output).toContain("00699993line-x");
		expect(output).not.toContain("00699994line-x");
		expect(output).toContain("[7 more lines in file. Use offset=699995 to continue.]");
	});

	it("offset 越界报错里带精确总行数", async () => {
		await expect(
			readTool.execute("big-3", { file_path: join(dir, "big-lines.txt"), offset: BIG_TOTAL_LINES + 1 }),
		).rejects.toThrow(`Offset ${BIG_TOTAL_LINES + 1} is beyond end of file (${BIG_TOTAL_LINES} lines total)`);
	});

	it("字节上限触发时给出 50.0KB 提示", async () => {
		const result = await readTool.execute("big-4", { file_path: join(dir, "big-byte-limit.txt") });
		const output = getTextOutput(result);

		expect(result.details?.truncation?.truncatedBy).toBe("bytes");
		expect(output).toContain("(50.0KB limit). Use offset=");
	});

	it("limit 提前停时 details 标 moreLines, 读到末尾时不标", async () => {
		const partial = await readTool.execute("big-6", { file_path: join(dir, "big-lines.txt"), offset: 1, limit: 5 });
		expect(partial.details?.moreLines).toBe(true);

		const file = join(dir, "small-end.txt");
		writeFileSync(file, "one\ntwo\n");
		const complete = await readTool.execute("big-7", { file_path: file, offset: 1, limit: 10 });
		expect(complete.details).toBeUndefined();
	});

	it("超大单行不返回内容,指向 bash 兜底", async () => {
		const result = await readTool.execute("big-5", { file_path: join(dir, "big-single-line.txt") });
		const output = getTextOutput(result);

		expect(output.startsWith("[Line 1 is 12.0MB, exceeds 50.0KB limit. Use bash: sed -n '1p'")).toBe(true);
		expect(result.details?.truncation?.firstLineExceedsLimit).toBe(true);
	});
});

describe("读取前护栏", () => {
	it("二进制扩展名直接拒绝", async () => {
		const file = join(dir, "report.docx");
		writeFileSync(file, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]));

		await expect(readTool.execute("guard-1", { file_path: file })).rejects.toThrow(
			"This tool cannot read binary files. The file appears to be a binary .docx file.",
		);
	});

	it("无扩展名的二进制内容按样本拒绝", async () => {
		const file = join(dir, "payload");
		writeFileSync(file, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x00, 0x00]));

		await expect(readTool.execute("guard-2", { file_path: file })).rejects.toThrow("appears to contain binary data");
	});

	it("文本文件不会误伤", async () => {
		const file = join(dir, "plain.txt");
		writeFileSync(file, "hello\nworld\n");

		expect(getTextOutput(await readTool.execute("guard-3", { file_path: file }))).toBe("hello\nworld\n");
	});

	it(".dat/.data/.idx 这类常是文本的扩展名由 8KB 样本决定", async () => {
		const textish = ["metrics.data", "rows.dat", "offsets.idx"];
		for (const [index, name] of textish.entries()) {
			const file = join(dir, name);
			writeFileSync(file, "epoch,loss\n1,0.5\n");
			expect(getTextOutput(await readTool.execute(`sample-text-${index}`, { file_path: file }))).toBe(
				"epoch,loss\n1,0.5\n",
			);
		}

		const binary = join(dir, "packed.data");
		writeFileSync(binary, Buffer.from([0x00, 0x01, 0x02, 0x03]));
		await expect(readTool.execute("sample-binary", { file_path: binary })).rejects.toThrow(
			"This tool cannot read binary files. The file appears to be a binary .data file.",
		);
	});

	it.runIf(process.platform !== "win32")("设备文件在读之前就被拒绝", async () => {
		await expect(readTool.execute("guard-4", { file_path: "/dev/zero" })).rejects.toThrow(
			"this device file would block or produce infinite output",
		);
	});
});

describe("参数归一与自定义 ops", () => {
	it("小数 offset/limit 与整数语义一致", async () => {
		const file = join(dir, "fractional.txt");
		writeFileSync(file, "L1\nL2\nL3\nL4");

		const fractional = await readTool.execute("frac-1", { file_path: file, offset: 1.5, limit: 2.5 });
		const integral = await readTool.execute("frac-2", { file_path: file, offset: 1, limit: 2 });

		expect(getTextOutput(fractional)).toBe(getTextOutput(integral));
	});

	it("负 limit 收敛为空选区,不再走 slice 的倒数怪癖", async () => {
		const file = join(dir, "negative-limit.txt");
		writeFileSync(file, "L1\nL2\nL3");

		const output = getTextOutput(await readTool.execute("neg-1", { file_path: file, limit: -2 }));

		expect(output).toContain("[3 more lines in file. Use offset=1 to continue.]");
	});

	it("stat 失败时不退回整读, 改走流式 chunk", async () => {
		const file = join(dir, "stat-fail.txt");
		writeFileSync(file, "alpha\nbeta\n");
		let fullReads = 0;
		const tool = createReadTool(process.cwd(), {
			operations: {
				access,
				readFile: async (path) => {
					fullReads++;
					return readFile(path);
				},
				readHead: async (path, bytes) => (await readFile(path)).subarray(0, bytes),
				stat: async () => {
					throw new Error("ESTALE");
				},
				readTextChunks: (path) => createReadStream(path, { encoding: "utf-8", highWaterMark: 64 * 1024 }),
			},
		});

		expect(getTextOutput(await tool.execute("stat-fail-1", { file_path: file }))).toBe("alpha\nbeta\n");
		expect(fullReads).toBe(0);
	});

	it("图片扩展名 + 头部读失败 → fail closed, 不把二进制当文本", async () => {
		const image = join(dir, "header-fail.png");
		writeFileSync(image, "not really a png");
		const failingHead = {
			access,
			readFile,
			readHead: async () => {
				throw new Error("EMFILE");
			},
		};

		await expect(
			createReadTool(process.cwd(), { operations: failingHead, readGuards: true }).execute("header-fail-1", {
				file_path: image,
			}),
		).rejects.toThrow("file header could not be read");

		// 文本文件不受影响: 头部样本只服务图片 magic 与二进制嗅探。
		const text = join(dir, "header-fail.txt");
		writeFileSync(text, "still text\n");
		expect(
			getTextOutput(
				await createReadTool(process.cwd(), { operations: failingHead, readGuards: true }).execute(
					"header-fail-2",
					{
						file_path: text,
					},
				),
			),
		).toBe("still text\n");
	});

	it("自定义 ops 默认不套本地二进制护栏", async () => {
		const file = join(dir, "remote-data.dat");
		writeFileSync(file, "plain text\n");
		const tool = createReadTool(process.cwd(), { operations: { readFile, access } });

		expect(getTextOutput(await tool.execute("custom-1", { file_path: file }))).toBe("plain text\n");
	});

	it("自定义 ops 可显式开启护栏", async () => {
		const file = join(dir, "remote-report.dat");
		writeFileSync(file, "plain text\n");
		const tool = createReadTool(process.cwd(), { operations: { readFile, access }, readGuards: true });

		await expect(tool.execute("custom-2", { file_path: file })).rejects.toThrow("appears to be a binary .dat file");
	});
});
