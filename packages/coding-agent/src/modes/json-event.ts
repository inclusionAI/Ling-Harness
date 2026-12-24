import type { Usage } from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "../core/agent-session.ts";

/**
 * LingCode: 预览通道事件 —— `provisional: true` 的 message_start/message_update 与其撤回
 * `message_discard`。不是提交: 从不进 context/state/history/落盘。
 *
 * 忽略这些事件的消费方看到的是与守卫前逐事件一致的**会话事件流**提交流(近空 start +
 * delta 重放 + message_end 权威正文)。注意线协议默认还会各自过滤一部分(见下面两个 helper):
 * JSON 连 delta 一起滤(只留 start/end), RPC 只滤预览通道(delta 原样透传)。
 *
 * 放在线协议模块(而非 pi-agent-core)是刻意的: src/cli.ts 被测试用原生 node spawn 时,
 * 跨包 import 解析到 packages/agent/dist, 新增导出必须重建 dist 才能用。
 */
export function isPreviewEvent(event: { type: string; provisional?: boolean }): boolean {
	return (
		event.type === "message_discard" ||
		((event.type === "message_start" || event.type === "message_update") && event.provisional === true)
	);
}

/**
 * JSON 轨迹默认只发 start/end: `message_update`(逐 token delta, 体积占 jsonl ~98%, 旧有 fork
 * 口径)与守卫预览通道一并过滤; `PI_LOG_STREAMING=1`(showStreaming)时全量透出。
 */
export function shouldDropJsonStreamEvent(event: AgentSessionEvent, showStreaming: boolean): boolean {
	return !showStreaming && (event.type === "message_update" || isPreviewEvent(event));
}

/**
 * RPC 默认只滤预览通道(provisional + message_discard), **提交流的原样透传** —— delta 照发,
 * 与守卫前逐事件一致(守卫关闭时该过滤是 no-op)。`PI_LOG_STREAMING=1` 时连预览一并透出
 * (调试/预览能力), 协议级能力协商留作后续。
 */
export function shouldDropRpcStreamEvent(event: AgentSessionEvent, showStreaming: boolean): boolean {
	return !showStreaming && isPreviewEvent(event);
}

type WithoutPartial<T> = T extends { partial: unknown } ? Omit<T, "partial"> : T;

type ToJsonEvent<T> = T extends {
	type: "message_update";
	assistantMessageEvent: infer TAssistantMessageEvent;
}
	? {
			type: "message_update";
			usage: Usage;
			assistantMessageEvent: WithoutPartial<TAssistantMessageEvent>;
			/** LingCode: live preview while an output-anomaly guard is streaming; retracted by `message_discard`. */
			provisional?: boolean;
		}
	: T;

/** Session event shape emitted by the JSON and RPC stdout protocols. */
export type JsonAgentSessionEvent = ToJsonEvent<AgentSessionEvent>;

type MessageUpdateEvent = Extract<AgentSessionEvent, { type: "message_update" }>;
type JsonMessageUpdateEvent = Extract<JsonAgentSessionEvent, { type: "message_update" }>;

/**
 * Remove cumulative assistant snapshots from streaming wire events.
 * `message_start` provides the initial message, deltas build it, and
 * `message_end` provides the final authoritative message. Cumulative usage
 * remains available because its size is constant.
 *
 * LingCode: with an output-anomaly guard loaded, the committed sequence is unchanged (near-empty
 * `message_start` + replayed deltas + authoritative `message_end`), while `provisional` preview
 * events and `message_discard` are additive. Callers decide whether to surface those (both the JSON
 * and RPC stdout protocols filter them by default; `PI_LOG_STREAMING=1` opts in).
 */
export function toJsonEvent(event: MessageUpdateEvent): JsonMessageUpdateEvent;
export function toJsonEvent(event: AgentSessionEvent): JsonAgentSessionEvent;
export function toJsonEvent(event: AgentSessionEvent): JsonAgentSessionEvent {
	if (event.type !== "message_update") {
		return event;
	}
	if (event.message.role !== "assistant") {
		throw new Error("message_update message is not an assistant message");
	}

	const assistantMessageEvent = event.assistantMessageEvent;
	const provisional = event.provisional === true ? { provisional: true as const } : {};
	if (!("partial" in assistantMessageEvent)) {
		return { type: "message_update", usage: event.message.usage, assistantMessageEvent, ...provisional };
	}

	const { partial: _partial, ...deltaEvent } = assistantMessageEvent;
	return { type: "message_update", usage: event.message.usage, assistantMessageEvent: deltaEvent, ...provisional };
}
