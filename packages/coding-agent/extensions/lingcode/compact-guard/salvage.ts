// compact-guard: length 截断摘要抢救。
//
// pi 上游语义: `length` stop 一律拒绝(截断摘要不得成为 checkpoint)。
// 压缩失败会让会话顶死在 context wall 上,比丢掉摘要最后一节更糟;因此对足够长的
// 截断摘要剥掉尾部半节后收编,仅碎片不可用时才判失败。
import { type AssistantMessage, contentText } from "@earendil-works/pi-ai";

/** Minimum usable length for a summary salvaged from a `length` stop. */
const MIN_SALVAGEABLE_SUMMARY_CHARS = 500;

/** Drop the trailing partial section of a summary cut off by a `length` stop.
 * Returns undefined when too little survives to be worth keeping. */
export function salvageTruncatedSummary(text: string): string | undefined {
	const lastSectionStart = text.lastIndexOf("\n## ");
	const body = (lastSectionStart > 0 ? text.slice(0, lastSectionStart) : text).trimEnd();
	if (body.length < MIN_SALVAGEABLE_SUMMARY_CHARS) return undefined;
	return `${body}\n\n[summary truncated: generation hit the token cap]`;
}

/**
 * 裁决一次摘要响应(compact-guard bridge resolveSummarization 的实现):
 *   - toolCall → 失败;
 *   - `length` + 可用长文 → 抢救文本;
 *   - `length` + 碎片 → 失败;
 *   - error/aborted/正常 → undefined,交回 core 按 pi 语义处理。
 */
export function resolveSummarization(
	response: AssistantMessage,
	label: string,
): { failure?: string; text?: string } | undefined {
	if (response.stopReason === "error" || response.stopReason === "aborted") return undefined;
	if (response.content.some((block) => block.type === "toolCall")) {
		return { failure: `${label} attempted to call a tool` };
	}
	if (response.stopReason === "length") {
		const salvaged = salvageTruncatedSummary(contentText(response.content));
		if (salvaged === undefined) {
			return { failure: `${label} failed: generation hit the token cap before producing a usable summary` };
		}
		return { text: salvaged };
	}
	return undefined;
}
