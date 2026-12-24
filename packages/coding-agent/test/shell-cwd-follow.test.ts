import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ShellCwdTracker } from "../src/core/shell-cwd.ts";
import { createBashTool } from "../src/core/tools/bash.ts";
import { createEditTool } from "../src/core/tools/edit.ts";
import { createFindTool } from "../src/core/tools/find.ts";
import { createGrepTool } from "../src/core/tools/grep.ts";
import { createLsTool } from "../src/core/tools/ls.ts";
import { createReadTool } from "../src/core/tools/read.ts";
import { createWriteTool } from "../src/core/tools/write.ts";
import { hasRipgrep } from "./tools-availability.ts";

// Bash 里 `cd` 之后,所有按 cwd 解析相对路径的工具(Read/Write/Edit/
// grep/find/ls)都跟随实时 shell 目录,不再出现"shell 在 sub、文件工具却在会话根"的静默错位。

function textOutput(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.flatMap((part) => (part.type === "text" ? [part.text ?? ""] : [])).join("\n");
}

function tempRoot(): string {
	return realpathSync(mkdtempSync(join(tmpdir(), "pi-shell-cwd-")));
}

describe("coding-agent 工具跟随实时 shell cwd", () => {
	/** 会话初值 root;`sub/` 与根目录各放一个同名 note.txt,用来暴露"解析基准错位"的静默失败。 */
	function createWorkspace(): string {
		const root = tempRoot();
		mkdirSync(join(root, "sub"));
		writeFileSync(join(root, "note.txt"), "ROOT note\n");
		writeFileSync(join(root, "sub", "note.txt"), "SUB note\n");
		return root;
	}

	it("Bash cd 之后 Read/Write/Edit 的相对路径落在新目录", async () => {
		const root = createWorkspace();
		const cwdState = new ShellCwdTracker(root);
		const bash = createBashTool(root, { cwdState });
		const read = createReadTool(root, { cwdState });
		const write = createWriteTool(root, { cwdState });
		const edit = createEditTool(root, { cwdState });

		await bash.execute("b1", { command: "cd sub" });

		const readResult = await read.execute("r1", { file_path: "note.txt" });
		expect(textOutput(readResult as any)).toBe("SUB note\n");

		await write.execute("w1", { file_path: "written.txt", content: "W\n" });
		expect(readFileSync(join(root, "sub", "written.txt"), "utf-8")).toBe("W\n");
		expect(existsSync(join(root, "written.txt"))).toBe(false);

		await edit.execute("e1", { file_path: "note.txt", old_string: "SUB note", new_string: "EDITED" });
		expect(readFileSync(join(root, "sub", "note.txt"), "utf-8")).toBe("EDITED\n");
		expect(readFileSync(join(root, "note.txt"), "utf-8")).toBe("ROOT note\n");
	});

	it("ls 不带 path 时列出 shell cwd 的内容", async () => {
		const root = createWorkspace();
		const cwdState = new ShellCwdTracker(root);
		const bash = createBashTool(root, { cwdState });
		const ls = createLsTool(root, { cwdState });
		writeFileSync(join(root, "sub", "only-in-sub.txt"), "x\n");

		await bash.execute("b1", { command: "cd sub" });
		const result = await ls.execute("l1", {});

		const output = textOutput(result as any);
		expect(output).toContain("only-in-sub.txt");
		expect(output).not.toContain("note.txt\nROOT");
	});

	it.skipIf(!hasRipgrep)("grep/find 的搜索基准跟随 shell cwd(注入 ops 捕获解析后的基准)", async () => {
		const root = createWorkspace();
		const cwdState = new ShellCwdTracker(root);
		const bash = createBashTool(root, { cwdState });
		await bash.execute("b1", { command: "cd sub" });

		let grepBase: string | undefined;
		const grep = createGrepTool(root, {
			cwdState,
			operations: {
				isDirectory: (absolutePath: string) => {
					grepBase = absolutePath;
					return true;
				},
				readFile: () => "",
			},
		});
		await grep.execute("g1", { pattern: "note" });
		expect(grepBase).toBe(`${root}/sub`);

		let findBase: string | undefined;
		const find = createFindTool(root, {
			cwdState,
			operations: {
				exists: () => true,
				glob: (_pattern: string, searchPath: string) => {
					findBase = searchPath;
					return [];
				},
			},
		});
		await find.execute("f1", { pattern: "*.txt" });
		expect(findBase).toBe(`${root}/sub`);
	});

	it("未注入 cwdState 时行为不变:相对路径仍按构造时的固定 cwd 解析", async () => {
		const root = createWorkspace();
		// 两个工具各自独立(等价扩展/SDK 直连:它们不共享会话状态)
		const bash = createBashTool(root);
		const read = createReadTool(root);

		await bash.execute("b1", { command: "cd sub" });
		const result = await read.execute("r1", { file_path: "note.txt" });

		expect(textOutput(result as any)).toBe("ROOT note\n");
	});

	it("工具描述声明绝对路径口径", () => {
		const root = tempRoot();
		expect(createReadTool(root).description).toContain(
			"The file_path parameter must be an absolute path, not a relative path",
		);
		expect((createReadTool(root).parameters as any).properties.file_path.description).toBe(
			"The absolute path to the file to read",
		);
		expect((createEditTool(root).parameters as any).properties.file_path.description).toBe(
			"The absolute path to the file to modify",
		);
		expect((createWriteTool(root).parameters as any).properties.file_path.description).toBe(
			"The absolute path to the file to write (must be absolute, not relative)",
		);
	});
});
