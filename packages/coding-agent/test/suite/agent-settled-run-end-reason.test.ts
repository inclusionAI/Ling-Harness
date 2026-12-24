import { fauxAssistantMessage, fauxThinking } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { toJsonEvent } from "../../src/modes/json-event.ts";
import { createHarness, type Harness } from "./harness.ts";

/**
 * LingCode: agent_settled 的 run 终局信号(runEndReason / truncated)。
 *
 * 背景: 三次 thinking-only length 截断后 guard 预算耗尽、消息被 accept,
 * 事件流只有 agent_end + agent_settled, executionStatus 仍记 completed, 无法区分截断终局。
 * 现补 runEndReason=length(取自会话末条 assistant), 供消费方识别截断收尾。
 */
describe("agent_settled run-end reason", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("正常收尾 → runEndReason=stop, truncated=false", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("done")]);

		await harness.session.prompt("hi");

		const settled = harness.eventsOfType("agent_settled");
		expect(settled).toHaveLength(1);
		expect(settled[0]?.runEndReason).toBe("stop");
		expect(settled[0]?.truncated).toBe(false);
		expect(settled[0]?.aborted).toBe(false);
	});

	it("Escape 中断收尾 → aborted=true(区分'模型自己停'与'被取消')", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("x".repeat(20_000))]);

		const sawMessageUpdate = new Promise<void>((resolve) => {
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "message_update") {
					unsubscribe();
					resolve();
				}
			});
		});

		const promptPromise = harness.session.prompt("hi");
		await sawMessageUpdate;
		await harness.session.abort();
		await promptPromise;

		const settled = harness.eventsOfType("agent_settled");
		expect(settled).toHaveLength(1);
		expect(settled[0]?.aborted).toBe(true);
		// 同一事件的 LingCode 口径终局信号:末条 assistant 是被中断的那条。
		expect(settled[0]?.runEndReason).toBe("aborted");
		expect(settled[0]?.truncated).toBe(false);
		expect(settled[0] && toJsonEvent(settled[0])).toMatchObject({
			type: "agent_settled",
			aborted: true,
			runEndReason: "aborted",
			truncated: false,
		});
	});

	it("length 截断收尾(无 toolCall, 无压缩可做) → runEndReason=length, truncated=true", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		// 典型形态: 正文空 + thinking 吃满预算, stopReason=length, 无 toolCall。
		harness.setResponses([fauxAssistantMessage([fauxThinking("x".repeat(4000))], { stopReason: "length" })]);

		await harness.session.prompt("hi");

		const settled = harness.eventsOfType("agent_settled");
		expect(settled).toHaveLength(1);
		expect(settled[0]?.runEndReason).toBe("length");
		expect(settled[0]?.truncated).toBe(true);
		// JSON 事件流(--mode json)原样带上该字段, 消费方可直接识别。
		expect(settled[0] && toJsonEvent(settled[0])).toMatchObject({
			type: "agent_settled",
			runEndReason: "length",
			truncated: true,
		});
		// 截断消息已落历史(message_end 持久化), 但 overflow 恢复分支会先把它从 agent state 移除
		// (会话太短、压缩无可做 → 静默收场)。终局信号必须读会话历史: 读 state 会得到 "user"/none,
		// 把截断终局误报成正常收尾。
		const persistedAssistant = harness
			.eventsOfType("message_end")
			.filter((event) => event.message.role === "assistant");
		const lastPersisted = persistedAssistant.at(-1)?.message;
		expect(lastPersisted?.role === "assistant" ? lastPersisted.stopReason : undefined).toBe("length");
		expect(harness.session.messages[harness.session.messages.length - 1]?.role).toBe("user");
	});

	// The session counts as busy until it settles, so abort() during the post-run auto-compaction
	// still sets the abort request. That must not report the already-finished answer as cancelled:
	// a consumer reading `aborted` would discard a complete answer, and `aborted: true` next to
	// `runEndReason: "stop"` contradicts the documented contract.
	it("post-run 压缩窗口内 abort → aborted=false, 与 runEndReason=stop 一致", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-small", name: "Faux Small", contextWindow: 2000, maxTokens: 100 }],
			settings: { compaction: { enabled: true, reserveTokens: 500, keepRecentTokens: 300 } },
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("a1"), fauxAssistantMessage("a2"), fauxAssistantMessage("summary")]);

		// 第一轮建立可压缩的历史; 第二轮的回答正常收尾, 但 2000 token 窗口下触发了 post-run 压缩。
		await harness.session.prompt(`r1 ${"x".repeat(2500)}`);

		const compactionStarted = new Promise<void>((resolve) => {
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "compaction_start") {
					unsubscribe();
					resolve();
				}
			});
		});

		const promptPromise = harness.session.prompt(`r2 ${"x".repeat(2500)}`);
		await compactionStarted;
		// Not awaited: abort() waits for idle, which only happens once the run settles.
		void harness.session.abort();
		await promptPromise;

		expect(harness.eventsOfType("compaction_start")).toHaveLength(1);
		const settled = harness.eventsOfType("agent_settled").at(-1);
		expect(settled?.runEndReason).toBe("stop");
		expect(settled?.aborted).toBe(false);
	});
});
