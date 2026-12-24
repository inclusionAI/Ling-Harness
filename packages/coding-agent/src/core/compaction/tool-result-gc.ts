/**
 * Tool-result garbage collection for the coding agent's context pipeline.
 *
 * Two mechanisms, both zero-LLM, both operating on the PROJECTED context (the
 * messages the provider will actually receive, with existing context edits
 * already applied):
 *
 *   Layer 1 — per-message aggregate budget. When the tool results that arrive
 *   in ONE wire user message exceed the budget (parallel tool calls in a single
 *   turn, or one oversized result), spill the largest ones to disk and replace
 *   them with a preview plus path. Catches what already burst, in that turn.
 *
 *   Layer 2 — stale-result eviction. Once the projected context crosses the
 *   compaction threshold, clear the LARGEST tool results outside the protected
 *   tail until it no longer does. This is the layer that trades one prompt
 *   cache break for one avoided LLM summarization.
 *
 * Both write through `appendContextEdit`, which is why this module carries no
 * state of its own. The stability rule both layers must obey is:
 *
 *   A tool result's fate is decided ONCE, when it first becomes a candidate.
 *   Replaced results carry a marker, which excludes them from later candidate
 *   passes, so they are replayed byte-identically from the session log. Results
 *   that were left alone stay left alone, because the wire message they arrived
 *   in never changes size.
 *
 * That is not an optimization. Re-deciding a result after it has been sent
 * changes an already-cached prefix, forcing a full re-write of everything after
 * it. Durable edits make the rule self-enforcing: the projection is the state,
 * so a resumed, reloaded or forked session replays the same decisions without a
 * reconstructed ledger.
 *
 * Decision functions live here and perform no I/O: `decideToolResultGc` chooses,
 * `spillToolResult` below performs the one write a decision implies, and
 * agent-session appends the edits that make the decision durable.
 */

import { randomBytes } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { generatePreview, PREVIEW_CHARS, persistedOutputMessage } from "@earendil-works/pi-agent-core";
import { type Message, mergeAdjacentUserMessages } from "@earendil-works/pi-ai";
import { createProcessBridgeRegistry } from "../bridge-registry.ts";
import { convertToLlm } from "../messages.ts";
import { type SpillTarget, spillFilePath, trackSpillFile } from "../session-spill.ts";

// ============================================================================
// Constants
// ============================================================================

/**
 * Per-wire-message aggregate limit on tool result size, in characters.
 *
 * The unit is a
 * wire user message, not a turn and not the conversation: consecutive
 * `toolResult` messages with no assistant between them become ONE user message
 * with N `tool_result` blocks (anthropic-messages.ts convertMessages walks the
 * run), so N parallel 40KB results are one ~200KB message — exactly the shape
 * the budget must see.
 */
export const TOOL_RESULT_PER_MESSAGE_CHARS = 200_000;

/**
 * Characters a spilled result costs after the spill: the preview plus wrapper.
 *
 * An estimate, not the exact width — the wrapper embeds the temp path, which is
 * only chosen when the file is written — and deliberately an upper bound, so the
 * budget loop stops no earlier than the real wire message would require.
 */
const SPILL_REPLACEMENT_CHARS = PREVIEW_CHARS + 256;

/**
 * Characters of tool result content per estimated token.
 *
 * Matches the chars/4 heuristic in compaction.ts:estimateTokens so the budget
 * and the eviction pass agree with compaction on what "too big" means.
 */
export const CHARS_PER_TOKEN = 4;

/** How many tool results may be cleared in a single eviction pass. */
export const DEFAULT_MAX_CLEARS_PER_PASS = 3;

/**
 * User turns before the current one that are also protected from eviction.
 *
 * Turns, not results: one turn can produce twenty tool results, so a
 * result-counted tail would protect only a fraction of the newest work. The
 * tail always covers the current turn; this constant extends it backwards, so
 * the default of one protects the current turn ALONE and two would also protect
 * the previous one (see `protectedStartIndex`).
 */
export const DEFAULT_PROTECTED_TURNS = 1;

/**
 * Smallest saving that justifies breaking the prompt cache.
 *
 * A cache break rewrites the whole suffix at the cache-write rate instead of
 * reading it at the cache-read rate — roughly 1.25x write against 0.1x read, so
 * clearing at least an order of magnitude more than the break costs is the
 * break-even shape. Kept as an explicit constant rather than derived, because
 * the ratio is provider-specific and the failure mode of getting it wrong is a
 * silently cache-thrashing session.
 */
export const DEFAULT_MIN_EVICTION_TOKENS = 20_000;

/**
 * Default eviction allowlist: ask-shaped tools whose value is the decision they
 * informed rather than the payload. Edit/Write are included because a
 * successful edit's result is a status line.
 *
 * Spelled exactly as the tools register themselves, because the match is case
 * sensitive: this fork registers `grep`, `find` and `ls` in LOWER case
 * (tools/index.ts `allToolNames`). A single mismatched name silently disables
 * eviction for that tool — for `grep` that means leaving the largest outputs in
 * context.
 */
export const DEFAULT_COMPACTABLE_TOOLS: ReadonlySet<string> = new Set([
	"Read",
	"Bash",
	"Edit",
	"Write",
	"grep",
	"find",
	"ls",
]);

// ============================================================================
// Replacement text
// ============================================================================

/** Replacement for a collected tool result whose content was dropped entirely. */
export const CLEARED_OUTPUT_MARKER = "[Old tool result content cleared]";

/**
 * Replacement for a tool result that was spilled to disk.
 *
 * Delegates to the same helper the bash tool uses for its own oversized output
 * (`persistedOutputMessage`), so a spilled result and a self-truncated one
 * are literally the same text. Carrying a private copy of this wrapper is how
 * the two producers drift apart while both claim to be indistinguishable.
 *
 * The helper takes BYTES; our texts are character counts, so the count is
 * converted rather than passed through as a misleading number.
 */
export function persistedOutputReplacement(args: {
	filepath: string;
	text: string;
	preview: string;
	hasMore: boolean;
}): string {
	return persistedOutputMessage({
		savedTo: args.filepath,
		totalBytes: Buffer.byteLength(args.text, "utf-8"),
		preview: args.preview,
		hasMore: args.hasMore,
	});
}

/**
 * Replacement for a tool result that could NOT be spilled to disk.
 *
 * The result must still shrink — shrinking is the point of the pass — so the
 * head is kept and the rest dropped. Never emit a bare "[cleared]" marker: that
 * tells the model information existed and is now unreachable.
 */
export function truncatedOutputReplacement(args: { originalChars: number; kept: string; dropped: boolean }): string {
	return [
		"<truncated-output>",
		`Output was too large (${formatChars(args.originalChars)} chars) and could not be saved.`,
		args.dropped ? "Only the head of the output is shown; the rest was dropped." : "The head of the output is shown.",
		"If the tool can page or filter its results, call it again for the part you need.",
		"</truncated-output>",
		args.kept,
	].join("\n");
}

/**
 * Char count with fixed grouping, never `toLocaleString()`.
 *
 * The number is part of the text the model reads, so it must not change shape
 * with the host locale: a replay comparison or a snapshot test would drift on a
 * machine with different regional settings, for no benefit to the model.
 */
function formatChars(chars: number): string {
	return chars.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** True when a result's text opens with the spilled-to-disk marker. */
export function isPersistedOutputContent(content: unknown): boolean {
	return isTrustedMarkerText(contentText(content), "<persisted-output>");
}

/** True when a result's text opens with the could-not-save marker. */
export function isTruncatedOutputContent(content: unknown): boolean {
	return isTrustedMarkerText(contentText(content), "<truncated-output>");
}

/**
 * True when a result's text is the collected-away marker.
 *
 * Such a result is skipped by both layers, exactly like the other two markers:
 * without this check the marker would itself become a candidate and every pass
 * would append another edit for the same entry.
 */
export function isClearedOutputContent(content: unknown): boolean {
	return contentText(content).trim() === CLEARED_OUTPUT_MARKER;
}

/**
 * True when a result has already been collected in ANY of its forms and must be
 * left alone.
 *
 * Every producer of a replacement belongs in this list: a form that is missing
 * here becomes a candidate again, and the next pass appends another edit for the
 * same entry — the one mistake that rewrites an already-cached prefix.
 *
 * Takes the text, not the content: the caller has usually extracted it already
 * (and a result can be hundreds of KB, so extracting it per predicate is a
 * string copy per form).
 */
export function isCollectedOutputText(text: string): boolean {
	return (
		isTrustedMarkerText(text, "<persisted-output>") ||
		isTrustedMarkerText(text, "<truncated-output>") ||
		text.trim() === CLEARED_OUTPUT_MARKER
	);
}

/** Content form of `isCollectedOutputText`. */
export function isCollectedOutputContent(content: unknown): boolean {
	return isCollectedOutputText(contentText(content));
}

/**
 * Spill a tool result's text to disk and return the replacement the model sees.
 *
 * The wording is the same the bash tool uses for oversized output — see
 * `persistedOutputReplacement` — so a spilled result and a self-truncated one
 * are indistinguishable to the model. The preview is included rather than merely
 * referenced so the model can usually keep working without a read.
 *
 * `target` decides where the file goes and who removes it: the session directory
 * for a persisted session (pruned by age, so a fork or a resumed session in a new
 * process can still read it), the process temp directory with a quit-time sweep
 * otherwise (see core/session-spill.ts). Without a target the file is left in
 * place, since nothing can claim it.
 *
 * On write failure the text is truncated in place instead of being left at full
 * size: shrinking the result is the entire point of the pass, and what gets
 * dropped is still in the session transcript.
 */
export async function spillToolResult(args: {
	text: string;
	target?: SpillTarget;
}): Promise<{ replacement: string; filepath?: string; discard: () => void }> {
	const { preview, hasMore } = generatePreview(args.text);
	const degraded = (): { replacement: string; discard: () => void } => ({
		replacement: truncatedOutputReplacement({
			originalChars: args.text.length,
			kept: preview,
			dropped: hasMore,
		}),
		discard: () => {},
	});
	// Chosen before the write so the failure path can clean up after a partial
	// write: a half-written file is not tracked (tracking only happens on
	// success), so nothing else would ever remove it.
	const filepath = args.target
		? spillFilePath(args.target, "pi-tool-result", "txt")
		: join(tmpdir(), `pi-tool-result-${randomBytes(8).toString("hex")}.txt`);
	// No usable path (the spill directory could not be prepared): the result still
	// has to shrink, so it degrades exactly like a failed write.
	if (filepath === undefined) return degraded();
	try {
		await writeFile(filepath, args.text, "utf-8");
		const unregister = args.target ? trackSpillFile(args.target, filepath) : () => {};
		return {
			replacement: persistedOutputReplacement({
				filepath,
				text: args.text,
				preview,
				hasMore,
			}),
			filepath,
			// The caller drops the file when the replacement never reaches the
			// session (an edit that could not be appended): leaving it behind would
			// leak one file per failed attempt, and the next pass writes another.
			discard: () => {
				unregister();
				void rm(filepath, { force: true }).catch(() => {});
			},
		};
	} catch {
		await rm(filepath, { force: true }).catch(() => {});
		return degraded();
	}
}

type ContentBlock = { type: string; text?: string };

/** Concatenated text of a tool result's content blocks, or the string itself. */
export function toolResultText(content: string | ContentBlock[] | undefined): string {
	if (content === undefined) return "";
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const texts: string[] = [];
	for (const block of content) {
		const text = block.text;
		if (block.type === "text" && typeof text === "string") texts.push(text);
	}
	// Newline-joined to match what the provider sends: both adapters turn a
	// multi-block tool result into `join("\n")` (anthropic-messages
	// convertContentBlocks, openai-completions textResult). Concatenating without
	// a separator would spill a file whose content differs from the model's copy
	// and would under-count chars.
	return texts.join("\n");
}

/** Character size of a tool result's content, counting text blocks only. */
export function toolResultContentChars(content: string | ContentBlock[] | undefined): number {
	return toolResultText(content).length;
}

/**
 * True when some wire message's tool results exceed the per-message budget.
 *
 * A necessary condition for layer 1, and answerable from the message list alone:
 * a group's total can only exceed the budget if the message it travels in does.
 * Callers use it to skip projecting the session when no layer can act, so it
 * must never claim "no" while a group is over — a false "yes" only costs the
 * projection that would have been built anyway.
 */
export function hasOverBudgetToolResultRun(
	messages: readonly AgentMessage[],
	budgetChars: number = TOOL_RESULT_PER_MESSAGE_CHARS,
): boolean {
	let runChars = 0;
	for (const message of messages) {
		if (message.role !== "toolResult") {
			if (runChars > budgetChars) return true;
			runChars = 0;
			continue;
		}
		runChars += toolResultContentChars((message as { content?: string | ContentBlock[] }).content);
	}
	return runChars > budgetChars;
}

/** True when content carries an image or document block, which must ship as-is. */
export function hasMediaBlock(content: string | ContentBlock[] | undefined): boolean {
	if (!Array.isArray(content)) return false;
	return content.some((block) => block.type === "image" || block.type === "document");
}

/** Estimated token count from a character count. */
export function charsToTokens(chars: number): number {
	return Math.ceil(chars / CHARS_PER_TOKEN);
}

/** Project AgentMessages to wire messages, so grouping matches the provider's view. */
export function toWireMessages(messages: AgentMessage[]): Message[] {
	return mergeAdjacentUserMessages(convertToLlm(messages));
}

// ============================================================================
// Candidates
// ============================================================================

/** One projected message paired with the session entry that produced it. */
export interface ProjectedEntryMessage {
	/** Source entry id, passed to appendContextEdit. */
	entryId: string;
	message: AgentMessage;
}

export interface ToolResultCandidate {
	/** Source entry id of the tool result. */
	entryId: string;
	/** Index into the projected message array. */
	index: number;
	toolCallId: string;
	/** Tool that produced it, for the eviction allowlist. */
	toolName: string;
	/** Text extracted from the result, so callers do not re-extract it. */
	text: string;
	chars: number;
}

/**
 * Tool results that MAY be collected: text-only, non-empty, not already
 * collected. Every other kind of model-visible message is out of scope — user
 * text, assistant output and mid-history system reminders are never touched.
 *
 * Also returns the text size of EVERY tool result (collectable or not), because
 * the budget below is measured against the whole wire message. Measured here
 * instead of by the caller: extracting a 250KB result is a full string copy, and
 * doing it twice per pass was the only reason this function had a twin.
 */
function collectCandidates(projected: ProjectedEntryMessage[]): {
	candidates: ToolResultCandidate[];
	charsByIndex: Map<number, number>;
} {
	const candidates: ToolResultCandidate[] = [];
	const charsByIndex = new Map<number, number>();
	for (let index = 0; index < projected.length; index++) {
		const { entryId, message } = projected[index];
		if (message.role !== "toolResult") continue;
		const content = message.content as string | ContentBlock[] | undefined;
		const text = toolResultText(content);
		charsByIndex.set(index, text.length);
		// Media must ship as-is, so such a result is never a candidate — but its text
		// still counts toward the message's size above.
		if (hasMediaBlock(content)) continue;
		// Already collected: a spilled preview cannot bring a group back under
		// budget, a truncation notice holds the last copy of its output, and a
		// cleared marker has nothing left to collect.
		if (isCollectedOutputText(text)) continue;
		if (text.length === 0) continue;
		candidates.push({
			entryId,
			index,
			toolCallId: message.toolCallId,
			toolName: message.toolName,
			text,
			chars: text.length,
		});
	}
	return { candidates, charsByIndex };
}

/**
 * Group candidates by the wire user message they will travel in.
 *
 * A group is a maximal run of `toolResult` messages, decided by ROLE alone —
 * not by whether each one happens to be a candidate. A wire message is exactly
 * that run (anthropic-messages convertMessages walks
 * `while (transformedMessages[j].role === "toolResult")`), so a run containing a
 * media result, an already-collected result or an empty one is still ONE message
 * against the budget. Grouping by candidacy instead would split such a run and
 * let an over-budget message through untouched.
 *
 * `chars` is the size of that whole wire message, not just its collectable part:
 * a collected result still ships its preview, so leaving the markers out of the
 * total would let the budget pass a message that is over it.
 *
 * Anything else ends the run. A `user` message is a separate wire message; a
 * mid-history `system` reminder is converted to a user message before the
 * toolResult run is assembled, so it is a boundary too.
 */
function groupByWireMessage(
	projected: ProjectedEntryMessage[],
	candidates: ToolResultCandidate[],
	charsByIndex: Map<number, number>,
): Array<{ chars: number; candidates: ToolResultCandidate[] }> {
	const byIndex = new Map(candidates.map((candidate) => [candidate.index, candidate]));
	const groups: Array<{ chars: number; candidates: ToolResultCandidate[] }> = [];
	let current: { chars: number; candidates: ToolResultCandidate[] } | undefined;
	const flush = (): void => {
		if (current && current.candidates.length > 0) groups.push(current);
		current = undefined;
	};
	for (let index = 0; index < projected.length; index++) {
		const message = projected[index].message;
		if (message.role !== "toolResult") {
			flush();
			continue;
		}
		current ??= { chars: 0, candidates: [] };
		// Sizes were measured once, by the caller, for every tool result.
		current.chars += charsByIndex.get(index) ?? 0;
		const candidate = byIndex.get(index);
		// A non-candidate toolResult keeps the run open without being collectable.
		if (candidate) current.candidates.push(candidate);
	}
	flush();
	return groups;
}

// ============================================================================
// Eviction scope
// ============================================================================

/**
 * Index of the first message inside the protected tail; everything at or after
 * it is never cleared by the eviction pass.
 *
 * The tail always begins at the LAST real user message, so the whole turn the
 * model is currently working in — including anything the eviction pass itself
 * just spilled during it — is safe from eviction. `protectedTurns` counts that
 * turn: 1 (the default) protects the current turn alone, 2 also protects the
 * previous turn, and 0 disables protection entirely (current turn included).
 *
 * User messages here are the ones a person or harness submitted. Tool results
 * carry their own role and mid-history reminders carry `system`, so neither is
 * mistaken for a turn boundary.
 *
 * Returns 0 when there is no such message, which protects the whole history.
 */
export function protectedStartIndex(projected: ProjectedEntryMessage[], protectedTurns: number): number {
	// The current turn's opening user message is the tail's baseline, so a value
	// of 1 protects exactly that turn and a value of N protects N-1 more before
	// it. Zero means no protection at all, not "protect everything".
	const tolerated = protectedTurns - 1;
	if (tolerated < 0) return projected.length;
	let seen = 0;
	for (let index = projected.length - 1; index >= 0; index--) {
		const message = projected[index].message;
		if (message.role !== "user") continue;
		if (seen >= tolerated) return index;
		seen++;
	}
	return 0;
}

// ============================================================================
// Decision
// ============================================================================

export interface ToolResultGcOptions {
	/** Aggregate character limit per wire user message. */
	budgetChars?: number;
	/** True when the projected context crosses the compaction threshold. */
	overThreshold?: boolean;
	/** Tool names eligible for the eviction pass. */
	compactableTools?: ReadonlySet<string>;
	/** Trailing assistant turns protected from eviction. */
	protectedTurns?: number;
	/** Maximum results cleared by the eviction pass in one call. */
	maxClears?: number;
	/** Character size below which a result is not worth a cache break. */
	minClearChars?: number;
	/** Token saving below which the eviction pass is skipped. */
	minTokensSaved?: number;
}

export interface ToolResultGcDecision {
	/**
	 * Layer 1: oversized results to spill to disk and replace. The caller must
	 * persist `candidate.text`, then replace the entry's content with a
	 * persistedOutputReplacement (or a truncatedOutputReplacement on failure).
	 */
	spill: ToolResultCandidate[];
	/**
	 * Layer 2: stale results to drop from model context entirely. The caller
	 * appends an omission edit (`appendContextEdit(entryId, null)`).
	 */
	clear: ToolResultCandidate[];
	/** Reason the eviction pass produced nothing, when it ran and did not. */
	skipped?: "under-threshold" | "no-candidates" | "below-min-savings";
}

/**
 * Decide what to collect from the projected context.
 *
 * Layer 1 runs first. It only fires for a wire message that is over budget on
 * its own, which is independent of how large the conversation has grown — a
 * turn that produced 300KB of parallel tool output is collected even in a short
 * session. Layer 2 then runs, but only when the caller reports the projected
 * context crossing the compaction threshold: there is no reason to break the
 * prompt cache to shrink a context that is not under pressure.
 *
 * The two layers can touch the same entry in different passes: layer 1 spills a
 * result, and the preview it leaves is excluded from further collection by its
 * marker, so eviction never sees it. Only a compaction run removes the spilled
 * previews.
 */
export function decideToolResultGc(
	projected: ProjectedEntryMessage[],
	options: ToolResultGcOptions = {},
): ToolResultGcDecision {
	const budgetChars = options.budgetChars ?? TOOL_RESULT_PER_MESSAGE_CHARS;
	const compactableTools = options.compactableTools ?? DEFAULT_COMPACTABLE_TOOLS;
	const protectedTurns = options.protectedTurns ?? DEFAULT_PROTECTED_TURNS;
	const maxClears = options.maxClears ?? DEFAULT_MAX_CLEARS_PER_PASS;
	const minClearChars = options.minClearChars ?? 0;
	const minTokensSaved = options.minTokensSaved ?? DEFAULT_MIN_EVICTION_TOKENS;

	const { candidates, charsByIndex } = collectCandidates(projected);
	if (candidates.length === 0) {
		return { spill: [], clear: [], skipped: "no-candidates" };
	}

	// Layer 1: largest fresh results first, until this wire message is back
	// under budget. Largest-first maximizes spilled content per replacement.
	const spill: ToolResultCandidate[] = [];
	for (const group of groupByWireMessage(projected, candidates, charsByIndex)) {
		let total = group.chars;
		if (total <= budgetChars) continue;
		for (const candidate of [...group.candidates].sort((a, b) => b.chars - a.chars)) {
			if (total <= budgetChars) break;
			// Spilling replaces the text with a preview plus path, so the saving is
			// the difference — charging the whole text would stop the loop while the
			// wire message is still over budget, and that message can never be
			// revisited (its spilled results now carry markers).
			const saved = candidate.chars - SPILL_REPLACEMENT_CHARS;
			// Sorted largest-first, so once one result cannot pay for its own
			// replacement the rest cannot either, and spilling would grow the message.
			if (saved <= 0) break;
			spill.push(candidate);
			total -= saved;
		}
	}

	// Layer 2: stale, allowlisted, large enough to pay for the cache break.
	if (!options.overThreshold) {
		return { spill, clear: [], skipped: "under-threshold" };
	}
	const spillIds = new Set(spill.map((candidate) => candidate.entryId));
	const protectedFrom = protectedStartIndex(projected, protectedTurns);
	const stale = candidates
		.filter(
			(candidate) =>
				!spillIds.has(candidate.entryId) &&
				candidate.index < protectedFrom &&
				compactableTools.has(candidate.toolName) &&
				candidate.chars >= minClearChars,
		)
		.sort((a, b) => b.chars - a.chars);

	if (stale.length === 0) return { spill, clear: [] };
	// The gate is measured against what this pass will ACTUALLY clear, not against
	// every stale candidate: the cost being weighed is one prompt-cache break, and
	// a large pile of small results that only three of them get dropped would pay
	// that break for very little.
	const selected = stale.slice(0, maxClears);
	if (charsToTokens(selected.reduce((sum, candidate) => sum + candidate.chars, 0)) < minTokensSaved) {
		return { spill, clear: [], skipped: "below-min-savings" };
	}
	return { spill, clear: selected };
}

// ============================================================================
// Policy bridge
// ============================================================================

/**
 * Consultation point for an extension that wants to narrow the built-in
 * eviction choice. The mechanism — when collection runs, how an edit is
 * persisted, which entries the projection then carries — stays in core.
 *
 * The extension sees only the victims the built-in policy already chose (at most
 * `maxClears` of them), so it can veto or drop entries but cannot add one, and
 * it is not consulted at all when the built-in policy decided not to run (no
 * candidates, under threshold, or below the savings gate). That is deliberate:
 * it is a policy brake, not a replacement planner. A bridge that needs the full
 * stale set would have to take over selection and re-derive the threshold, the
 * protected tail and the gate.
 */
export interface ToolResultGcBridge {
	/**
	 * Narrow the built-in victim list. Returning undefined accepts it unchanged.
	 */
	selectStaleResults?(args: {
		candidates: ToolResultCandidate[];
		projectedTokens: number;
		contextWindow: number;
	}): { clear: ToolResultCandidate[] } | undefined;
}

// 脚手架经 bridge-registry.ts 共享工厂承载(三份 verbatim 拷贝已漂移, 统一形态)。
const toolResultGcRegistry = createProcessBridgeRegistry<ToolResultGcBridge>("lingcode.tool_result_gc_bridge");

export function registerToolResultGcBridge(bridge: ToolResultGcBridge): void {
	toolResultGcRegistry.register(bridge);
}

export function unregisterToolResultGcBridge(bridge: ToolResultGcBridge): void {
	toolResultGcRegistry.unregister(bridge);
}

export function getToolResultGcBridge(): ToolResultGcBridge | undefined {
	return toolResultGcRegistry.get();
}

/** Test-only: clear the registered bridge. */
export function _resetToolResultGcBridgeForTest(): void {
	toolResultGcRegistry._resetForTest();
}

// ============================================================================
// Internal helpers
// ============================================================================

/**
 * Largest text one of our own markers can occupy.
 *
 * Every marker this module writes embeds at most one preview (`PREVIEW_CHARS`)
 * plus a fixed wrapper, so a genuine marked result stays a couple of KB below
 * this — a factor of four over the preview leaves room for that wrapper and for
 * a producer that keeps some text alongside the notice.
 *
 * The bound matters because the check is "starts with the tag": a tool result
 * that merely OPENS with the tag — an MCP tool echoing a file it was handed, a
 * subagent replaying its parent's context — can be arbitrarily large, and
 * trusting it would exempt it from both layers for the rest of the session, with
 * no way back in.
 */
const MARKER_TRUSTED_MAX_CHARS = PREVIEW_CHARS * 4;

/** Marker predicate with the size guard applied (`MARKER_TRUSTED_MAX_CHARS`). */
function isTrustedMarkerText(text: string, tag: string): boolean {
	if (text.length > MARKER_TRUSTED_MAX_CHARS) return false;
	return text.trimStart().startsWith(tag);
}

/** Extract a tool result's text for the predicates above. */
function contentText(content: unknown): string {
	return toolResultText(content as string | ContentBlock[] | undefined);
}
