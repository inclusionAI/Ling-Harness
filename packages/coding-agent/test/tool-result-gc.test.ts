import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { persistedOutputMessage } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
	charsToTokens,
	DEFAULT_COMPACTABLE_TOOLS,
	decideToolResultGc,
	getToolResultGcBridge,
	isPersistedOutputContent,
	isTruncatedOutputContent,
	type ProjectedEntryMessage,
	persistedOutputReplacement,
	protectedStartIndex,
	registerToolResultGcBridge,
	TOOL_RESULT_PER_MESSAGE_CHARS,
	type ToolResultGcBridge,
	toolResultContentChars,
	toolResultText,
	toWireMessages,
	truncatedOutputReplacement,
	unregisterToolResultGcBridge,
} from "../src/core/compaction/tool-result-gc.ts";
import { allToolNames } from "../src/core/tools/index.ts";

it("keeps implementation details off the compaction barrel", async () => {
	// The barrel is what the rest of the package imports from, so `export *` used to
	// publish constants and content helpers as if they were the supported surface.
	// Internals stay reachable through the module path (that is how these tests use
	// them); the barrel is for what callers actually need.
	const barrel = await import("../src/core/compaction/index.ts");

	for (const internal of [
		"toolResultText",
		"toolResultContentChars",
		"persistedOutputReplacement",
		"truncatedOutputReplacement",
		"protectedStartIndex",
		"toWireMessages",
		"CHARS_PER_TOKEN",
		"DEFAULT_PROTECTED_TURNS",
	]) {
		expect(internal in barrel).toBe(false);
	}
	for (const consumed of ["decideToolResultGc", "spillToolResult", "CLEARED_OUTPUT_MARKER"]) {
		expect(consumed in barrel).toBe(true);
	}
});

// ============================================================================
// Fixtures
// ============================================================================

const text = (body: string) => [{ type: "text" as const, text: body }];

function toolResult(toolCallId: string, chars: number, toolName = "Bash", body?: string): Message {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: text(body ?? "x".repeat(chars)),
		isError: false,
		timestamp: 0,
	};
}

function mediaResult(toolCallId: string): Message {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "Read",
		content: [
			{ type: "text", text: "small" },
			{ type: "image", data: "AAAA", mimeType: "image/png" },
		],
		isError: false,
		timestamp: 0,
	} as unknown as Message;
}

function userMessage(body: string): Message {
	return { role: "user", content: body, timestamp: 0 };
}

function assistantMessage(id = "a1"): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 0,
		messageId: id,
	} as unknown as Message;
}

/** Projected entries: one entry id per projected message, in order. */
function projected(entries: Array<[string, Message]>): ProjectedEntryMessage[] {
	return entries.map(([entryId, message]) => ({ entryId, message: message as AgentMessage }));
}

/** Ids of the spill victims, in decision order. */
const spillIds = (entries: ProjectedEntryMessage[]): string[] =>
	decideToolResultGc(entries).spill.map((candidate) => candidate.entryId);

/** Ids of the eviction victims, in decision order. */
const clearIds = (
	entries: ProjectedEntryMessage[],
	options: { overThreshold?: boolean; protectedTurns?: number } = {},
): string[] => decideToolResultGc(entries, { overThreshold: true, ...options }).clear.map((c) => c.entryId);

// ============================================================================
// Layer 1 — per-message aggregate budget
// ============================================================================

describe("layer 1: per-message aggregate budget", () => {
	it("leaves a group under budget untouched", () => {
		const entries = projected([
			["e1", userMessage("go")],
			["e2", toolResult("t1", 30_000)],
			["e3", toolResult("t2", 20_000)],
		]);

		expect(decideToolResultGc(entries).spill).toHaveLength(0);
	});

	it("extracts each result's text once per pass", () => {
		// Extracting a large result is a full string copy, and the pass needs the text
		// twice over: once to know what a candidate holds, once to size the wire
		// message it travels in. Counting block reads catches the regression that
		// matters — the same 250KB result being copied on both paths.
		const reads = { count: 0 };
		const big = Array.from({ length: 1 }, () => ({
			type: "text" as const,
			get text(): string {
				reads.count++;
				return "x".repeat(250_000);
			},
		}));
		const entries: ProjectedEntryMessage[] = [
			{ entryId: "e1", message: userMessage("go") as AgentMessage },
			{
				entryId: "e2",
				message: {
					role: "toolResult",
					toolCallId: "t1",
					toolName: "Bash",
					content: big,
					isError: false,
					timestamp: 0,
				} as unknown as AgentMessage,
			},
		];

		const decision = decideToolResultGc(entries);

		expect(decision.spill.map((candidate) => candidate.entryId)).toEqual(["e2"]);
		expect(reads.count).toBe(1);
	});

	it("brings the wire message under budget, counting what each spill leaves behind", () => {
		// 250,000 + 197,950 is 447,950, so spilling only the largest leaves the
		// message at ~200,150 — still over. What does not disappear is the
		// replacement each spilled result keeps (a preview plus path), and a group's
		// spilled results carry markers afterwards, so an over-budget message could
		// never be revisited and would stay over for the life of the session.
		const entries = projected([
			["e1", userMessage("go")],
			["e2", toolResult("t1", 250_000)],
			["e3", toolResult("t2", 197_950)],
		]);

		expect(spillIds(entries)).toEqual(["e2", "e3"]);
	});

	it("does not spill a result that cannot pay for its own replacement", () => {
		// 96 results of 2,100 characters are 201,600: over budget by 1,600, and
		// unfixable by spilling — a 2,100-character result is shorter than the
		// preview plus wrapper that would replace it, so every spill makes the
		// message LARGER. The pass has to stop instead of churning through all 96.
		const entries = projected([
			["e1", userMessage("go")],
			...Array.from(
				{ length: 96 },
				(_, index) => [`e${index + 2}`, toolResult(`t${index}`, 2_100)] as [string, Message],
			),
		]);

		expect(spillIds(entries)).toEqual([]);
	});

	it("evaluates each wire message independently", () => {
		// Three turns, each under budget on its own. Nothing spills even though the
		// conversation total is 3x the per-message limit.
		const entries = projected([
			["e1", assistantMessage("a1")],
			["e2", toolResult("t1", 80_000)],
			["e3", assistantMessage("a2")],
			["e4", toolResult("t2", 80_000)],
			["e5", assistantMessage("a3")],
			["e6", toolResult("t3", 80_000)],
		]);

		expect(decideToolResultGc(entries).spill).toHaveLength(0);
	});

	it("spills the largest result of a burst until the group is back under budget", () => {
		const entries = projected([
			["e1", assistantMessage()],
			["e2", toolResult("small", 40_000)],
			["e3", toolResult("huge", 230_000)],
			["e4", toolResult("medium", 60_000)],
		]);

		expect(spillIds(entries)).toEqual(["e3"]);
	});

	it("spills several results when one is not enough", () => {
		const entries = projected([
			["e1", assistantMessage()],
			["e2", toolResult("a", 120_000)],
			["e3", toolResult("b", 120_000)],
			["e4", toolResult("c", 120_000)],
		]);

		expect(spillIds(entries)).toEqual(["e2", "e3"]);
	});

	it("carries the tool result text and identity to the caller", () => {
		const entries = projected([
			["e1", assistantMessage()],
			["e2", toolResult("t1", 0, "Bash", "y".repeat(250_000))],
		]);
		const [candidate] = decideToolResultGc(entries).spill;

		expect(candidate).toMatchObject({
			entryId: "e2",
			index: 1,
			toolCallId: "t1",
			toolName: "Bash",
			chars: 250_000,
		});
		expect(candidate.text).toBe("y".repeat(250_000));
	});

	// Grouping is by wire message, and a wire message is a maximal run of
	// `toolResult` roles — regardless of whether each one is collectable. A media
	// or already-collected result therefore does NOT split the run.
	const groupCases: Array<[string, ProjectedEntryMessage[], string[]]> = [
		[
			"interleaved media result",
			projected([
				["e1", assistantMessage("a1")],
				["e2", toolResult("t1", 150_000)],
				["e3", mediaResult("img")],
				["e4", toolResult("t2", 150_000)],
			]),
			["e2"],
		],
		[
			"interleaved already-spilled result",
			projected([
				["e1", assistantMessage("a1")],
				["e2", toolResult("t1", 150_000)],
				[
					"e3",
					toolResult(
						"sp",
						0,
						"Bash",
						persistedOutputReplacement({
							filepath: "/tmp/x",
							text: "x",
							preview: "p",
							hasMore: false,
						}),
					),
				],
				["e4", toolResult("t2", 150_000)],
			]),
			["e2"],
		],
		[
			"interleaved truncation notice",
			projected([
				["e1", assistantMessage("a1")],
				["e2", toolResult("t1", 150_000)],
				["e3", toolResult("tr", 0, "Bash", "<truncated-output>\nh\n</truncated-output>")],
				["e4", toolResult("t2", 150_000)],
			]),
			["e2"],
		],
		[
			// The empty result is not collectable, but it must not split the run: the
			// three live results add up to 200,001 chars, one over the budget, so
			// exactly one of them is spilled. Splitting on the empty result would put
			// e5 alone in a 120K group and spill nothing.
			"interleaved empty result",
			projected([
				["e1", assistantMessage("a1")],
				["e2", toolResult("t1", 60_000)],
				["e3", toolResult("empty", 0, "Bash", "")],
				["e4", toolResult("t2", 20_001)],
				["e5", toolResult("t3", 120_000)],
			]),
			["e5"],
		],
		[
			"user message is a real boundary",
			projected([
				["e1", assistantMessage("a1")],
				["e2", toolResult("t1", 150_000)],
				["e3", userMessage("interrupt")],
				["e4", toolResult("t2", 150_000)],
			]),
			[],
		],
		[
			"system reminder is a boundary too",
			projected([
				["e1", assistantMessage("a1")],
				["e2", toolResult("t1", 150_000)],
				["e3", { role: "system", content: "reminder", timestamp: 0 } as unknown as Message],
				["e4", toolResult("t2", 150_000)],
			]),
			[],
		],
	];

	for (const [name, entries, expected] of groupCases) {
		it(`groups by toolResult run: ${name}`, () => {
			expect(spillIds(entries)).toEqual(expected);
		});
	}

	it("skips results that were already spilled or truncated", () => {
		const entries = projected([
			["e1", assistantMessage()],
			[
				"e2",
				toolResult(
					"t1",
					250_000,
					"Bash",
					persistedOutputReplacement({
						filepath: "/tmp/t1.log",
						text: "x".repeat(250_000),
						preview: "p".repeat(2_000),
						hasMore: true,
					}),
				),
			],
			[
				"e3",
				toolResult(
					"t2",
					250_000,
					"Bash",
					truncatedOutputReplacement({
						originalChars: 250_000,
						kept: "head",
						dropped: true,
					}),
				),
			],
		]);

		expect(decideToolResultGc(entries).spill).toHaveLength(0);
	});

	it("skips results carrying image or document blocks", () => {
		const withImage: Message = {
			role: "toolResult",
			toolCallId: "t1",
			toolName: "Read",
			content: [
				{ type: "text", text: "x".repeat(300_000) },
				{ type: "image", data: "base64", mimeType: "image/png" },
			],
			isError: false,
			timestamp: 0,
		} as unknown as Message;
		const entries = projected([
			["e1", assistantMessage()],
			["e2", withImage],
		]);

		expect(decideToolResultGc(entries).spill).toHaveLength(0);
	});

	it("does not spill in a conversation that is not under pressure", () => {
		// Layer 1 is pressure-independent inside a burst, but an under-budget turn
		// must never trigger it just because the conversation is long.
		const entries = projected([
			["e1", assistantMessage("a1")],
			["e2", toolResult("t1", 60_000)],
		]);

		expect(decideToolResultGc(entries, { overThreshold: false }).spill).toHaveLength(0);
	});

	it("uses the default per-message limit", () => {
		expect(TOOL_RESULT_PER_MESSAGE_CHARS).toBe(200_000);
	});
});

// ============================================================================
// Layer 2 — stale result eviction
// ============================================================================

describe("layer 2: stale result eviction", () => {
	it("does nothing while the context is under the compaction threshold", () => {
		const entries = projected([
			["e1", assistantMessage("a1")],
			["e2", toolResult("t1", 300_000)],
			["e3", assistantMessage("a2")],
		]);
		const decision = decideToolResultGc(entries, { overThreshold: false });

		expect(decision.clear).toHaveLength(0);
		expect(decision.skipped).toBe("under-threshold");
	});

	it("protects the current turn", () => {
		// The in-progress turn is never a victim: whatever the model is looking at
		// stays, including results layer 1 spilled moments ago.
		const entries = projected([
			["e1", userMessage("first")],
			["e2", assistantMessage("a1")],
			["e3", toolResult("old", 100_000)],
			["e4", toolResult("alsoOld", 90_000)],
			["e5", userMessage("second")],
			["e6", assistantMessage("a2")],
			["e7", toolResult("current", 80_000)],
		]);

		// Only e3/e4 clear; the current turn's e7 does not, despite being large.
		expect(clearIds(entries, { protectedTurns: 1 })).toEqual(["e3", "e4"]);
		// With protection off, the current turn's own result is eligible too.
		expect(clearIds(entries, { protectedTurns: 0 })).toEqual(["e3", "e4", "e7"]);
	});

	it("extends the protected tail one user turn at a time", () => {
		const entries = projected([
			["e1", userMessage("t1")],
			["e2", assistantMessage("a1")],
			["e3", toolResult("r1", 100_000)],
			["e4", userMessage("t2")],
			["e5", assistantMessage("a2")],
			["e6", toolResult("r2", 100_000)],
			["e7", userMessage("t3")],
			["e8", assistantMessage("a3")],
			["e9", toolResult("r3", 100_000)],
		]);

		// Current turn protected alone: the two older turns are clearable.
		expect(clearIds(entries, { protectedTurns: 1 })).toEqual(["e3", "e6"]);
		// One earlier turn protected too: only the first turn is clearable.
		expect(clearIds(entries, { protectedTurns: 2 })).toEqual(["e3"]);
		// Two earlier turns: the whole history is protected, include its opening.
		expect(clearIds(entries, { protectedTurns: 3 })).toEqual([]);
	});

	it("keeps the current turn intact while the model is still working in it", () => {
		// A turn in flight has an assistant that has not settled yet and fresh
		// results; none of it may be evicted, while the previous turn still can be.
		const streaming = { ...(assistantMessage("a2") as unknown as Record<string, unknown>) };
		delete streaming.stopReason;
		const entries = projected([
			["e1", userMessage("first")],
			["e2", assistantMessage("a1")],
			["e3", toolResult("old", 100_000)],
			["e4", userMessage("second")],
			["e5", streaming as unknown as Message],
			["e6", toolResult("fresh", 100_000)],
			["e7", toolResult("fresher", 100_000)],
		]);

		// The streaming turn's two results stay; the earlier turn's single result
		// is the only victim.
		expect(clearIds(entries, { protectedTurns: 1 })).toEqual(["e3"]);
	});

	it("clears the largest results first", () => {
		const entries = projected([
			["e1", userMessage("turn")],
			["e2", assistantMessage("a1")],
			["e3", toolResult("small", 30_000)],
			["e4", toolResult("large", 90_000)],
			["e5", toolResult("medium", 60_000)],
			["e6", assistantMessage("a2")],
			["e7", toolResult("recent", 10_000)],
		]);

		expect(clearIds(entries, { protectedTurns: 0 })).toEqual(["e4", "e5", "e3"]);
	});

	it("caps clears per pass", () => {
		const entries = projected([
			["e1", userMessage("turn")],
			["e2", assistantMessage("a1")],
			["e3", toolResult("a", 60_000)],
			["e4", toolResult("b", 60_000)],
			["e5", toolResult("c", 60_000)],
			["e6", toolResult("d", 60_000)],
			["e7", assistantMessage("a2")],
		]);

		expect(clearIds(entries, { protectedTurns: 0 })).toHaveLength(3);
	});

	it("skips the pass when the total saving is below the cache-break gate", () => {
		const entries = projected([
			["e1", userMessage("turn")],
			["e2", assistantMessage("a1")],
			["e3", toolResult("tiny", 8_000)],
			["e4", assistantMessage("a2")],
		]);
		const decision = decideToolResultGc(entries, { overThreshold: true, protectedTurns: 0 });

		expect(decision.clear).toHaveLength(0);
		expect(decision.skipped).toBe("below-min-savings");
	});

	it("leaves a spilled preview out of the spill set", () => {
		// A preview is already collected, so layer 1 must not spend a replacement on
		// it: the group is 300K and the preview is far too small to bring it back
		// under budget. Both 150K results are spilled instead.
		const entries = projected([
			["e1", userMessage("first")],
			["e2", assistantMessage("a1")],
			[
				"e3",
				toolResult(
					"spilled",
					0,
					"Bash",
					`${persistedOutputReplacement({
						filepath: "/tmp/t1.log",
						text: "x".repeat(250_000),
						preview: "p".repeat(1_500),
						hasMore: true,
					})}`,
				),
			],
			["e4", toolResult("large1", 150_000)],
			["e5", toolResult("large2", 150_000)],
			["e6", userMessage("second")],
			["e7", assistantMessage("a2")],
			["e8", toolResult("current", 80_000)],
		]);

		// Layer 1 claims the largest result (e4) and never the preview: dropping e4
		// alone brings the 300K group back under the 200K budget, so e5 is not worth
		// a second replacement. The eviction layer then takes e5, the largest
		// remaining stale result — e4 was already claimed by layer 1 this pass.
		expect(spillIds(entries)).toEqual(["e4"]);
		expect(clearIds(entries, { protectedTurns: 1 })).toEqual(["e5"]);
	});

	it("keeps a small preview out of a pass that is not worth its cache break", () => {
		const entries = projected([
			["e1", userMessage("first")],
			["e2", assistantMessage("a1")],
			[
				"e3",
				toolResult(
					"spilled",
					0,
					"Bash",
					`${persistedOutputReplacement({
						filepath: "/tmp/t1.log",
						text: "x".repeat(250_000),
						preview: "p".repeat(1_500),
						hasMore: true,
					})}`,
				),
			],
			["e4", toolResult("medium", 90_000)],
			["e5", userMessage("second")],
			["e6", assistantMessage("a2")],
			["e7", toolResult("current", 80_000)],
		]);
		const decision = decideToolResultGc(entries, { overThreshold: true, protectedTurns: 1 });

		// ~91.5K chars is ~23K tokens: above the 20K gate, so the pass runs and takes
		// the largest stale result, leaving the small preview alone.
		expect(decision.clear.map((candidate) => candidate.entryId)).toEqual(["e4"]);
	});
});

it("never clears a truncation notice, whose text is the last surviving copy", () => {
	const entries = projected([
		["e1", userMessage("first")],
		["e2", assistantMessage("a1")],
		[
			"e3",
			toolResult(
				"t1",
				0,
				"Bash",
				truncatedOutputReplacement({
					originalChars: 250_000,
					kept: "head only",
					dropped: true,
				}),
			),
		],
		["e4", toolResult("t2", 150_000)],
		["e5", userMessage("second")],
		["e6", assistantMessage("a2")],
	]);

	// The notice is the only surviving copy of that output, so it stays even
	// though the pass runs. Its neighbour is what gets cleared — which is what
	// makes this meaningful: the notice was a stale candidate too, and only its
	// marker kept it out of the victim list.
	expect(clearIds(entries, { protectedTurns: 0 })).toEqual(["e4"]);
});

it("stops trusting the marker once the text is far larger than a real one", () => {
	// A tool result can legitimately OPEN with the tag — an MCP tool echoing a
	// file, a subagent replaying context — and that is not one of our markers.
	// Trusting it would exempt an arbitrarily large result from both layers for
	// the rest of the session.
	const entries = projected([
		["e1", userMessage("first")],
		["e2", assistantMessage("a1")],
		["e3", toolResult("t1", 0, "Bash", `<persisted-output>\n${"z".repeat(120_000)}`)],
		["e4", userMessage("second")],
		["e5", assistantMessage("a2")],
	]);

	expect(clearIds(entries, { protectedTurns: 0 })).toEqual(["e3"]);
});

it("skips tools outside the compactable set", () => {
	const entries = projected([
		["e1", userMessage("first")],
		["e2", assistantMessage("a1")],
		["e3", toolResult("ask", 100_000, "AskUserQuestion")],
		["e4", userMessage("second")],
		["e5", assistantMessage("a2")],
	]);

	expect(clearIds(entries, { protectedTurns: 0 })).toEqual([]);
});

it("evicts a grep result, whose registered name is lower case", () => {
	// The allowlist is matched case sensitively against the name the tool
	// registers. `grep` is the largest and most common oversized output there is,
	// so a capitalized spelling like `Grep` leaves the eviction layer
	// silently dead exactly where it matters most.
	const entries = projected([
		["e1", userMessage("first")],
		["e2", assistantMessage("a1")],
		["e3", toolResult("t1", 100_000, "grep")],
		["e4", userMessage("second")],
		["e5", assistantMessage("a2")],
	]);

	expect(clearIds(entries, { protectedTurns: 0 })).toEqual(["e3"]);
});

it("never proposes a user, assistant or system entry", () => {
	const entries = projected([
		["e1", userMessage("first")],
		["e2", assistantMessage("a1")],
		["e3", toolResult("t1", 150_000)],
		["e4", userMessage("x".repeat(300_000))],
		["e5", assistantMessage("a2")],
		["e6", toolResult("t2", 80_000)],
	]);

	// e3 is the only clearable tool result. The 300K user message dwarfs
	// everything and is still never a candidate — it starts the turn that
	// protects e5/e6 instead (and exceeds the spill budget on its own, which is
	// why e6 is kept small here).
	expect(clearIds(entries, { protectedTurns: 1 })).toEqual(["e3"]);
});

describe("protectedStartIndex", () => {
	it("returns the index of the protected turn's opening user message", () => {
		const entries = projected([
			["e1", userMessage("t1")],
			["e2", assistantMessage("a1")],
			["e3", toolResult("r1", 1)],
			["e4", userMessage("t2")],
			["e5", assistantMessage("a2")],
		]);

		expect(protectedStartIndex(entries, 0)).toBe(5);
		expect(protectedStartIndex(entries, 1)).toBe(3);
		expect(protectedStartIndex(entries, 2)).toBe(0);
	});

	it("treats tool results and system reminders as not being turn boundaries", () => {
		const entries = projected([
			["e1", userMessage("t1")],
			["e2", assistantMessage("a1")],
			["e3", toolResult("r1", 1)],
			["e4", { role: "system", content: "reminder", timestamp: 0 } as unknown as Message],
		]);

		// The system reminder must not be mistaken for a new user turn, so the
		// protected tail still starts at the only real user message.
		expect(protectedStartIndex(entries, 1)).toBe(0);
	});

	it("protects the whole history when there is no user turn", () => {
		const entries = projected([
			["e1", assistantMessage("a1")],
			["e2", toolResult("t1", 1)],
		]);

		expect(protectedStartIndex(entries, 1)).toBe(0);
	});
});

describe("layer interaction", () => {
	it("spills and clears in one pass, never the same result twice", () => {
		// A burst spills its two largest results (layer 1). Because the pass is also
		// over threshold, the eviction layer runs in the same decision and takes the
		// older turn's result, which is a different entry.
		const entries = projected([
			["e1", userMessage("first")],
			["e2", assistantMessage("a1")],
			["e3", toolResult("old", 100_000)],
			["e4", userMessage("second")],
			["e5", assistantMessage("a2")],
			["e6", toolResult("burst1", 250_000)],
			["e7", toolResult("burst2", 250_000)],
		]);
		const decision = decideToolResultGc(entries, { overThreshold: true, protectedTurns: 1 });

		expect(decision.spill.map((candidate) => candidate.entryId)).toEqual(["e6", "e7"]);
		expect(decision.clear.map((candidate) => candidate.entryId)).toEqual(["e3"]);
		expect(decision.spill.map((c) => c.entryId)).not.toContain("e3");
	});

	it("is stable across passes: already-collected results are not re-collected", () => {
		const once = projected([
			["e1", assistantMessage("a1")],
			["e2", toolResult("t1", 300_000)],
			["e3", assistantMessage("a2")],
		]);
		const first = decideToolResultGc(once, { overThreshold: true });
		expect(first.spill.map((c) => c.entryId)).toEqual(["e2"]);

		// Second pass sees the projected replacement, which is excluded by marker.
		const after = projected([
			["e1", assistantMessage("a1")],
			[
				"e2",
				toolResult(
					"t1",
					0,
					"Bash",
					`${persistedOutputReplacement({
						filepath: "/tmp/t1.log",
						text: "x".repeat(300_000),
						preview: "p".repeat(1_500),
						hasMore: true,
					})}`,
				),
			],
			["e3", assistantMessage("a2")],
		]);
		expect(decideToolResultGc(after, { overThreshold: true }).spill).toHaveLength(0);
	});
});

// ============================================================================
// Content classification
// ============================================================================

describe("content classification", () => {
	it("recognises the persisted preview marker in string and block form", () => {
		const notice = persistedOutputReplacement({
			filepath: "/tmp/x.log",
			text: "x".repeat(12_345),
			preview: "body",
			hasMore: false,
		});

		expect(isPersistedOutputContent(notice)).toBe(true);
		expect(isPersistedOutputContent([{ type: "text", text: notice }])).toBe(true);
		expect(isPersistedOutputContent("plain tool output")).toBe(false);
		expect(isPersistedOutputContent([])).toBe(false);
		expect(isPersistedOutputContent(undefined)).toBe(false);
	});

	it("recognises the truncation notice marker", () => {
		const notice = truncatedOutputReplacement({ originalChars: 12_345, kept: "head", dropped: true });

		expect(isTruncatedOutputContent(notice)).toBe(true);
		expect(isTruncatedOutputContent([{ type: "text", text: notice }])).toBe(true);
		expect(isTruncatedOutputContent("plain tool output")).toBe(false);
	});

	it("never writes a bare cleared marker into a replacement", () => {
		const spilled = persistedOutputReplacement({
			filepath: "/tmp/x.log",
			text: "x",
			preview: "p",
			hasMore: false,
		});
		const truncated = truncatedOutputReplacement({ originalChars: 1, kept: "k", dropped: true });

		expect(spilled).not.toContain("[Old tool result content cleared]");
		expect(truncated).not.toContain("[Old tool result content cleared]");
	});

	it("joins text blocks the way the provider does", () => {
		// Two text blocks travel as `join("\n")` on the wire; spilling must produce
		// the same text, not a glued-together copy.
		const content = [
			{ type: "text", text: "first line" },
			{ type: "text", text: "second line" },
		];
		expect(toolResultText(content)).toBe("first line\nsecond line");
		expect(toolResultContentChars(content)).toBe("first line".length + 1 + "second line".length);
	});

	it("uses the wrapper the bash tool writes, so spilled and self-truncated output match", () => {
		// Single source of truth, not a private copy: this is the same helper
		// that bash.ts renders its oversized output
		// with, so the two producers cannot drift apart while both claiming to be
		// indistinguishable to the model. Nothing here may follow the host locale —
		// the size is part of the text the model reads.
		const notice = persistedOutputReplacement({
			filepath: "/tmp/x.log",
			text: "x".repeat(250_000),
			preview: "p",
			hasMore: true,
		});
		expect(notice).toBe(
			persistedOutputMessage({
				savedTo: "/tmp/x.log",
				totalBytes: 250_000,
				preview: "p",
				hasMore: true,
			}),
		);
		// The tag the classifier keys on comes out of that same wrapper.
		expect(isPersistedOutputContent(notice)).toBe(true);
	});

	it("converts characters to tokens at the shared ratio", () => {
		expect(charsToTokens(4)).toBe(1);
		expect(charsToTokens(5)).toBe(2);
		expect(charsToTokens(80_000)).toBe(20_000);
	});

	it("lists the tools this fork actually registers, in their registered case", () => {
		// Case sensitive match, so the set must be spelled exactly as the tools
		// register themselves: `grep`/`find`/`ls` are lower case here.
		for (const name of allToolNames) {
			expect(DEFAULT_COMPACTABLE_TOOLS.has(name)).toBe(true);
		}
	});
});

// ============================================================================
// toWireMessages
// ============================================================================

describe("toWireMessages", () => {
	it("keeps a parallel tool batch as one wire message", () => {
		const messages = [
			assistantMessage(),
			toolResult("t1", 10),
			toolResult("t2", 10),
			assistantMessage("a2"),
			toolResult("t3", 10),
		] as unknown as AgentMessage[];
		const wire = toWireMessages(messages);
		const toolResultMessages = wire.filter((message) => message.role === "toolResult");

		// Conversion is what the provider sees: the batch is one run, the later
		// result another. Grouping in the budget must follow the same boundary.
		expect(toolResultMessages.map((message) => message.toolCallId)).toEqual(["t1", "t2", "t3"]);
	});
});

// ============================================================================
// Policy bridge
// ============================================================================

describe("tool result gc bridge", () => {
	it("registers, resolves and unregisters the policy seam", () => {
		const bridge: ToolResultGcBridge = {
			selectStaleResults: () => ({ clear: [] }),
		};

		expect(getToolResultGcBridge()).toBeUndefined();
		registerToolResultGcBridge(bridge);
		expect(getToolResultGcBridge()).toBe(bridge);

		unregisterToolResultGcBridge(bridge);
		expect(getToolResultGcBridge()).toBeUndefined();
	});

	it("does not unregister a bridge that replaced it", () => {
		const first: ToolResultGcBridge = {};
		const second: ToolResultGcBridge = {};
		registerToolResultGcBridge(first);
		registerToolResultGcBridge(second);

		unregisterToolResultGcBridge(first);
		expect(getToolResultGcBridge()).toBe(second);
		unregisterToolResultGcBridge(second);
	});
});
