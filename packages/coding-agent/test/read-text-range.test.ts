import { describe, expect, it } from "vitest";
import { readTextRangeFromChunks } from "../src/core/tools/read-text-range.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead } from "../src/core/tools/truncate.ts";

// 流式范围读必须与"整文件读 + split + truncateHead"逐字段一致,否则大文件和小文件
// 会给出不同的续读提示/截断详情。这里用旧实现做参考实现,对同一份内容逐 case 比对。

function referenceRead(text: string, offset?: number, limit?: number) {
	const allLines = text.split("\n");
	const totalFileLines = allLines.length;
	const startLine = offset ? Math.max(0, offset - 1) : 0;
	if (startLine >= totalFileLines) return { totalFileLines, outOfRange: true as const };
	const selectedContent =
		limit === undefined
			? allLines.slice(startLine).join("\n")
			: allLines.slice(startLine, Math.min(startLine + limit, totalFileLines)).join("\n");
	const truncation = truncateHead(selectedContent);
	return {
		totalFileLines,
		outOfRange: false as const,
		truncation,
		firstLineBytes: Buffer.byteLength(allLines[startLine] ?? "", "utf-8"),
	};
}

async function* chunked(text: string, size: number): AsyncIterable<string> {
	for (let index = 0; index < text.length; index += size) {
		yield text.slice(index, index + size);
	}
}

const manyLines = (count: number, line: (index: number) => string) =>
	Array.from({ length: count }, (_, index) => line(index)).join("\n");

const cases: Array<{ name: string; text: string; offset?: number; limit?: number }> = [
	{ name: "空文件", text: "" },
	{ name: "空文件 offset=1", text: "", offset: 1 },
	{ name: "单行无换行", text: "alpha" },
	{ name: "单行带换行", text: "alpha\n" },
	{ name: "多行", text: "a\nb\nc" },
	{ name: "末尾空行", text: "a\n\n\n" },
	{ name: "CRLF", text: "a\r\nb\r\nc\r\n" },
	{ name: "中文多字节", text: "第一行\n第二行内容\n第三行\n" },
	{ name: "行数上限", text: manyLines(2500, (index) => `Line ${index + 1}`) },
	{ name: "行数上限 + offset", text: manyLines(2500, (index) => `Line ${index + 1}`), offset: 2400 },
	{ name: "字节上限", text: manyLines(3000, () => "x".repeat(40)) },
	{ name: "首行超字节上限", text: `${"x".repeat(60_000)}\nafter` },
	{ name: "offset 后首行超限", text: `short\n${"y".repeat(60_000)}\nend`, offset: 2 },
	{ name: "limit=0", text: "a\nb", limit: 0 },
	{ name: "limit 超过 EOF", text: "a\nb", offset: 1, limit: 100 },
	{ name: "offset 到最后一行", text: "a\nb\nc", offset: 3 },
	{ name: "offset 越界", text: "a\nb", offset: 9 },
	{ name: "offset 越界 + limit", text: "a\nb", offset: 9, limit: 2 },
	{
		name: "多行超上限 + 精确尾部",
		text: manyLines(2100, (index) => `${index}:${"z".repeat(index % 7 === 0 ? 200 : 3)}`),
		offset: 1990,
	},
	// 末尾空行 artifact(splitLinesForCounting 会 pop)的三个回归点。
	{ name: "恰好 2000 行 + 末尾换行", text: `${"x".repeat(19)}\n`.repeat(2000) },
	{ name: "恰好 2000 行 + 末尾换行 + offset", text: `${"x".repeat(19)}\n`.repeat(2100), offset: 101 },
	{ name: "全空行文件", text: "\n".repeat(3000) },
	{
		name: "截断输出的末行是真实空行",
		text: `${manyLines(500, () => "y".repeat(89))}\n\n${"z".repeat(20_000)}`,
	},
	{
		name: "字节上限恰好打满 + 末尾换行",
		text: `${manyLines(1599, () => "a".repeat(31))}\n${"b".repeat(32)}\n`,
	},
];

describe("readTextRangeFromChunks 与整文件路径等价", () => {
	for (const testCase of cases) {
		for (const chunkSize of [1, 3, 17, 4096]) {
			it(`${testCase.name}(chunk=${chunkSize})`, async () => {
				const expected = referenceRead(testCase.text, testCase.offset, testCase.limit);
				const actual = await readTextRangeFromChunks(chunked(testCase.text, chunkSize), {
					startLine: testCase.offset ? Math.max(0, testCase.offset - 1) : 0,
					limit: testCase.limit,
					maxLines: DEFAULT_MAX_LINES,
					maxBytes: DEFAULT_MAX_BYTES,
				});

				expect(actual.totalFileLines).toBe(expected.totalFileLines);
				if (expected.outOfRange) {
					expect(actual.truncation.content).toBe("");
					return;
				}
				// limit=0 时选中范围为空,firstLineBytes 只在"首行超限"分支才会被用到,
				// 这里不比较(旧实现仍会算,但不影响任何输出)。
				if (testCase.limit !== 0) expect(actual.firstLineBytes).toBe(expected.firstLineBytes);
				expect(actual.truncation).toEqual(expected.truncation);
			});
		}
	}
});

describe("readTextRangeFromChunks 内存行为", () => {
	it("单行超大时只记录字节数,不保留内容", async () => {
		const hugeLineBytes = 8 * 1024 * 1024;
		async function* chunks(): AsyncIterable<string> {
			// 分块产出,模拟大文件;内容全部落在同一行。
			for (let index = 0; index < hugeLineBytes; index += 64 * 1024) {
				yield "x".repeat(Math.min(64 * 1024, hugeLineBytes - index));
			}
			yield "\ntail";
		}

		const result = await readTextRangeFromChunks(chunks(), {
			startLine: 0,
			maxLines: DEFAULT_MAX_LINES,
			maxBytes: DEFAULT_MAX_BYTES,
		});

		expect(result.truncation.firstLineExceedsLimit).toBe(true);
		expect(result.firstLineBytes).toBe(hugeLineBytes);
		expect(result.totalFileLines).toBe(2);
		expect(result.truncation.content).toBe("");
	});
});
