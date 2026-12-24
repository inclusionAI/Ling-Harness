// JSON/RPC 线协议默认只发提交流: message_update 与守卫预览通道(provisional + message_discard)
// 默认过滤; PI_LOG_STREAMING=1 时透出。toJsonEvent 必须保留 provisional 标记(delta-only 编码)。
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, test } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import {
	isPreviewEvent,
	shouldDropJsonStreamEvent,
	shouldDropRpcStreamEvent,
	toJsonEvent,
} from "../src/modes/json-event.ts";

function assistantMessage(): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "done" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 1,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 3,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

const message = assistantMessage();

function event(value: object): AgentSessionEvent {
	return value as unknown as AgentSessionEvent;
}

const deltaEvent = event({
	type: "message_update",
	message,
	assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "done", partial: message },
});
const previewDeltaEvent = event({
	type: "message_update",
	message,
	assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "done", partial: message },
	provisional: true,
});
const previewStartEvent = event({ type: "message_start", message, provisional: true });
const discardEvent = event({ type: "message_discard", reason: "retry", attempt: 1 });
const committedStartEvent = event({ type: "message_start", message });
const endEvent = event({ type: "message_end", message });

describe("isPreviewEvent (预览通道判别)", () => {
	test("provisional 预览与 message_discard 为预览事件, 提交流不是", () => {
		for (const preview of [previewStartEvent, previewDeltaEvent, discardEvent]) {
			expect(isPreviewEvent(preview)).toBe(true);
		}
		for (const committed of [committedStartEvent, deltaEvent, endEvent]) {
			expect(isPreviewEvent(committed)).toBe(false);
		}
	});
});

describe("shouldDropJsonStreamEvent (JSON 轨迹: 默认只留 start/end)", () => {
	test("默认: delta 与预览通道事件被过滤, 提交流保留", () => {
		for (const dropped of [deltaEvent, previewDeltaEvent, previewStartEvent, discardEvent]) {
			expect(shouldDropJsonStreamEvent(dropped, false)).toBe(true);
		}
		expect(shouldDropJsonStreamEvent(committedStartEvent, false)).toBe(false);
		expect(shouldDropJsonStreamEvent(endEvent, false)).toBe(false);
	});

	test("PI_LOG_STREAMING=1(showStreaming): 全量透出", () => {
		for (const kept of [deltaEvent, previewDeltaEvent, previewStartEvent, discardEvent, endEvent]) {
			expect(shouldDropJsonStreamEvent(kept, true)).toBe(false);
		}
	});
});

describe("shouldDropRpcStreamEvent (RPC: 只滤预览通道, delta 照发)", () => {
	test("默认: 提交流(含 delta 重放)原样透传, 只有预览通道被过滤", () => {
		// 守卫开启与关闭都必须保持 delta 通道 —— 这是守卫前的 RPC 线流契约
		for (const kept of [deltaEvent, committedStartEvent, endEvent]) {
			expect(shouldDropRpcStreamEvent(kept, false)).toBe(false);
		}
		for (const dropped of [previewStartEvent, previewDeltaEvent, discardEvent]) {
			expect(shouldDropRpcStreamEvent(dropped, false)).toBe(true);
		}
	});

	test("PI_LOG_STREAMING=1(showStreaming): 连预览一并透出", () => {
		for (const kept of [deltaEvent, previewStartEvent, previewDeltaEvent, discardEvent, endEvent]) {
			expect(shouldDropRpcStreamEvent(kept, true)).toBe(false);
		}
	});
});

describe("toJsonEvent (delta-only 编码)", () => {
	test("provisional 标记保留, 累计 message/partial 剥离", () => {
		const encoded = toJsonEvent(previewDeltaEvent) as {
			type: string;
			provisional?: boolean;
			assistantMessageEvent: Record<string, unknown>;
			message?: unknown;
		};
		expect(encoded.type).toBe("message_update");
		expect(encoded.provisional).toBe(true);
		expect(encoded.message).toBeUndefined();
		expect(encoded.assistantMessageEvent).toEqual({ type: "text_delta", contentIndex: 0, delta: "done" });
	});

	test("非 provisional 事件不带标记", () => {
		const encoded = toJsonEvent(deltaEvent) as { provisional?: boolean };
		expect(encoded.provisional).toBeUndefined();
	});
});
