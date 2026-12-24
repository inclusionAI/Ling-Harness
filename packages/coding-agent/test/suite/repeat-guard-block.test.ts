// repeat-guard 硬闸端到端: 第 blockAt 次重复调用在执行前被 block —— 重复退化行为的
// 兜底。锁两件事: (1) 被 block 的调用**从未执行**(计数器证明), 且 reason 以 toolResult 形态到达模型;
// (2) 同命令被 block 达 blockMax 次 → 熔断终止 run(不再消费后续响应)。
// 送达到模型的通道由 core 侧保证(beforeToolCall → createErrorToolResult, agent-loop.ts:942-951);
// 本文件锁"守卫真的接上该通道且判定口径正确"。
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { attachRepeatGuard, buildBlockReason } from "../../extensions/lingcode/output-anomaly-guard/repeat-guard.ts";
import { stashRepeatGuardEnv } from "../repeat-guard-env.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

const CMD = "npx tsc --noEmit -p tsconfig.json 2>&1 | head -40";

/** 假 Bash: 每次执行返回完全一致的输出(零信息重复的退化循环形态)。executions 计真实执行次数。 */
function makeBashTool(counter: { executions: number }): AgentTool {
	return {
		name: "Bash",
		label: "Bash",
		description: "fake bash for repeat-guard hard gate test",
		parameters: Type.Object({ command: Type.String() }),
		execute: async () => {
			counter.executions++;
			return {
				content: [{ type: "text", text: "error TS5058: The specified path does not exist: 'tsconfig.json'." }],
				details: {},
			};
		},
	};
}

const repeatCall = () => fauxAssistantMessage(fauxToolCall("Bash", { command: CMD }), { stopReason: "toolUse" });

describe("repeat-guard 硬闸(执行前 block)", () => {
	const harnesses: Harness[] = [];
	let restoreEnv: () => void;

	beforeEach(() => {
		restoreEnv = stashRepeatGuardEnv();
	});
	afterEach(() => {
		restoreEnv();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("第 4 次相同调用不执行, reason 以 toolResult 形态到达模型; 前 3 次照常执行", async () => {
		const counter = { executions: 0 };
		const logLines: string[] = [];
		const harness = await createHarness({
			tools: [makeBashTool(counter)],
			extensionFactories: [
				(pi: ExtensionAPI) => {
					attachRepeatGuard(pi, (line) => logLines.push(line));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			repeatCall(),
			repeatCall(),
			repeatCall(),
			repeatCall(),
			repeatCall(),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("start");

		// 只执行 3 次(默认 BLOCK_AT=4): 第 4、5 次尝试被硬闸拦在执行前。
		expect(counter.executions).toBe(3);
		expect(logLines.filter((l) => l.includes("block cmd_head=")).length).toBe(2);

		// reason 进模型上下文(工具错误结果): 结构化 JSON(DUPLICATE_CALL_BLOCKED) + 继续任务出口。
		const toolTexts = harness.session.messages.filter((m) => m.role === "toolResult").map((m) => getMessageText(m));
		expect(toolTexts.some((t) => t.includes("DUPLICATE_CALL_BLOCKED"))).toBe(true);
		expect(toolTexts.some((t) => t.includes("This call was not executed"))).toBe(true);
		expect(toolTexts.some((t) => t.includes("continue the task with a different action"))).toBe(true);
		expect(toolTexts.some((t) => t.includes("report the blocker"))).toBe(false);
		// 被拦的两次都是结构化 payload(blocked_times 递增), 输出来自 block reason 而非执行结果
		expect(toolTexts.filter((t) => t.includes("DUPLICATE_CALL_BLOCKED")).length).toBe(2);
		expect(
			toolTexts.some((t) =>
				t.includes(
					buildBlockReason({ tool: "Bash", match: "template", args: { command: CMD }, count: 3, blockedTimes: 1 }),
				),
			),
		).toBe(true);
	});

	it("同命令被 block 第 8 次 → 熔断终止 run(剩余响应不再消费, 执行数仍为 3)", async () => {
		const counter = { executions: 0 };
		const logLines: string[] = [];
		const harness = await createHarness({
			tools: [makeBashTool(counter)],
			extensionFactories: [
				(pi: ExtensionAPI) => {
					attachRepeatGuard(pi, (line) => logLines.push(line));
				},
			],
		});
		harnesses.push(harness);
		// 12 次重复调用: 第 4..11 次尝试被 block(8 次) → 熔断, 第 12 个响应不该再被消费。
		harness.setResponses(Array.from({ length: 12 }, repeatCall));

		await harness.session.prompt("start");

		expect(counter.executions).toBe(3);
		expect(logLines.filter((l) => l.includes("fuse cmd_head=")).length).toBeGreaterThanOrEqual(1);
		expect(logLines.filter((l) => l.includes("block cmd_head=")).length).toBe(7);
		// 熔断生效: 循环在只消费 11 个响应后结束(assistant 消息数 = 3 执行 + 8 拦截)。
		const assistantCount = harness.session.messages.filter((m) => m.role === "assistant").length;
		expect(assistantCount).toBe(11);
		expect(harness.getPendingResponseCount()).toBe(1);
	});

	it("成功的 Edit(写操作) → 同命令重新放行, 且攒满 3 次同输出后重新拦(真实链路)", async () => {
		const counter = { executions: 0 };
		const harness = await createHarness({
			tools: [makeBashTool(counter), fakeEditTool()],
			extensionFactories: [
				(pi: ExtensionAPI) => {
					attachRepeatGuard(pi, () => {});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			repeatCall(),
			repeatCall(),
			repeatCall(), // 执行 3 次
			fauxAssistantMessage(fauxToolCall("Edit", { file_path: "x.ts", old_string: "a", new_string: "b" }), {
				stopReason: "toolUse",
			}),
			repeatCall(), // 编辑后: 窗口重启 → 放行(第 4 次执行)
			repeatCall(), // 第 5 次执行
			repeatCall(), // 第 6 次执行
			repeatCall(), // 攒满 3 次 → 拦截
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("start");

		// 编辑是进展: 编辑后 3 次照常执行, 第 7 次 Bash 尝试才重新拦。
		expect(counter.executions).toBe(6);
		expect(
			harness.session.messages.some(
				(m) => m.role === "toolResult" && getMessageText(m).includes("DUPLICATE_CALL_BLOCKED"),
			),
		).toBe(true);
	});

	it("混批(重复 Bash + Read)时 terminate 不生效 → 第 2 次熔断档升级 ctx.abort() 真停", async () => {
		const counter = { executions: 0 };
		const logLines: string[] = [];
		const harness = await createHarness({
			tools: [makeBashTool(counter), fakeReadTool()],
			extensionFactories: [
				(pi: ExtensionAPI) => {
					attachRepeatGuard(pi, (line) => logLines.push(line));
				},
			],
		});
		harnesses.push(harness);
		const mixedBatch = () =>
			fauxAssistantMessage([fauxToolCall("Bash", { command: CMD }), fauxToolCall("Read", { file_path: "x.ts" })], {
				stopReason: "toolUse",
			});
		harness.setResponses([
			repeatCall(),
			repeatCall(),
			repeatCall(), // 执行 3 次
			...Array.from({ length: 8 }, mixedBatch), // block 1..8: 第 8 次是熔断档, 但混批 → terminate 不生效
			repeatCall(), // block 9: 第 2 次熔断档 → abort
			repeatCall(),
			repeatCall(),
		]);

		await harness.session.prompt("start");

		expect(counter.executions).toBe(3); // 之后全是拦截, 从未执行
		expect(logLines.filter((l) => l.includes("fuse cmd_head=")).length).toBeGreaterThanOrEqual(1);
		expect(logLines.filter((l) => l.includes("abort cmd_head=")).length).toBeGreaterThanOrEqual(1);
		// abort 真停: 剩余响应不再消费(terminate 在混批下不起作用, 这是升级的原因)。
		expect(harness.getPendingResponseCount()).toBeGreaterThan(0);
	});

	it("同参 Read 第 4 次不执行, JSON reason 与二次反思提醒到达模型", async () => {
		const counter = { executions: 0 };
		const readCounter = { executions: 0 };
		const logLines: string[] = [];
		const harness = await createHarness({
			tools: [makeBashTool(counter), fakeReadTool(readCounter)],
			extensionFactories: [
				(pi: ExtensionAPI) => {
					attachRepeatGuard(pi, (line) => logLines.push(line));
				},
			],
		});
		harnesses.push(harness);
		const readCall = () =>
			fauxAssistantMessage(fauxToolCall("Read", { file_path: "/app/env/envValues.go", offset: 19, limit: 25 }), {
				stopReason: "toolUse",
			});
		harness.setResponses([readCall(), readCall(), readCall(), readCall(), readCall(), fauxAssistantMessage("done")]);

		await harness.session.prompt("start");

		// 前 3 次执行; 第 4、5 次尝试被硬闸拦在执行前(计数面覆盖只读工具)。
		expect(readCounter.executions).toBe(3);
		expect(
			logLines.filter((l) => l.includes("block cmd_head=") && l.includes("tool=Read match=readonly")).length,
		).toBe(2);
		const toolTexts = harness.session.messages.filter((m) => m.role === "toolResult").map((m) => getMessageText(m));
		expect(toolTexts.some((t) => t.includes("DUPLICATE_CALL_BLOCKED"))).toBe(true);
		expect(toolTexts.some((t) => t.includes("the same Read call has already returned identical output"))).toBe(true);
		// 第 2 次被 block → 二次反思提醒以 custom 消息进入会话(steer 送达)
		expect(
			harness.session.messages.some(
				(m) => m.role === "custom" && m.customType === "repeatGuard:blocked-repeat-reflect",
			),
		).toBe(true);
	});
});

/** 假 Edit: 成功落盘(触发 onProgress 进展复位)。 */
function fakeEditTool(): AgentTool {
	return {
		name: "Edit",
		label: "Edit",
		description: "fake edit for repeat-guard progress reset test",
		parameters: Type.Object({ file_path: Type.String(), old_string: Type.String(), new_string: Type.String() }),
		execute: async () => ({ content: [{ type: "text", text: "edited" }], details: {} }),
	};
}

/** 假 Read: 让混批成立(非 bash 调用与重复 bash 同批); 传 counter 时计真实执行次数。 */
function fakeReadTool(counter?: { executions: number }): AgentTool {
	return {
		name: "Read",
		label: "Read",
		description: "fake read for repeat-guard mixed batch test",
		parameters: Type.Object({
			file_path: Type.String(),
			offset: Type.Optional(Type.Number()),
			limit: Type.Optional(Type.Number()),
		}),
		execute: async () => {
			if (counter) counter.executions++;
			return { content: [{ type: "text", text: "file content" }], details: {} };
		},
	};
}
