import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness.ts";

type TextPart = { type: string; text?: string };

/** tool_execution_end 的文本结果,按发生顺序(ToolExecutionEndEvent.result 是 any,这里显式收窄)。 */
function toolTexts(harness: Harness): string[] {
	return harness.eventsOfType("tool_execution_end").map((event) => {
		const parts = (event.result?.content ?? []) as TextPart[];
		return parts
			.filter((part) => part.type === "text")
			.map((part) => part.text ?? "")
			.join("\n");
	});
}

describe("AgentSession shell cwd", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("cd 跨命令持久,reload 重建工具面后仍延续", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const physicalRoot = realpathSync(harness.tempDir);

		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("Bash", { command: "mkdir -p sub && cd sub" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("Bash", { command: "pwd" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");

		const afterCd = toolTexts(harness);
		expect(afterCd).toHaveLength(2);
		expect(afterCd[1]).toBe(`${physicalRoot}/sub`);

		// reload 会重建工具面(Bash 工具实例换新):会话级 cwd 必须延续,不能回初值
		await harness.session.reload();
		harness.appendResponses([
			fauxAssistantMessage([fauxToolCall("Bash", { command: "pwd" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("again");

		const all = toolTexts(harness);
		expect(all[all.length - 1]).toBe(`${physicalRoot}/sub`);
	});

	it("用户 `!` 命令与模型 Bash 共用同一份 shell cwd(cd 双向可见)", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const physicalRoot = realpathSync(harness.tempDir);

		// `!` 里的 cd 写回会话 shell cwd,模型可见的 Bash 下一次就在新目录执行
		await harness.session.executeBash("mkdir -p sub && cd sub");
		expect(harness.session.shellCwd).toBe(`${physicalRoot}/sub`);

		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("Bash", { command: "pwd" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		expect(toolTexts(harness)[0]).toBe(`${physicalRoot}/sub`);

		// 模型可见的 Bash 的 cd 同样对 `!` 可见(共用状态 + footer 读同一个值)
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("Bash", { command: "cd .." })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("back");
		expect(harness.session.shellCwd).toBe(physicalRoot);
	});

	it("同一轮里的 Bash(cd) 与 Read(相对路径) 串行执行,不会竞态读到错文件", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		mkdirSync(join(harness.tempDir, "sub"));
		writeFileSync(join(harness.tempDir, "note.txt"), "ROOT\n");
		writeFileSync(join(harness.tempDir, "sub", "note.txt"), "SUB\n");

		// 一条 assistant 消息里同时发 cd 与相对路径 Read:Bash/Edit/Write 是批内屏障
		// (executionMode: "sequential",批内不并行),Read 必然在 cd 之后执行。
		harness.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("Bash", { command: "cd sub" }), fauxToolCall("Read", { file_path: "note.txt" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");

		const texts = toolTexts(harness);
		expect(texts[0]).toBe("(Bash completed with no output)");
		expect(texts[1]).toBe("SUB\n");
	});

	it("Bash cd 之后 Read 的相对路径跟随 shell cwd(不再静默读错文件)", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		mkdirSync(join(harness.tempDir, "sub"));
		writeFileSync(join(harness.tempDir, "note.txt"), "ROOT\n");
		writeFileSync(join(harness.tempDir, "sub", "note.txt"), "SUB\n");

		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("Bash", { command: "cd sub" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("Read", { file_path: "note.txt" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");

		expect(toolTexts(harness)[1]).toBe("SUB\n");
	});

	it("`!` 越出会话根子树时拉回并记录 reset 提示", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const physicalRoot = realpathSync(harness.tempDir);

		const result = await harness.session.executeBash("cd / && pwd");

		expect(result.output.trimEnd().endsWith(`Shell cwd was reset to ${harness.tempDir}`)).toBe(true);
		expect(harness.session.shellCwd).toBe(harness.tempDir);
		expect(physicalRoot.length).toBeGreaterThan(0);
	});

	it("扩展面的 ctx.shellCwd 跟随 cd,ctx.cwd 保持会话目录", async () => {
		const seen: Array<{ cwd: string; shellCwd: string }> = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "record_cwd",
						label: "record_cwd",
						description: "Record ctx.cwd and ctx.shellCwd",
						parameters: Type.Object({}),
						execute: async (_toolCallId, _params, _signal, _onUpdate, ctx) => {
							seen.push({ cwd: ctx.cwd, shellCwd: ctx.shellCwd });
							return { content: [{ type: "text", text: "ok" }], details: undefined };
						},
					});
				},
			],
		});
		harnesses.push(harness);
		const physicalRoot = realpathSync(harness.tempDir);

		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("Bash", { command: "mkdir -p sub && cd sub" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("record_cwd", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");

		expect(seen).toEqual([{ cwd: harness.tempDir, shellCwd: `${physicalRoot}/sub` }]);
	});
});
