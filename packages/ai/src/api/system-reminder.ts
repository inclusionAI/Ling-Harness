/**
 * Fallback wire form for mid-history reminders.
 *
 * The primary path is a mid-conversation `role:"system"` message (internal
 * `api_system` type), gated on the `mid_conv_system` model capability and the
 * `mid-conversation-system-*` beta. Providers that cannot carry a mid-history system
 * role — the Anthropic Messages API among them — fall back instead: render the
 * reminder as a user message wrapped in `<system-reminder>`, then merge
 * adjacent user messages (`mergeAdjacentUserMessages`).
 *
 * Providers with a mid-history `system` branch (openai-completions, mistral) pass the
 * stored `SystemMessage` through unchanged.
 */
import type { ImageContent, Message, SystemMessage, TextContent, UserMessage } from "../types.ts";

const SYSTEM_REMINDER_OPEN = "<system-reminder>";
const SYSTEM_REMINDER_CLOSE = "</system-reminder>";

function wrapInSystemReminder(text: string): string {
	return `${SYSTEM_REMINDER_OPEN}\n${text}\n${SYSTEM_REMINDER_CLOSE}`;
}

function toContentBlocks(content: string | (TextContent | ImageContent)[]): (TextContent | ImageContent)[] {
	return typeof content === "string" ? [{ type: "text", text: content }] : content;
}

/**
 * Wrapping is idempotent so an already-tagged reminder is not wrapped twice
 */
function systemMessageToUserMessage(message: SystemMessage): UserMessage {
	return {
		role: "user",
		content: toContentBlocks(message.content).map((block) =>
			block.type === "text" && !block.text.startsWith(SYSTEM_REMINDER_OPEN)
				? { ...block, text: wrapInSystemReminder(block.text) }
				: block,
		),
		timestamp: message.timestamp,
	};
}

/**
 * 相邻 user 消息合并规则:
 * 相邻 user 消息合并成一条。Bedrock 不接受连续 user 消息;部分 first-party provider 也会把它们并成单个 user turn。
 * 文本块保持独立,只在接缝处给前一条的末块补 "\n",块前缀不变——
 * 合并/`<system-reminder>` 判定依赖 startsWith,不能把内容拼进前块。
 */
export function mergeAdjacentUserMessages(messages: Message[]): Message[] {
	const merged: Message[] = [];
	for (const message of messages) {
		const previous = merged[merged.length - 1];
		if (previous?.role === "user" && message.role === "user") {
			const aBlocks = [...toContentBlocks(previous.content)];
			const bBlocks = toContentBlocks(message.content);
			const lastA = aBlocks[aBlocks.length - 1];
			const firstB = bBlocks[0];
			if (lastA?.type === "text" && firstB?.type === "text") {
				aBlocks[aBlocks.length - 1] = { ...lastA, text: `${lastA.text}\n` };
			}
			merged[merged.length - 1] = { ...previous, content: [...aBlocks, ...bBlocks] };
			continue;
		}
		merged.push(message);
	}
	return merged;
}

/**
 * Fallback rendering for providers without a mid-history `system` role: convert every
 * system reminder to a user message, then merge adjacent user messages. Empty
 * system messages stay no-ops (such providers used to drop them).
 */
export function applySystemReminderFallback(messages: Message[]): Message[] {
	const converted: Message[] = [];
	for (const message of messages) {
		if (message.role !== "system") {
			converted.push(message);
			continue;
		}
		if (message.content.length === 0) continue;
		converted.push(systemMessageToUserMessage(message));
	}
	return mergeAdjacentUserMessages(converted);
}
