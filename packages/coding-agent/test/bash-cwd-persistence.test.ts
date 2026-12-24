import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ShellCwdTracker } from "../src/core/shell-cwd.ts";
import { createBashTool } from "../src/core/tools/bash.ts";

// Bash cwd 持久化。local ops 尾部 `&& pwd -P > <tmpfile>` 回读;
// 失败命令不回写;偏离会话根子树拉回 + "Shell cwd was reset to X";目录被删按 会话根→HOME→tmp 恢复。
// 远端 ops(不返回 cwdAfter)不受此组约束,行为退化为固定 cwd。

function textOutput(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.flatMap((part) => (part.type === "text" ? [part.text ?? ""] : [])).join("\n");
}

/** Roots this file created, so every one of them is removed again (see afterEach). */
const createdRoots: string[] = [];

function tempRoot(): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-bash-cwd-")));
	createdRoots.push(root);
	return root;
}

describe("coding-agent Bash cwd 持久化", () => {
	// Each case gets its own real directory tree (these tests spawn shells), and
	// leaving them behind grew the temp directory by a dozen entries per run.
	afterEach(() => {
		for (const root of createdRoots.splice(0)) {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("cd 到子目录后,下一次命令在新 cwd 执行", async () => {
		const root = tempRoot();
		const tool = createBashTool(root);

		await tool.execute("t1", { command: "mkdir -p sub && cd sub && pwd" });
		const result = await tool.execute("t2", { command: "pwd" });

		expect(textOutput(result as any)).toBe(`${root}/sub`);
	});

	it("失败命令不回写 cd(exit≠0 时 && 链断)", async () => {
		const root = tempRoot();
		const tool = createBashTool(root);

		await tool.execute("t1", { command: "mkdir -p sub && cd sub && ls /nonexistent-dir-xyz" }).catch(() => {});
		const result = await tool.execute("t2", { command: "pwd" });

		expect(textOutput(result as any)).toBe(root);
	});

	it("尾注释/尾分号命令不被 pwd 尾巴破坏(eval 包裹)", async () => {
		const root = tempRoot();
		const tool = createBashTool(root);

		// `#` 结尾:直拼会被注释吞掉尾巴 → 静默丢 cwd;eval 包裹后正常持久化
		await tool.execute("t1", { command: "mkdir -p sub && cd sub # enter sub" });
		const afterComment = await tool.execute("t2", { command: "pwd" });
		expect(textOutput(afterComment as any)).toBe(`${root}/sub`);

		// `;` 结尾:直拼产生 `; && ` 语法错误 exit 2;eval 包裹后正常执行且持久化
		await tool.execute("t3", { command: "cd ..;" });
		const afterSemicolon = await tool.execute("t4", { command: "pwd" });
		expect(textOutput(afterSemicolon as any)).toBe(root);
	});

	it("cd 出会话根子树 → 拉回 + 输出尾部追加 reset 提示", async () => {
		const root = tempRoot();
		const outside = tempRoot();
		const tool = createBashTool(root);

		const first = await tool.execute("t1", { command: `cd ${JSON.stringify(outside)} && pwd` });
		expect(textOutput(first as any)).toBe(`${outside}\nShell cwd was reset to ${root}`);

		const second = await tool.execute("t2", { command: "pwd" });
		expect(textOutput(second as any)).toBe(root);
	});

	it("cwdState 注入时 cwd 跨工具重建存活", async () => {
		const root = tempRoot();
		const cwdState = new ShellCwdTracker(root);

		await createBashTool(root, { cwdState }).execute("t1", { command: "mkdir -p sub && cd sub" });
		// 模拟扩展 reload / 工具面重建:新工具实例 + 同一份会话态
		const rebuilt = createBashTool(root, { cwdState });
		const result = await rebuilt.execute("t2", { command: "pwd" });

		expect(textOutput(result as any)).toBe(`${root}/sub`);
	});

	it("远端 ops 的 cwdAfter 越界时拉回并提示,非法值直接忽略", async () => {
		const root = tempRoot();
		const outside = tempRoot();
		const outOfScope = createBashTool(root, {
			operations: { exec: async () => ({ exitCode: 0, cwdAfter: outside }) },
		});
		const ignored = createBashTool(root, {
			operations: { exec: async () => ({ exitCode: 0, cwdAfter: "relative/dir" }) },
		});

		const first = await outOfScope.execute("t1", { command: "pwd" });
		expect(textOutput(first as any)).toBe(`Shell cwd was reset to ${root}`);

		const second = await ignored.execute("t2", { command: "pwd" });
		expect(textOutput(second as any)).toBe("(Bash completed with no output)");
	});

	it("持久 cwd 目录被删 → 拉回会话根继续执行", async () => {
		const root = tempRoot();
		const tool = createBashTool(root);

		await tool.execute("t1", { command: "mkdir -p gone && cd gone" });
		rmSync(join(root, "gone"), { recursive: true, force: true });

		const result = await tool.execute("t2", { command: "pwd" });
		expect(textOutput(result as any)).toBe(root);
	});

	it("会话根被删 → 恢复序落到 HOME 并让模型重发", async () => {
		if (!existsSync(homedir())) return;
		const root = tempRoot();
		const tool = createBashTool(root);
		rmSync(root, { recursive: true, force: true });

		await expect(tool.execute("t1", { command: "pwd" })).rejects.toThrow(
			`was deleted; shell cwd recovered to "${homedir()}"`,
		);

		const result = await tool.execute("t2", { command: "pwd" });
		expect(textOutput(result as any).length).toBeGreaterThan(0);
	});

	it("PI_BASH_MAINTAIN_PROJECT_WORKING_DIR 打开时永远钉回会话根(静默无提示)", async () => {
		vi.stubEnv("PI_BASH_MAINTAIN_PROJECT_WORKING_DIR", "1");
		const root = tempRoot();
		const tool = createBashTool(root);

		const first = await tool.execute("t1", { command: "mkdir -p sub && cd sub && pwd" });
		expect(textOutput(first as any)).toBe(`${root}/sub`);

		const second = await tool.execute("t2", { command: "pwd" });
		expect(textOutput(second as any)).toBe(root);
	});

	it("cwdTracking: false 时不包装命令(cd 不持久,重定向到远端的安全阀)", async () => {
		const root = tempRoot();
		const tool = createBashTool(root, { cwdTracking: false });

		await tool.execute("t1", { command: "mkdir -p sub && cd sub && pwd" });
		const result = await tool.execute("t2", { command: "pwd" });

		expect(textOutput(result as any)).toBe(root);
	});

	it("描述声明 Working directory persists 与 reset 范围", () => {
		const tool = createBashTool(tempRoot());

		expect((tool as any).description).toContain("Working directory persists between calls");
		expect((tool as any).description).toContain("relative paths in other tools follow it");
		expect((tool as any).description).toContain("`cd` outside the session directory is reset back to it");
	});
});
