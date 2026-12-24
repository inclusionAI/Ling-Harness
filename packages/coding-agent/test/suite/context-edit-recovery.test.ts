// ContextEditEntry 恢复留言(pi 466db0fec 的 lingcode 移植):
// length/overflow 与 transient-error 两种恢复都改为"盘上省略被放弃的 attempt":
// raw 条目保留(导出/计费/历史检索可见),投影停止发送,重建态不再回来。
// 钉三个面:省略条目落盘、raw 仍在、重建后的 agent 上下文不含被弃 attempt。

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./harness.ts";

function lastAssistantText(harness: Harness): string {
	const stateMessages = harness.session.agent.state.messages;
	for (let i = stateMessages.length - 1; i >= 0; i--) {
		const message = stateMessages[i] as Extract<AgentMessage, { role: "assistant" }>;
		if (message.role === "assistant") {
			const block = message.content.find((b): b is { type: "text"; text: string } => b.type === "text");
			return block?.text ?? "";
		}
	}
	return "";
}

function hasAssistantText(messages: readonly AgentMessage[], text: string): boolean {
	return messages.some(
		(message) =>
			message.role === "assistant" &&
			message.content.some((b): b is { type: "text"; text: string } => b.type === "text" && b.text === text),
	);
}

describe("context-edit recovery omissions", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("durably omits the truncated attempt on length recovery and keeps raw history", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 1_000_000, maxTokens: 100 }],
			settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
		});
		harnesses.push(harness);

		const truncatedText = "x".repeat(64);
		// Three provider calls: the truncated attempt, the recovery compaction's
		// summarization, and the retry. (The extension-supplied-summary tests bypass
		// the middle one; here the full unextended path runs.)
		harness.setResponses([
			() => fauxAssistantMessage(truncatedText, { stopReason: "length", timestamp: Date.now() + 10_000 }),
			() => fauxAssistantMessage("summary of the risky work"),
			() => fauxAssistantMessage("recovered ok"),
		]);

		await harness.session.prompt("do something risky");

		const branch = harness.sessionManager.getBranch();
		const edits = branch.filter((entry) => entry.type === "context_edit");
		expect(edits).toHaveLength(1);
		const edit = edits[0];
		if (edit.type !== "context_edit") throw new Error("unreachable");
		expect(edit.replacement).toBeNull();

		// The omitted target is the length-stopped assistant; the raw entry survives.
		const target = harness.sessionManager.getEntry(edit.targetId);
		expect(target?.type).toBe("message");
		if (target?.type !== "message") throw new Error("unreachable");
		expect(target.message.role).toBe("assistant");
		expect(target.message).toMatchObject({ stopReason: "length" });

		// Retry ran and completed.
		expect(harness.faux.state.callCount).toBe(3);
		expect(lastAssistantText(harness)).toBe("recovered ok");

		// Rebuilt context omits the abandoned attempt durably.
		expect(hasAssistantText(harness.sessionManager.buildSessionContext().messages, truncatedText)).toBe(false);
		expect(hasAssistantText(harness.session.agent.state.messages, truncatedText)).toBe(false);
	});

	it("pairs transient-error retries with durable omissions", async () => {
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } },
		});
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("recovered after retry"),
		]);

		await harness.session.prompt("test");

		const branch = harness.sessionManager.getBranch();
		const edits = branch.filter((entry) => entry.type === "context_edit");
		expect(edits).toHaveLength(1);
		const edit = edits[0];
		if (edit.type !== "context_edit") throw new Error("unreachable");
		expect(edit.replacement).toBeNull();

		const target = harness.sessionManager.getEntry(edit.targetId);
		expect(target?.type).toBe("message");
		if (target?.type !== "message") throw new Error("unreachable");
		expect(target.message).toMatchObject({ role: "assistant", stopReason: "error" });

		// The retry's provider context must not carry the failed attempt.
		expect(
			harness.sessionManager
				.buildSessionContext()
				.messages.some((message) => (message as { stopReason?: string }).stopReason === "error"),
		).toBe(false);
		expect(lastAssistantText(harness)).toBe("recovered after retry");
	});
});
