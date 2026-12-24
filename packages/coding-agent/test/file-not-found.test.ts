import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ShellCwdTracker } from "../src/core/shell-cwd.ts";
import { createBashTool } from "../src/core/tools/bash.ts";
import { createEditTool } from "../src/core/tools/edit.ts";
import { findSimilarFile, findSimilarPathInCwd, formatFileNotFoundMessage } from "../src/core/tools/path-utils.ts";
import { createReadTool } from "../src/core/tools/read.ts";

// 找不到文件时给"当前目录 + Did you mean"的兜底文案。
// cwd 用 live shell 目录,因为相对/绝对路径的解析基准就是它。

describe("找不到文件兜底", () => {
	function tempRoot(): string {
		return realpathSync(mkdtempSync(join(tmpdir(), "pi-notfound-")));
	}

	it("同目录同主名不同扩展 → Did you mean", async () => {
		const root = tempRoot();
		writeFileSync(join(root, "config.yaml"), "x\n");

		expect(await findSimilarFile(join(root, "config.json"))).toBe("config.yaml");
		expect(await formatFileNotFoundMessage(join(root, "config.json"), root)).toBe(
			`File does not exist. Note: your current working directory is ${root}. Did you mean config.yaml?`,
		);
	});

	it("cd 走之后按上层拼的路径 → 给出 cwd 内的同名路径", async () => {
		const root = tempRoot();
		const sub = join(root, "sub");
		mkdirSync(sub);
		writeFileSync(join(sub, "note.txt"), "SUB\n");

		expect(await findSimilarPathInCwd(join(root, "note.txt"), sub)).toBe(join(sub, "note.txt"));
		expect(await formatFileNotFoundMessage(join(root, "note.txt"), sub)).toBe(
			`File does not exist. Note: your current working directory is ${sub}. Did you mean ${join(sub, "note.txt")}?`,
		);
	});

	it("无候选时只给当前目录提示", async () => {
		const root = tempRoot();

		expect(await formatFileNotFoundMessage(join(root, "nope.txt"), root)).toBe(
			`File does not exist. Note: your current working directory is ${root}.`,
		);
	});

	it("Read/Edit 的 ENOENT 用同一文案,且 cwd 是 live shell 目录", async () => {
		const root = tempRoot();
		const sub = join(root, "sub");
		mkdirSync(sub);
		writeFileSync(join(sub, "note.txt"), "SUB\n");
		const cwdState = new ShellCwdTracker(root);
		await createBashTool(root, { cwdState }).execute("b1", { command: "cd sub" });
		const missing = join(root, "note.txt");
		const expected = `File does not exist. Note: your current working directory is ${sub}. Did you mean ${join(sub, "note.txt")}?`;

		await expect(createReadTool(root, { cwdState }).execute("r1", { file_path: missing })).rejects.toThrow(expected);
		await expect(
			createEditTool(root, { cwdState }).execute("e1", {
				file_path: missing,
				old_string: "a",
				new_string: "b",
			}),
		).rejects.toThrow(expected);
	});

	it("Edit 的非 ENOENT 访问错误保持原文案", async () => {
		const root = tempRoot();
		const readonlyFile = join(root, "readonly.txt");
		writeFileSync(readonlyFile, "hello\n");
		const { chmodSync } = await import("node:fs");
		chmodSync(readonlyFile, 0o222);

		await expect(
			createEditTool(root).execute("e1", { file_path: readonlyFile, old_string: "hello", new_string: "world" }),
		).rejects.toThrow(`Could not edit file: ${readonlyFile}. Error code: EACCES.`);
	});
});
