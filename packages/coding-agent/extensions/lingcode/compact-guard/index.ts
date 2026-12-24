// LingCode compact-guard: compaction/summary 的 lingcode 定制行为集合,完全独立插件。
//
// lingcode 定制逻辑单一属地: length 截断摘要抢救(salvage.ts)、短前缀折叠门、
// 摘要 thinking 降级、pinned verbatim 锚点(anchors.ts)、结构化摘要 prompt 变体
// (prompts.ts)、transcript 恢复指针、tool result 头尾保留序列化(tool-results.ts)。
// 经 pi.registerCompactGuardBridge 注册进 core 的模型无关触点(pi-agent-core
// harness compaction 的 compact-guard-bridge)。
//
// 插件默认装载(默认集成员;--disable-extensions compact-guard 单关);未装载时 core
// compaction 全链与新版 pi 行为一致。bridge 是 globalThis 进程级注册表,subagent
// 会话(noExtensions,无 extension runner)的 compaction 直调路径同样拿到这套行为。
import type { CompactGuardBridge, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { type ExtensionAPI, logExtensionTelemetry } from "@earendil-works/pi-coding-agent";
import { applyPinnedAnchorsToSummary } from "./anchors.ts";
import {
	SUMMARIZATION_PROMPT_VARIANT,
	TURN_PREFIX_SUMMARIZATION_PROMPT_VARIANT,
	UPDATE_SUMMARIZATION_PROMPT_VARIANT,
} from "./prompts.ts";
import { resolveSummarization } from "./salvage.ts";
import { serializeToolResult } from "./tool-results.ts";

/**
 * Minimum estimated turn-prefix size that justifies a second summarization call.
 * Below this the prefix is folded into the history summarization input, so
 * compaction stays at one round trip.
 */
const TURN_PREFIX_MIN_TOKENS = 8000;

/**
 * Thinking level for summarization calls.
 *
 * Summarization is a transform, not a reasoning task. A large share of summary response
 * tokens can be reasoning that is thrown away, and that reasoning competes with the
 * summary itself for the `maxTokens` budget. Set LINGCODE_COMPACTION_THINKING=on
 * to restore the session's thinking level.
 */
function summarizationThinkingLevel(sessionLevel: ThinkingLevel | undefined): ThinkingLevel | undefined {
	const override = (process.env.LINGCODE_COMPACTION_THINKING ?? "").toLowerCase();
	if (override === "on" || override === "1" || override === "true") return sessionLevel;
	return "off";
}

/**
 * Append the recovery pointer to a compaction summary when it is rendered into
 * LLM context. Called at message-assembly time (NOT at persistence time) so the
 * stored entry summary stays pure and the pointer never accumulates across
 * generations. Callers without a transcript path pass undefined and the summary
 * is returned unchanged.
 */
function appendTranscriptPointer(summary: string, transcriptPath: string | undefined): string {
	if (!transcriptPath) return summary;
	return `${summary}\n\nIf you need specific details from before compaction (like exact code snippets, error messages, or content you generated), read the full session transcript at: ${transcriptPath} (it can be very large — prefer targeted ranges via offset/limit over reading it whole)`;
}

export default function (pi: ExtensionAPI): void {
	// 注册成功与否必须从日志可判定(区分 compact-guard 生效与上游默认态的唯一证据)。
	if (typeof pi.registerCompactGuardBridge !== "function") {
		// 宿主 API 缺失 = 版本错配,不能静默 no-op(否则名义装载成功、行为等于 plugin-off)。
		logExtensionTelemetry(
			"[compact-guard] load failed: host API registerCompactGuardBridge is missing (pi-coding-agent/pi-agent-core version mismatch); compaction stays on pi behavior",
		);
		return;
	}
	const bridge: CompactGuardBridge = {
		resolveSummarization,
		shouldFoldTurnPrefix: ({ turnPrefixTokens, historyMessageCount }) =>
			historyMessageCount === 0 || turnPrefixTokens < TURN_PREFIX_MIN_TOKENS,
		enhanceSummary: ({ summary, messages, previousSummary }) =>
			applyPinnedAnchorsToSummary(summary, messages, previousSummary),
		summarizationThinkingLevel,
		getSummarizationPrompt: (kind: "summarization" | "update" | "turn-prefix") => {
			if (kind === "summarization") return SUMMARIZATION_PROMPT_VARIANT;
			if (kind === "update") return UPDATE_SUMMARIZATION_PROMPT_VARIANT;
			return TURN_PREFIX_SUMMARIZATION_PROMPT_VARIANT; // turn-prefix 也是 repeat-guard 死区
		},
		appendTranscriptPointer,
		serializeToolResult,
	};
	pi.registerCompactGuardBridge(bridge);
	logExtensionTelemetry(
		"[compact-guard] loaded (touchpoints=7, turn-prefix-min=8000, salvage-min-chars=500, tool-result-tail=500)",
	);
}
