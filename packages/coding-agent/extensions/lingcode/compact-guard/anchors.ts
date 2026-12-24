// compact-guard: pinned verbatim 锚点(任务指令原文跨代保全)。
//
// 定位是"当前分支路径的首条 user 消息"(path-genesis),不是"session 首条"(探针核实:此前的"session 首条"注释强于实现)。/tree 导航后新分支 pin 自己的任务指令
// 是正确语义 —— 分支的任务连续性锚定分支自己的首条指令;被弃分支的任务由
// branch_summary 承载(非逐字是摘要的设计属性,其原文不在新路径上,从会话根解析反而会
// 把用户主动离开的任务钉进新分支)。fork/恢复重放同理均落在路径首条上。
// genesis 定位若是 entry id 而非位置,则 context_edit 省略不会让它滑位 —— 到移植
// context_edit 时必须改为按 id 解析(前瞻风险,今日不可触发)。
// 不依赖 LLM 自觉;跨代续传靠解析上一代摘要里的 <pinned-user-instructions> 块硬接力。
// 摘要 prompt 的 "All User Messages" 节配合承接中段用户消息(见 prompts.ts)。
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText, type Message } from "@earendil-works/pi-ai";

/** Anchors larger than this are not inlined verbatim (pasted logs etc.). */
const PINNED_ANCHOR_MAX_CHARS = 8000;

/** Total anchor cap across compaction generations (persisted + new). */
export const PINNED_ANCHOR_MAX_TOTAL = 4;

/** Extract the genesis user message (the task statement) for verbatim pinning. */
export function extractPinnedUserMessages(messages: AgentMessage[], options: { pinGenesis?: boolean } = {}): string[] {
	if (options.pinGenesis === false) return [];
	for (const message of messages) {
		if (message.role !== "user") continue;
		const text = contentText((message as Message).content, "").trim();
		if (text) return [text];
	}
	return [];
}

/**
 * Parse anchors persisted by a previous compaction so the original task
 * statement keeps its verbatim guarantee across every generation.
 */
export function parsePinnedAnchors(previousSummary: string | undefined): string[] {
	if (!previousSummary) return [];
	const match = previousSummary.match(/<pinned-user-instructions>([\s\S]*?)<\/pinned-user-instructions>/);
	if (!match) return [];
	return [...(match[1] ?? "").matchAll(/<instruction>([\s\S]*?)<\/instruction>/g)]
		.map((m) => (m[1] ?? "").trim())
		.filter((text) => text.length > 0 && text.length <= PINNED_ANCHOR_MAX_CHARS);
}

/**
 * Format pinned anchors as a verbatim block prefixed to the compacted summary.
 *
 * Anchors are persisted UNCONDITIONALLY: a compliant model may already quote
 * the task statement, and a "skip if already quoted" filter would then drop
 * the pin block, so the next generation's parsePinnedAnchors could not
 * recover it. A few duplicated tokens per compaction are cheaper than losing
 * the backstop. Texts containing the block markup itself are excluded to keep
 * the format parseable by parsePinnedAnchors.
 */
export function formatPinnedAnchors(anchors: string[]): string {
	const blocks = anchors.filter(
		(text) =>
			text.length > 0 &&
			text.length <= PINNED_ANCHOR_MAX_CHARS &&
			!text.includes("<instruction>") &&
			!text.includes("</pinned-user-instructions>"),
	);
	if (blocks.length === 0) return "";
	const body = blocks.map((text) => `<instruction>\n${text}\n</instruction>`).join("\n");
	return (
		"<pinned-user-instructions>\n" +
		"[Pinned verbatim — the user's original instructions; quote exactly, never rephrase, never drop]\n" +
		`${body}\n` +
		"</pinned-user-instructions>\n\n"
	);
}

/** Prepend pinned anchors to a freshly generated compaction summary. */
export function applyPinnedAnchorsToSummary(
	summary: string,
	messages: AgentMessage[],
	previousSummary: string | undefined,
): string {
	const isGenesis = !previousSummary;
	const persistedAnchors = parsePinnedAnchors(previousSummary);
	// Genesis-only pinning: on update compactions the range starts mid-session, so
	// nothing new is pinned; the original task statement is carried forward across
	// generations by parsePinnedAnchors. Mid-session user messages are intentionally
	// NOT pinned — the summarization prompt's "All User Messages" section keeps them.
	const rangeAnchors = extractPinnedUserMessages(messages, { pinGenesis: isGenesis });
	const mergedAnchors = [...persistedAnchors];
	for (const anchor of rangeAnchors) {
		if (!mergedAnchors.includes(anchor)) {
			mergedAnchors.push(anchor);
		}
	}
	const pinnedBlock = formatPinnedAnchors(mergedAnchors.slice(0, PINNED_ANCHOR_MAX_TOTAL));
	return pinnedBlock ? pinnedBlock + summary : summary;
}
