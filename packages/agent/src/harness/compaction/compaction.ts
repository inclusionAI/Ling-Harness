import {
	type Api,
	type AssistantMessage,
	availableOutputTokens,
	type Context,
	contentText,
	estimateCharsTokens,
	type Model,
	type Models,
	type RetryCallbacks,
	type RetryPolicy,
	retryAssistantCall,
	type SimpleStreamOptions,
	type Usage,
	uuidv7,
} from "@earendil-works/pi-ai";
import type { AgentMessage, ThinkingLevel } from "../../types.ts";
import { convertToLlm, createBranchSummaryMessage, createCompactionSummaryMessage } from "../messages.ts";
import { buildSessionContext } from "../session/context.ts";
import type { CompactionEntry, Entry } from "../session/types.ts";
import { CompactionError, err, ok, type Result } from "../types.ts";
import { getCompactGuardBridge } from "./compact-guard-bridge.ts";
import {
	SUMMARIZATION_PROMPT,
	serializeConversation,
	TURN_PREFIX_SUMMARIZATION_PROMPT,
	UPDATE_SUMMARIZATION_PROMPT,
} from "./utils.ts";

function safeJsonStringify(value: unknown): string {
	try {
		return JSON.stringify(value) ?? "undefined";
	} catch {
		return "[unserializable]";
	}
}

function getMessageFromEntry(entry: Entry): AgentMessage | undefined {
	if (entry.type === "message") {
		return entry.message as AgentMessage;
	}
	if (entry.type === "branch_summary") {
		return createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp);
	}
	if (entry.type === "compaction") {
		return createCompactionSummaryMessage(entry.summary, entry.tokensBefore, entry.timestamp);
	}
	return undefined;
}

function getMessageFromEntryForCompaction(entry: Entry): AgentMessage | undefined {
	if (entry.type === "compaction") {
		return undefined;
	}
	return getMessageFromEntry(entry);
}

/** Generated compaction data ready to be persisted as a compaction entry. */
export interface CompactResult<T = unknown> {
	/** Summary text that replaces compacted history in future context. */
	summary: string;
	/** Estimated context tokens before compaction. */
	tokensBefore: number;
	/** Usage from the LLM call(s) that generated this summary, if available. */
	usage?: Usage;
	/** Retained recent messages stored directly on the compaction entry. */
	retainedTail: AgentMessage[];
	/** Optional implementation-specific details stored with the compaction entry. */
	details?: T;
}

export async function completeSimpleWithRetries(
	models: Models,
	model: Model<Api>,
	context: Context,
	options: SimpleStreamOptions,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
): Promise<AssistantMessage> {
	// Summaries are standalone requests, so isolate routing and avoid cache writes that cannot be reused.
	const requestOptions: SimpleStreamOptions = {
		...options,
		cacheRetention: "none",
		sessionId: uuidv7(),
	};
	return retryAssistantCall(
		() => models.completeSimple(model, context, requestOptions),
		retry,
		requestOptions.signal,
		callbacks,
	);
}

function combineUsage(first: Usage, second: Usage): Usage {
	return {
		input: first.input + second.input,
		output: first.output + second.output,
		cacheRead: first.cacheRead + second.cacheRead,
		cacheWrite: first.cacheWrite + second.cacheWrite,
		...(first.cacheWrite1h !== undefined || second.cacheWrite1h !== undefined
			? { cacheWrite1h: (first.cacheWrite1h ?? 0) + (second.cacheWrite1h ?? 0) }
			: {}),
		...(first.reasoning !== undefined || second.reasoning !== undefined
			? { reasoning: (first.reasoning ?? 0) + (second.reasoning ?? 0) }
			: {}),
		totalTokens: first.totalTokens + second.totalTokens,
		cost: {
			input: first.cost.input + second.cost.input,
			output: first.cost.output + second.cost.output,
			cacheRead: first.cost.cacheRead + second.cost.cacheRead,
			cacheWrite: first.cost.cacheWrite + second.cost.cacheWrite,
			total: first.cost.total + second.cost.total,
		},
	};
}

/** Compaction thresholds and retention settings. */
export interface CompactionSettings {
	/** Enable automatic compaction decisions. */
	enabled: boolean;
	/** Tokens reserved for summary prompt and output. */
	reserveTokens: number;
	/** Approximate recent-context tokens to keep after compaction. */
	keepRecentTokens: number;
}

/** Default compaction settings used by the harness. */
export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = {
	enabled: true,
	reserveTokens: 16384,
	keepRecentTokens: 20000,
};

// ============================================================================
// Reserve policy
// ============================================================================
//
// `reserveTokens` is the room the next answer needs, so a fixed 16384 is only
// correct for a 16k-output model. On a 200K/32K model the threshold would sit at
// 91.8% and the request-side clamp (contextWindow - input - 4096) cuts the answer
// to ~12.3k, or to 1k of visible text once a 16k thinking budget is subtracted,
// which turns into repeated truncate-and-recover cycles. When no reserve is
// configured, derive it from the model's own output budget instead (output
// budget + safety margin, capped).

/** Margin added to the model's output budget when deriving a reserve. */
export const OUTPUT_RESERVE_SAFETY_TOKENS = 2_048;
/** Ceiling on the derived reserve, as a share of the context window. */
export const MAX_OUTPUT_RESERVE_WINDOW_RATIO = 0.25;
/** Hard ceiling on any reserve (configured or derived), as a share of the window. */
export const MAX_COMPACTION_RESERVE_WINDOW_RATIO = 0.5;
/** Ceiling on summarization output, decoupled from the reserve. */
export const MAX_SUMMARY_OUTPUT_TOKENS = 16_384;

/** The model fields the reserve policy needs. */
export interface CompactionModelWindow {
	contextWindow: number;
	maxTokens: number;
}

/**
 * Derive the reserve for a model that has no configured reserve.
 *
 * Returns undefined when the window is unknown, so callers keep their static
 * default rather than guessing.
 */
export function deriveReserveTokens(model: CompactionModelWindow): number | undefined {
	if (!Number.isFinite(model.contextWindow) || model.contextWindow <= 0) return undefined;
	const windowCap = Math.floor(model.contextWindow * MAX_OUTPUT_RESERVE_WINDOW_RATIO);
	if (windowCap < 1) return undefined;
	const outputBudget = Number.isFinite(model.maxTokens) ? Math.max(0, model.maxTokens) : 0;
	return Math.max(1, Math.min(outputBudget + OUTPUT_RESERVE_SAFETY_TOKENS, windowCap));
}

/**
 * Cap a reserve so the threshold stays reachable. A reserve at or above the
 * window makes `contextWindow - reserveTokens` non-positive, so every turn
 * compacts and no compaction can satisfy the threshold.
 */
export function clampReserveTokensToWindow(reserveTokens: number, contextWindow: number): number {
	if (!Number.isFinite(contextWindow) || contextWindow <= 0) return reserveTokens;
	const cap = Math.max(1, Math.floor(contextWindow * MAX_COMPACTION_RESERVE_WINDOW_RATIO));
	return Math.min(reserveTokens, cap);
}

/**
 * Cap the retained tail so a compacted context fits back under the threshold.
 *
 * Convergence requires `keepRecentTokens + summary < contextWindow -
 * reserveTokens`; without this the default 20k tail alone can exceed the whole
 * threshold on a small window, and every turn boundary re-compacts (each pass
 * paying for an LLM summary). `summaryOutputTokens` must be the same cap the
 * summarization request uses, so the bound matches what compaction produces.
 */
export function clampKeepRecentTokens(args: {
	keepRecentTokens: number;
	contextWindow: number;
	reserveTokens: number;
	summaryOutputTokens: number;
}): number {
	if (!Number.isFinite(args.contextWindow) || args.contextWindow <= 0) {
		return Math.max(0, args.keepRecentTokens);
	}
	const threshold = args.contextWindow - args.reserveTokens;
	const maxKeepRecent = Math.max(1, Math.floor(threshold - Math.max(0, args.summaryOutputTokens)));
	return Math.min(Math.max(0, args.keepRecentTokens), maxKeepRecent);
}

/**
 * Output cap for a summary request.
 *
 * Bounded by a fixed ceiling (a summary is carried in every later request, so a
 * large one is self-defeating), by the reserve share it may occupy, and by the
 * model's own output cap. The default share preserves the historical
 * `0.8 * reserveTokens` history-summary budget while the ceiling stops a raised
 * reserve from inflating summary output.
 */
export function summarizationMaxOutputTokens(
	reserveTokens: number,
	modelMaxTokens: number,
	reserveShare = 0.8,
): number {
	const reserveShareTokens = Math.floor(reserveShare * Math.max(0, reserveTokens));
	const modelCap = Number.isFinite(modelMaxTokens) && modelMaxTokens > 0 ? modelMaxTokens : Number.POSITIVE_INFINITY;
	return Math.max(1, Math.min(MAX_SUMMARY_OUTPUT_TOKENS, reserveShareTokens, modelCap));
}

/**
 * Worst-case summary output a single compaction can persist.
 *
 * A split turn produces TWO summaries that are concatenated into one compaction
 * entry — the history summary (default share) and the turn-prefix summary (half
 * that share) — so the entry can weigh the sum of both caps. Bounds that must
 * hold for every compaction (the retained tail, whether compaction can restore
 * the answer floor) use this sum, not the single-request cap.
 */
export function summarizationTokensUpperBound(reserveTokens: number, modelMaxTokens: number): number {
	return (
		summarizationMaxOutputTokens(reserveTokens, modelMaxTokens) +
		summarizationMaxOutputTokens(reserveTokens, modelMaxTokens, 0.5)
	);
}

/**
 * Answer room below which a request is not worth sending.
 *
 * The request-side clamp keeps every request legal by cutting `max_tokens`, and
 * near the window that cut reaches a few hundred tokens: the answer is a stub,
 * the turn ends in a length stop, and recovery spends an LLM summary anyway. A
 * floor turns that into "prepare the context first" — cheaper in both tokens and
 * wall-clock. It is deliberately a small constant, not the model's output
 * budget: reserving the full budget is the threshold's job (see
 * `deriveReserveTokens`), and gating on it would compact from a third of the
 * window on models with a very large output cap.
 */
export const MIN_REQUEST_OUTPUT_TOKENS = 4_096;

/** Which condition asked for a context preparation, for the compaction reason. */
export type CompactionTrigger = "threshold" | "output-floor";

/**
 * The floor branch alone: true when the request would have less than `floorTokens`
 * of answer room left and compacting can restore it.
 *
 * Callers that run the threshold check separately (or that only care about
 * requests which cannot be sent as intended, such as the preflight for a prompt's
 * first request) compose this directly instead of a flag-carrying predicate.
 *
 * `contextTokens` must be in the same space the request clamp uses: a
 * usage-anchored estimate, which already contains the system prompt and tools —
 * see `estimateRequestPrefixTokens` for the un-anchored case. Passing
 * `summaryTokensUpperBound` suppresses the trigger unless compaction restores the
 * floor: a window too small to hold the floor, the safety margin and the retained
 * tail has no room to restore, and firing there would compact on every turn
 * without ever helping.
 */
export function outputRoomBelowFloor(args: {
	contextTokens: number;
	contextWindow: number;
	settings: CompactionSettings;
	floorTokens?: number;
	summaryTokensUpperBound?: number;
}): boolean {
	if (!args.settings.enabled) return false;
	if (!Number.isFinite(args.contextWindow) || args.contextWindow <= 0) return false;
	const floor = args.floorTokens ?? MIN_REQUEST_OUTPUT_TOKENS;
	const available = availableOutputTokens(args.contextWindow, args.contextTokens);
	if (available >= floor) return false;
	if (args.summaryTokensUpperBound !== undefined) {
		const compactedTokens = Math.max(0, args.settings.keepRecentTokens) + Math.max(0, args.summaryTokensUpperBound);
		if (availableOutputTokens(args.contextWindow, compactedTokens) < floor) return false;
	}
	return true;
}

/**
 * Classify why a request needs context preparation, or undefined when it does not.
 *
 * Single source of truth for the `reason` reported to extensions and the UI:
 * producers pass the returned value through instead of re-deriving it from token
 * counts, which can disagree with the check that actually fired.
 */
export function compactionTriggerForOutputRoom(args: {
	contextTokens: number;
	contextWindow: number;
	settings: CompactionSettings;
	floorTokens?: number;
	summaryTokensUpperBound?: number;
}): CompactionTrigger | undefined {
	if (!args.settings.enabled) return undefined;
	if (!Number.isFinite(args.contextWindow) || args.contextWindow <= 0) return undefined;
	if (shouldCompact(args.contextTokens, args.contextWindow, args.settings)) return "threshold";
	return outputRoomBelowFloor(args) ? "output-floor" : undefined;
}

/** Calculate total context tokens from provider usage. */
export function calculateContextTokens(usage: Usage): number {
	return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}
function getAssistantUsage(msg: AgentMessage): Usage | undefined {
	if (msg.role === "assistant" && "usage" in msg) {
		const assistantMsg = msg as AssistantMessage;
		if (
			assistantMsg.stopReason !== "aborted" &&
			assistantMsg.stopReason !== "error" &&
			assistantMsg.usage &&
			calculateContextTokens(assistantMsg.usage) > 0
		) {
			return assistantMsg.usage;
		}
	}
	return undefined;
}

/** Return usage from the last valid assistant message in session entries. */
export function getLastAssistantUsage(entries: Entry[]): Usage | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type === "message") {
			const usage = getAssistantUsage(entry.message as AgentMessage);
			if (usage) return usage;
		}
	}
	return undefined;
}

/** Estimated context-token usage for a message list. */
export interface ContextUsageEstimate {
	/** Estimated total context tokens. */
	tokens: number;
	/** Tokens reported by the most recent assistant usage block. */
	usageTokens: number;
	/** Estimated tokens after the most recent assistant usage block. */
	trailingTokens: number;
	/** Index of the message that provided usage, or null when none exists. */
	lastUsageIndex: number | null;
}

function getLastAssistantUsageInfo(messages: AgentMessage[]): { usage: Usage; index: number } | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const usage = getAssistantUsage(messages[i]);
		if (usage) return { usage, index: i };
	}
	return undefined;
}

/** Estimate context tokens for messages using provider usage when available. */
export function estimateContextTokens(messages: AgentMessage[]): ContextUsageEstimate {
	const usageInfo = getLastAssistantUsageInfo(messages);

	if (!usageInfo) {
		let estimated = 0;
		for (const message of messages) {
			estimated += estimateTokens(message);
		}
		return {
			tokens: estimated,
			usageTokens: 0,
			trailingTokens: estimated,
			lastUsageIndex: null,
		};
	}

	const usageTokens = calculateContextTokens(usageInfo.usage);
	let trailingTokens = 0;
	for (let i = usageInfo.index + 1; i < messages.length; i++) {
		trailingTokens += estimateTokens(messages[i]);
	}

	return {
		tokens: usageTokens + trailingTokens,
		usageTokens,
		trailingTokens,
		lastUsageIndex: usageInfo.index,
	};
}

/** Return whether context usage exceeds the configured compaction threshold. */
export function shouldCompact(contextTokens: number, contextWindow: number, settings: CompactionSettings): boolean {
	if (!settings.enabled) return false;
	return contextTokens > contextWindow - settings.reserveTokens;
}

const ESTIMATED_IMAGE_CHARS = 4800;

function estimateTextAndImageContentChars(content: string | Array<{ type: string; text?: string }>): number {
	if (typeof content === "string") {
		return content.length;
	}

	let chars = 0;
	for (const block of content) {
		if (block.type === "text" && block.text) {
			chars += block.text.length;
		} else if (block.type === "image") {
			chars += ESTIMATED_IMAGE_CHARS;
		}
	}
	return chars;
}

/**
 * Estimate token count for one message using pi-ai's characters-per-token ratio, so this
 * twin of the coding-agent estimator and the request clamp agree (see the coding-agent copy).
 */
export function estimateTokens(message: AgentMessage): number {
	let chars = 0;

	switch (message.role) {
		case "user": {
			chars = estimateTextAndImageContentChars(
				(message as { content: string | Array<{ type: string; text?: string }> }).content,
			);
			return estimateCharsTokens(chars);
		}
		case "assistant": {
			const assistant = message as AssistantMessage;
			for (const block of assistant.content) {
				if (block.type === "text") {
					chars += block.text.length;
				} else if (block.type === "thinking") {
					chars += block.thinking.length;
				} else if (block.type === "toolCall") {
					chars += block.name.length + safeJsonStringify(block.arguments).length;
				}
			}
			return estimateCharsTokens(chars);
		}
		case "custom":
		case "toolResult": {
			chars = estimateTextAndImageContentChars(message.content);
			return estimateCharsTokens(chars);
		}
		case "bashExecution": {
			chars = message.command.length + message.output.length;
			return estimateCharsTokens(chars);
		}
		case "branchSummary":
		case "compactionSummary": {
			chars = message.summary.length;
			return estimateCharsTokens(chars);
		}
	}

	return 0;
}
function findValidCutPoints(entries: Entry[], startIndex: number, endIndex: number): number[] {
	const cutPoints: number[] = [];
	for (let i = startIndex; i < endIndex; i++) {
		const entry = entries[i];
		switch (entry.type) {
			case "message": {
				const role = entry.message.role;
				switch (role) {
					case "bashExecution":
					case "custom":
					case "branchSummary":
					case "compactionSummary":
					case "user":
					case "assistant":
						cutPoints.push(i);
						break;
					case "toolResult":
						break;
				}
				break;
			}
			case "thinking_level_change":
			case "model_change":
			case "active_tools_change":
			case "compaction":
			case "branch_summary":
			case "custom":
				break;
		}
		if (entry.type === "branch_summary") cutPoints.push(i);
	}
	return cutPoints;
}

/** Find the user-visible message that starts the turn containing an entry. */
export function findTurnStartIndex(entries: Entry[], entryIndex: number, startIndex: number): number {
	for (let i = entryIndex; i >= startIndex; i--) {
		const entry = entries[i];
		if (entry.type === "branch_summary") {
			return i;
		}
		if (entry.type === "message") {
			const role = entry.message.role;
			if (role === "user" || role === "bashExecution") {
				return i;
			}
		}
	}
	return -1;
}

/** Cut point selected for compaction. */
export interface CutPointResult {
	/** Index of the first entry retained after compaction. */
	firstKeptEntryIndex: number;
	/** Index of the turn-start entry when the cut splits a turn, otherwise -1. */
	turnStartIndex: number;
	/** Whether the selected cut point splits an in-progress turn. */
	isSplitTurn: boolean;
}

/** Find the compaction cut point that keeps approximately the requested recent-token budget. */
export function findCutPoint(
	entries: Entry[],
	startIndex: number,
	endIndex: number,
	keepRecentTokens: number,
): CutPointResult {
	const cutPoints = findValidCutPoints(entries, startIndex, endIndex);

	if (cutPoints.length === 0) {
		return { firstKeptEntryIndex: startIndex, turnStartIndex: -1, isSplitTurn: false };
	}
	let accumulatedTokens = 0;
	let cutIndex = cutPoints[0];

	for (let i = endIndex - 1; i >= startIndex; i--) {
		const entry = entries[i];
		if (entry.type !== "message") continue;
		const messageTokens = estimateTokens(entry.message as AgentMessage);
		accumulatedTokens += messageTokens;
		if (accumulatedTokens >= keepRecentTokens) {
			// (孪生的 coding-agent 层 findCutPoint 有 pi #9740 尾部超大 tool result
			// 回退 `cutPoints.find(...) ?? cutPoints[last]`;pi 上游仅在那一层加了
			// 回退,本层保持 pi harness 原状 —— 同样的消息形态走两包割点可能不同。)
			for (let c = 0; c < cutPoints.length; c++) {
				if (cutPoints[c] >= i) {
					cutIndex = cutPoints[c];
					break;
				}
			}
			break;
		}
	}
	while (cutIndex > startIndex) {
		const prevEntry = entries[cutIndex - 1];
		if (prevEntry.type === "compaction") {
			break;
		}
		if (prevEntry.type === "message") {
			break;
		}
		cutIndex--;
	}
	const cutEntry = entries[cutIndex];
	const isUserMessage = cutEntry.type === "message" && cutEntry.message.role === "user";
	const turnStartIndex = isUserMessage ? -1 : findTurnStartIndex(entries, cutIndex, startIndex);

	return {
		firstKeptEntryIndex: cutIndex,
		turnStartIndex,
		isSplitTurn: !isUserMessage && turnStartIndex !== -1,
	};
}

export const SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

/**
 * Bridge-first adjudication for a summarization response.
 *
 * With the compact-guard plugin installed this salvages usable `length`-stopped
 * summaries and rejects stray tool calls; without it the response passes through
 * with pi's plain semantics (aborted/error handled by callers, no content checks).
 */
export function adjudicateSummarization(
	response: AssistantMessage,
	label: string,
): { failure?: string; text?: string } | undefined {
	return getCompactGuardBridge()?.resolveSummarization?.(response, label);
}

/** Generate or update a conversation summary for compaction. */
export async function generateSummary(
	currentMessages: AgentMessage[],
	models: Models,
	model: Model<Api>,
	reserveTokens: number,
	signal?: AbortSignal,
	customInstructions?: string,
	previousSummary?: string,
	thinkingLevel?: ThinkingLevel,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
): Promise<Result<string, CompactionError>> {
	const result = await generateSummaryWithUsage(
		currentMessages,
		models,
		model,
		reserveTokens,
		signal,
		customInstructions,
		previousSummary,
		thinkingLevel,
		retry,
		callbacks,
	);
	return result.ok ? ok(result.value.text) : err(result.error);
}

/** Generate or update a conversation summary and return its provider usage. */
export async function generateSummaryWithUsage(
	currentMessages: AgentMessage[],
	models: Models,
	model: Model<Api>,
	reserveTokens: number,
	signal?: AbortSignal,
	customInstructions?: string,
	previousSummary?: string,
	thinkingLevel?: ThinkingLevel,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
): Promise<Result<{ text: string; usage: Usage }, CompactionError>> {
	const maxTokens = summarizationMaxOutputTokens(reserveTokens, model.maxTokens);
	let basePrompt = previousSummary ? UPDATE_SUMMARIZATION_PROMPT : SUMMARIZATION_PROMPT;
	const promptOverride = getCompactGuardBridge()?.getSummarizationPrompt?.(
		previousSummary ? "update" : "summarization",
	);
	if (promptOverride !== undefined) basePrompt = promptOverride;
	if (customInstructions) {
		basePrompt = `${basePrompt}\n\nAdditional focus: ${customInstructions}`;
	}
	const llmMessages = convertToLlm(currentMessages);
	const conversationText = serializeConversation(llmMessages);
	let promptText = `<conversation>\n${conversationText}\n</conversation>\n\n`;
	if (previousSummary) {
		promptText += `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n`;
	}
	promptText += basePrompt;

	const summarizationMessages = [
		{
			role: "user" as const,
			content: [{ type: "text" as const, text: promptText }],
			timestamp: Date.now(),
		},
	];

	const completionOptions =
		model.reasoning && thinkingLevel && thinkingLevel !== "off"
			? { maxTokens, signal, reasoning: thinkingLevel }
			: { maxTokens, signal };

	const response = await completeSimpleWithRetries(
		models,
		model,
		{ systemPrompt: SUMMARIZATION_SYSTEM_PROMPT, messages: summarizationMessages },
		completionOptions,
		retry,
		callbacks,
	);
	if (response.stopReason === "aborted") {
		return err(new CompactionError("aborted", response.errorMessage || "Summarization aborted"));
	}
	if (response.stopReason === "error") {
		return err(
			new CompactionError(
				"summarization_failed",
				`Summarization failed: ${response.errorMessage || "Unknown error"}`,
			),
		);
	}
	const resolution = adjudicateSummarization(response, "Summarization");
	if (resolution?.failure) {
		return err(new CompactionError("summarization_failed", resolution.failure));
	}

	return ok({ text: resolution?.text ?? contentText(response.content), usage: response.usage });
}

/** Prepared inputs for a compaction run. */
export interface CompactionPreparation {
	/** Messages summarized into the history summary. */
	messagesToSummarize: AgentMessage[];
	/** Prefix messages summarized separately when compaction splits a turn. */
	turnPrefixMessages: AgentMessage[];
	/** Recent messages retained after compaction and stored on the compaction entry. */
	retainedTail: AgentMessage[];
	/** Whether compaction splits a turn. */
	isSplitTurn: boolean;
	/** Estimated context tokens before compaction. */
	tokensBefore: number;
	/** Previous compaction summary used for iterative updates. */
	previousSummary?: string;
	/** Settings used to prepare compaction. */
	settings: CompactionSettings;
}

/** Prepare session entries for compaction, or return undefined when compaction is not applicable. */
export function prepareCompaction(
	pathEntries: Entry[],
	settings: CompactionSettings,
): Result<CompactionPreparation | undefined, CompactionError> {
	if (pathEntries.length === 0 || pathEntries[pathEntries.length - 1].type === "compaction") {
		return ok(undefined);
	}

	let prevCompactionIndex = -1;
	for (let i = pathEntries.length - 1; i >= 0; i--) {
		if (pathEntries[i].type === "compaction") {
			prevCompactionIndex = i;
			break;
		}
	}

	let previousSummary: string | undefined;
	let compactableEntries = pathEntries;
	if (prevCompactionIndex >= 0) {
		const prevCompaction = pathEntries[prevCompactionIndex] as CompactionEntry;
		previousSummary = prevCompaction.summary;
		const virtualRetainedEntries: Entry[] = prevCompaction.retainedTail.map((message, index) => ({
			type: "message",
			id: `${prevCompaction.id}:retained:${index}`,
			parentId: index === 0 ? prevCompaction.id : `${prevCompaction.id}:retained:${index - 1}`,
			seq: prevCompaction.seq,
			timestamp: message.timestamp,
			message,
		}));
		compactableEntries = [...virtualRetainedEntries, ...pathEntries.slice(prevCompactionIndex + 1)];
	}
	const boundaryEnd = compactableEntries.length;

	const tokensBefore = estimateContextTokens(buildSessionContext(pathEntries).messages).tokens;

	const cutPoint = findCutPoint(compactableEntries, 0, boundaryEnd, settings.keepRecentTokens);
	const historyEnd = cutPoint.isSplitTurn ? cutPoint.turnStartIndex : cutPoint.firstKeptEntryIndex;
	const messagesToSummarize: AgentMessage[] = [];
	for (let i = 0; i < historyEnd; i++) {
		const msg = getMessageFromEntryForCompaction(compactableEntries[i]);
		if (msg) messagesToSummarize.push(msg);
	}
	const turnPrefixMessages: AgentMessage[] = [];
	if (cutPoint.isSplitTurn) {
		for (let i = cutPoint.turnStartIndex; i < cutPoint.firstKeptEntryIndex; i++) {
			const msg = getMessageFromEntryForCompaction(compactableEntries[i]);
			if (msg) turnPrefixMessages.push(msg);
		}
	}
	// A split turn costs a second summarization round trip and routes the prefix
	// through the much thinner TURN_PREFIX prompt. compact-guard (when installed)
	// decides whether the prefix pays for the extra round trip; without it the
	// split stands, as in pi.
	let isSplitTurn = cutPoint.isSplitTurn;
	if (isSplitTurn) {
		const turnPrefixTokens = turnPrefixMessages.reduce((sum, message) => sum + estimateTokens(message), 0);
		const fold = getCompactGuardBridge()?.shouldFoldTurnPrefix?.({
			turnPrefixTokens,
			historyMessageCount: messagesToSummarize.length,
		});
		if (fold) {
			messagesToSummarize.push(...turnPrefixMessages);
			turnPrefixMessages.length = 0;
			isSplitTurn = false;
		}
	}
	const retainedTail: AgentMessage[] = [];
	for (let i = cutPoint.firstKeptEntryIndex; i < boundaryEnd; i++) {
		const msg = getMessageFromEntryForCompaction(compactableEntries[i]);
		if (msg) retainedTail.push(msg);
	}
	return ok({
		messagesToSummarize,
		turnPrefixMessages,
		retainedTail,
		isSplitTurn,
		tokensBefore,
		previousSummary,
		settings,
	});
}
export {
	formatTruncationMarker,
	SUMMARIZATION_PROMPT,
	serializeConversation,
	TURN_PREFIX_SUMMARIZATION_PROMPT,
	UPDATE_SUMMARIZATION_INSTRUCTIONS,
	UPDATE_SUMMARIZATION_PROMPT,
} from "./utils.ts";

/** Generate compaction summary data from prepared session history. */
export async function compact(
	preparation: CompactionPreparation,
	models: Models,
	model: Model<Api>,
	customInstructions?: string,
	signal?: AbortSignal,
	thinkingLevel?: ThinkingLevel,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
): Promise<Result<CompactResult, CompactionError>> {
	const {
		messagesToSummarize,
		turnPrefixMessages,
		retainedTail,
		isSplitTurn,
		tokensBefore,
		previousSummary,
		settings,
	} = preparation;

	// compact-guard (when installed) can downgrade the thinking level for
	// summarization; without it the session level passes through, as in pi.
	thinkingLevel = getCompactGuardBridge()?.summarizationThinkingLevel?.(thinkingLevel) ?? thinkingLevel;

	let summary: string;
	let summaryUsage: Usage;

	if (isSplitTurn && turnPrefixMessages.length > 0) {
		let historyText = "No prior history.";
		let historyUsage: Usage | undefined;
		if (messagesToSummarize.length > 0) {
			const historyResult = await generateSummaryWithUsage(
				messagesToSummarize,
				models,
				model,
				settings.reserveTokens,
				signal,
				customInstructions,
				previousSummary,
				thinkingLevel,
				retry,
				callbacks,
			);
			if (!historyResult.ok) return err(historyResult.error);
			historyText = historyResult.value.text;
			historyUsage = historyResult.value.usage;
		}
		const turnPrefixResult = await generateTurnPrefixSummary(
			turnPrefixMessages,
			models,
			model,
			settings.reserveTokens,
			signal,
			thinkingLevel,
			retry,
			callbacks,
		);
		if (!turnPrefixResult.ok) return err(turnPrefixResult.error);
		summary = `${historyText}\n\n---\n\n**Turn Context (split turn):**\n\n${turnPrefixResult.value.text}`;
		summaryUsage = historyUsage
			? combineUsage(historyUsage, turnPrefixResult.value.usage)
			: turnPrefixResult.value.usage;
	} else {
		const summaryResult = await generateSummaryWithUsage(
			messagesToSummarize,
			models,
			model,
			settings.reserveTokens,
			signal,
			customInstructions,
			previousSummary,
			thinkingLevel,
			retry,
			callbacks,
		);
		if (!summaryResult.ok) return err(summaryResult.error);
		summary = summaryResult.value.text;
		summaryUsage = summaryResult.value.usage;
	}

	// compact-guard (when installed) can decorate the fresh summary, e.g. with
	// pinned verbatim task instructions carried across generations.
	summary =
		getCompactGuardBridge()?.enhanceSummary?.({
			summary,
			messages: [...messagesToSummarize, ...turnPrefixMessages],
			previousSummary,
		}) ?? summary;

	return ok({
		summary,
		tokensBefore,
		usage: summaryUsage,
		retainedTail,
	});
}
async function generateTurnPrefixSummary(
	messages: AgentMessage[],
	models: Models,
	model: Model<Api>,
	reserveTokens: number,
	signal?: AbortSignal,
	thinkingLevel?: ThinkingLevel,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
): Promise<Result<{ text: string; usage: Usage }, CompactionError>> {
	const maxTokens = summarizationMaxOutputTokens(reserveTokens, model.maxTokens, 0.5);
	const llmMessages = convertToLlm(messages);
	const conversationText = serializeConversation(llmMessages);
	const turnPrefixPrompt =
		getCompactGuardBridge()?.getSummarizationPrompt?.("turn-prefix") ?? TURN_PREFIX_SUMMARIZATION_PROMPT;
	// Headed sections instead of <conversation> tags: the tagged form let Fable 5.1
	// read the instructions as part of the transcript it was asked to summarize.
	const promptText = `# Conversation\n${conversationText}\n\n# Instructions\n${turnPrefixPrompt}`;
	const summarizationMessages = [
		{
			role: "user" as const,
			content: [{ type: "text" as const, text: promptText }],
			timestamp: Date.now(),
		},
	];

	const completionOptions =
		model.reasoning && thinkingLevel && thinkingLevel !== "off"
			? { maxTokens, signal, reasoning: thinkingLevel }
			: { maxTokens, signal };
	const response = await completeSimpleWithRetries(
		models,
		model,
		{ systemPrompt: SUMMARIZATION_SYSTEM_PROMPT, messages: summarizationMessages },
		completionOptions,
		retry,
		callbacks,
	);
	if (response.stopReason === "aborted") {
		return err(new CompactionError("aborted", response.errorMessage || "Turn prefix summarization aborted"));
	}
	if (response.stopReason === "error") {
		return err(
			new CompactionError(
				"summarization_failed",
				`Turn prefix summarization failed: ${response.errorMessage || "Unknown error"}`,
			),
		);
	}
	const resolution = adjudicateSummarization(response, "Turn prefix summarization");
	if (resolution?.failure) {
		return err(new CompactionError("summarization_failed", resolution.failure));
	}

	return ok({
		text: resolution?.text ?? contentText(response.content),
		usage: response.usage,
	});
}
