import { realpathSync, rmSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { NodeExecutionEnv } from "../../src/harness/env/nodejs.ts";
import { createBashTool } from "../../src/harness/tools/bash.ts";
import { createReadTool } from "../../src/harness/tools/read.ts";
import { getOrThrow } from "../../src/harness/types.ts";
import { createTempDir } from "./session-test-utils.ts";

// Bash cwd 持久化。`eval <cmd> && pwd -P > <tmpfile>`
// 回读;失败命令不回写;偏离会话根子树拉回 + "Shell cwd was reset to X"。

function textOutput(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.flatMap((part) => (part.type === "text" ? [part.text ?? ""] : [])).join("\n");
}

function createContext() {
	const cwd = realpathSync(createTempDir());
	return { cwd, env: new NodeExecutionEnv({ cwd }) };
}

describe("harness Bash cwd 持久化", () => {
	it("cd 到子目录后,下一次命令在新 cwd 执行", async () => {
		const context = createContext();
		const tool = createBashTool();

		await tool.execute("t1", { command: "mkdir -p sub && cd sub && pwd" }, undefined, undefined, context);
		const result = await tool.execute("t2", { command: "pwd" }, undefined, undefined, context);

		expect(textOutput(result)).toBe(`${context.cwd}/sub`);
	});

	it("失败命令不回写 cd(exit≠0 时 && 链断)", async () => {
		const context = createContext();
		const tool = createBashTool();

		await tool
			.execute("t1", { command: "mkdir -p sub && cd sub && ls /nonexistent-dir-xyz" }, undefined, undefined, context)
			.catch(() => {});
		const result = await tool.execute("t2", { command: "pwd" }, undefined, undefined, context);

		expect(textOutput(result)).toBe(context.cwd);
	});

	it("尾注释/尾分号命令不被 pwd 尾巴破坏(eval 包裹)", async () => {
		const context = createContext();
		const tool = createBashTool();

		await tool.execute("t1", { command: "mkdir -p sub && cd sub # enter sub" }, undefined, undefined, context);
		const afterComment = await tool.execute("t2", { command: "pwd" }, undefined, undefined, context);
		expect(textOutput(afterComment)).toBe(`${context.cwd}/sub`);

		await tool.execute("t3", { command: "cd ..;" }, undefined, undefined, context);
		const afterSemicolon = await tool.execute("t4", { command: "pwd" }, undefined, undefined, context);
		expect(textOutput(afterSemicolon)).toBe(context.cwd);
	});

	it("cd 出会话根子树 → 拉回 + 输出尾部追加 reset 提示", async () => {
		const context = createContext();
		const outside = realpathSync(createTempDir());
		const tool = createBashTool();

		const first = await tool.execute(
			"t1",
			{ command: `cd ${JSON.stringify(outside)} && pwd` },
			undefined,
			undefined,
			context,
		);
		expect(textOutput(first)).toBe(`${outside}\nShell cwd was reset to ${context.cwd}`);

		const second = await tool.execute("t2", { command: "pwd" }, undefined, undefined, context);
		expect(textOutput(second)).toBe(context.cwd);
	});

	it("env.cwd 是共享会话态:重建 Bash 工具后 cwd 延续", async () => {
		const context = createContext();
		await createBashTool().execute("t1", { command: "mkdir -p sub && cd sub" }, undefined, undefined, context);

		// 生命周期挂在 env(会话)上而非工具实例:重建工具后 Bash 与其余工具仍在同一目录
		const rebuilt = createBashTool();
		const result = await rebuilt.execute("t2", { command: "pwd" }, undefined, undefined, context);

		expect(textOutput(result)).toBe(`${context.cwd}/sub`);
		expect(context.env.cwd).toBe(`${context.cwd}/sub`);
	});

	it("prepare 钩子仍收到原始命令(包装在 prepare 之后)", async () => {
		const context = createContext();
		const seen: string[] = [];
		const tool = createBashTool({
			prepare: (execution) => {
				seen.push(execution.command);
			},
		});

		await tool.execute("t1", { command: "pwd" }, undefined, undefined, context);

		expect(seen).toEqual(["pwd"]);
	});

	it("描述声明 Working directory persists 与 reset 范围", () => {
		expect(createBashTool().description).toContain("Working directory persists between calls");
		expect(createBashTool().description).toContain("relative paths in other tools follow it");
	});

	it("cd 之后 env.cwd 跟随,harness 其余工具的相对路径落在新目录", async () => {
		const context = createContext();
		getOrThrow(await context.env.writeFile("note.txt", "ROOT\n"));
		getOrThrow(await context.env.createDir("sub"));
		getOrThrow(await context.env.writeFile("sub/note.txt", "SUB\n"));

		await createBashTool().execute("t1", { command: "cd sub" }, undefined, undefined, context);

		expect(context.env.cwd).toBe(`${context.cwd}/sub`);
		const result = await createReadTool().execute("r1", { file_path: "note.txt" }, undefined, undefined, context);
		expect(textOutput(result)).toBe("SUB\n");
	});

	it("会话根子树外的 cd 拉回后 env.cwd 也回到会话根", async () => {
		const context = createContext();
		const outside = realpathSync(createTempDir());
		const tool = createBashTool();

		await tool.execute("t1", { command: `cd ${JSON.stringify(outside)}` }, undefined, undefined, context);
		const result = await tool.execute("t2", { command: "pwd" }, undefined, undefined, context);

		expect(textOutput(result)).toBe(context.cwd);
		expect(context.env.cwd).toBe(context.cwd);
	});

	it("持久 cwd 目录被删 → 拉回会话根继续执行", async () => {
		const context = createContext();
		const tool = createBashTool();

		await tool.execute("t1", { command: "mkdir -p gone && cd gone" }, undefined, undefined, context);
		rmSync(`${context.cwd}/gone`, { recursive: true, force: true });

		const result = await tool.execute("t2", { command: "pwd" }, undefined, undefined, context);
		expect(textOutput(result)).toBe(context.cwd);
	});
});
