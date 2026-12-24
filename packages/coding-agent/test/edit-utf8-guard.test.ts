import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createEditTool } from "../src/core/tools/edit.ts";

// Edit 的写入端固定按 UTF-8 编码:非 UTF-8 文件若先被解码成 U+FFFD 再写回,原始字节会被
// 永久替换(GBK/Latin-1/UTF-16 都是高危)。这里锁住"拒绝而不是腐蚀"的行为。

describe("Edit 的 UTF-8 护栏", () => {
	let dir: string;

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "lingcode-edit-"));
	});

	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("非 UTF-8 文件拒绝编辑且不改动字节", async () => {
		const file = join(dir, "gbk.txt");
		// "你好\n" 的 GBK 编码,不是合法 UTF-8。
		const original = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a]);
		writeFileSync(file, original);

		await expect(
			createEditTool(dir).execute("utf8-1", { file_path: file, old_string: "a", new_string: "b" }),
		).rejects.toThrow("the file is not valid UTF-8");

		expect(readFileSync(file).equals(original)).toBe(true);
	});

	it("合法 UTF-8(带 BOM)仍可编辑且 BOM 保留", async () => {
		const file = join(dir, "bom.txt");
		const bom = Buffer.from([0xef, 0xbb, 0xbf]);
		writeFileSync(file, Buffer.concat([bom, Buffer.from("hello\n", "utf-8")]));

		await createEditTool(dir).execute("utf8-2", { file_path: file, old_string: "hello", new_string: "world" });

		expect(readFileSync(file).equals(Buffer.concat([bom, Buffer.from("world\n", "utf-8")]))).toBe(true);
	});
});
