// repeat-guard 送达口径回归: 模型持续吐 toolCall 时, 重复提醒必须在下一次 LLM 调用前
// 进入 context。此前用 deliverAs:"followUp", agent-loop 内层循环只在"本轮无 toolCall"时才 drain
// follow-up 队列(agent-loop.ts:264), 与守卫目标场景正好互斥; 本用例锁住 steer 的送达点。
// 送达语义本身由 core 侧用例锁定(test/suite/agent-session-queue.test.ts "queues custom messages with
// deliverAs steer while streaming"); 本文件锁的是"守卫注入走该语义"的组合。
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	attachRepeatGuard,
	buildRuleAFollowUp,
	REPEAT_GUARD_REMINDER_BULLET,
	wrapSystemReminder,
} from "../../extensions/lingcode/output-anomaly-guard/repeat-guard.ts";
import { stashRepeatGuardEnv } from "../repeat-guard-env.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

/** 假 Bash: 同名同形态, 连续调用返回完全一致的输出(零信息重复)。 */
const bashTool: AgentTool = {
	name: "Bash",
	label: "Bash",
	description: "fake bash for repeat-guard delivery test",
	parameters: Type.Object({ command: Type.String() }),
	execute: async () => ({ content: [{ type: "text", text: "same output" }], details: {} }),
};

const HINT_HEAD = "run 3 times in the current streak with identical output";

describe("repeat-guard steer 送达", () => {
	const harnesses: Harness[] = [];
	let restoreEnv: () => void;

	beforeEach(() => {
		restoreEnv = stashRepeatGuardEnv();
	});
	afterEach(() => {
		restoreEnv();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("模型持续吐 toolCall 时, 提醒在下一次 LLM 调用前注入(不是等循环结束)", async () => {
		// 本用例锁"提醒的送达通道"(followUp→steer), 与硬闸正交: 硬闸(默认 BLOCK_AT=4)会在第 4 次
		// 尝试处直接拦掉同命令同输出的循环, 之后 rule-a 的"段内第 3 次 end"不再发生 —— 提醒通道在默认配置下
		// 被硬闸先行覆盖(这正是期望行为: 提醒对退化循环无效)。故此处关硬闸, 单独验证提醒仍然走 steer 语义。
		process.env.LINGCODE_REPEAT_GUARD_BLOCK_AT = "0";
		const logLines: string[] = [];
		const harness = await createHarness({
			tools: [bashTool],
			extensionFactories: [
				(pi: ExtensionAPI) => {
					attachRepeatGuard(pi, (line) => logLines.push(line)); // 捕获埋点(默认写 stderr)
				},
			],
		});
		harnesses.push(harness);

		const hintTextPerCall: Array<string | undefined> = [];
		const record = (context: { messages: Array<{ role: string; content: unknown }> }) => {
			const hit = context.messages.find((m) => getMessageText(m).includes(HINT_HEAD));
			hintTextPerCall.push(hit ? getMessageText(hit) : undefined);
		};
		// call 1/2/3 持续发同一 bash; 第 3 次 end 时守卫 fire → call 4 必须已看到提醒。
		harness.setResponses([
			(context) => {
				record(context);
				return fauxAssistantMessage(fauxToolCall("Bash", { command: "ls -la" }), { stopReason: "toolUse" });
			},
			(context) => {
				record(context);
				return fauxAssistantMessage(fauxToolCall("Bash", { command: "ls -la" }), { stopReason: "toolUse" });
			},
			(context) => {
				record(context);
				return fauxAssistantMessage(fauxToolCall("Bash", { command: "ls -la" }), { stopReason: "toolUse" });
			},
			(context) => {
				record(context);
				return fauxAssistantMessage("done");
			},
		]);

		await harness.session.prompt("start");

		// 精确到模型实际看到的全文: call 4 的 context 里就是 <system-reminder> 包裹后的 rule-a 文案。
		expect(hintTextPerCall).toEqual([
			undefined,
			undefined,
			undefined,
			wrapSystemReminder(buildRuleAFollowUp(3, "ls -la")),
		]);
		// 提醒落会话历史为 display:false 的 custom 消息, 供 compaction/审计可见。
		expect(
			harness.session.messages.some(
				(m) => m.role === "custom" && m.customType === "repeatGuard:consecutive-duplicate",
			),
		).toBe(true);
		// 送达埋点: 真实链路上 message_start 回扩到扩展面 → delivered 行; fire 1 次 = delivered 1 次。
		expect(logLines.some((l) => l.includes("fire rule=consecutive"))).toBe(true);
		expect(logLines.filter((l) => l.includes("delivered customType=repeatGuard:consecutive-duplicate"))).toHaveLength(
			1,
		);
	});

	it("系统提示词循环控制条款随守卫装载/关闭(插件内实现)", async () => {
		const on = await createHarness({
			tools: [bashTool],
			extensionFactories: [
				(pi: ExtensionAPI) => {
					attachRepeatGuard(pi, () => {});
				},
			],
		});
		harnesses.push(on);
		on.setResponses([fauxAssistantMessage("hi")]);
		await on.session.prompt("start");
		// 循环控制条款注入; harness 用 customPrompt 无 # Harness 段 → 末尾裸追加。
		// 声明段已废, 不得再出现 System reminders 整段。
		expect(on.session.systemPrompt).toContain(`- ${REPEAT_GUARD_REMINDER_BULLET}`);
		expect(on.session.systemPrompt).not.toContain("System reminders:");
		expect(on.session.systemPrompt).not.toContain("report the blocker");

		process.env.LINGCODE_REPEAT_GUARD = "off";
		const off = await createHarness({
			tools: [bashTool],
			extensionFactories: [
				(pi: ExtensionAPI) => {
					attachRepeatGuard(pi, () => {});
				},
			],
		});
		harnesses.push(off);
		off.setResponses([fauxAssistantMessage("hi")]);
		await off.session.prompt("start");
		expect(off.session.systemPrompt).not.toContain("System reminders:");
		expect(off.session.systemPrompt).not.toContain(REPEAT_GUARD_REMINDER_BULLET);
		delete process.env.LINGCODE_REPEAT_GUARD;
	});
});
