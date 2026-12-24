import {
	type Api,
	type AssistantMessage,
	createModels,
	type FauxProviderHandle,
	fauxAssistantMessage,
	fauxProvider,
	type Message,
	type Model,
	type Models,
	type Usage,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	_resetCompactGuardBridgeForTest,
	registerCompactGuardBridge,
} from "../../src/harness/compaction/compact-guard-bridge.ts";
import {
	type CompactionPreparation,
	type CompactionSettings,
	calculateContextTokens,
	clampKeepRecentTokens,
	clampReserveTokensToWindow,
	compact,
	compactionTriggerForOutputRoom,
	DEFAULT_COMPACTION_SETTINGS,
	deriveReserveTokens,
	estimateContextTokens,
	estimateTokens,
	findCutPoint,
	findTurnStartIndex,
	generateSummary,
	generateSummaryWithUsage,
	getLastAssistantUsage,
	outputRoomBelowFloor,
	prepareCompaction,
	serializeConversation,
	shouldCompact,
	summarizationMaxOutputTokens,
	summarizationTokensUpperBound,
} from "../../src/harness/compaction/compaction.ts";
import { buildSessionContext } from "../../src/harness/session/context.ts";
import type {
	BranchSummaryEntry,
	CompactionEntry,
	Entry,
	MessageEntry,
	ModelChangeEntry,
	ThinkingLevelEntry,
} from "../../src/harness/session/types.ts";
import { getOrThrow } from "../../src/harness/types.ts";
import type { AgentMessage } from "../../src/types.ts";

let nextId = 0;
function createId(): string {
	return `entry-${nextId++}`;
}

function createMockUsage(input: number, output: number, cacheRead = 0, cacheWrite = 0): Usage {
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function createUserMessage(text: string): AgentMessage {
	return {
		role: "user",
		content: [{ type: "text", text }],
		timestamp: Date.now(),
	};
}

function createAssistantMessage(text: string, usage = createMockUsage(100, 50)): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage,
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function createMessageEntry(message: AgentMessage, parentId: string | null = null): MessageEntry {
	return {
		type: "message",
		id: createId(),
		parentId,
		seq: nextId,
		timestamp: Date.now(),
		message,
	};
}

function createCompactionEntry(
	summary: string,
	parentId: string | null = null,
	retainedTail?: AgentMessage[],
): CompactionEntry {
	return {
		type: "compaction",
		id: createId(),
		parentId,
		seq: nextId,
		timestamp: Date.now(),
		summary,
		tokensBefore: 1234,
		retainedTail: retainedTail ?? [],
	};
}

function createThinkingLevelEntry(level: string, parentId: string | null = null): ThinkingLevelEntry {
	return {
		type: "thinking_level_change",
		id: createId(),
		parentId,
		seq: nextId,
		timestamp: Date.now(),
		thinkingLevel: level,
	};
}

function createModelChangeEntry(provider: string, modelId: string, parentId: string | null = null): ModelChangeEntry {
	return {
		type: "model_change",
		id: createId(),
		parentId,
		seq: nextId,
		timestamp: Date.now(),
		provider,
		modelId,
	};
}

/** Shared collection; each faux provider gets a unique id so coexisting fakes route correctly. */
const models = createModels();
let fauxCount = 0;

function createFauxModel(reasoning: boolean, maxTokens = 8192): { faux: FauxProviderHandle; model: Model<Api> } {
	const faux = fauxProvider({
		provider: `faux-${++fauxCount}`,
		models: [
			{
				id: reasoning ? "reasoning-model" : "non-reasoning-model",
				reasoning,
				contextWindow: 200000,
				maxTokens,
			},
		],
	});
	models.setProvider(faux.provider);
	return { faux, model: faux.getModel() };
}

function createModelsWithSimpleResponses(responses: AssistantMessage[]): Models {
	const remaining = [...responses];
	const stub = Object.create(models) as Models;
	stub.completeSimple = async () => {
		const response = remaining.shift();
		if (!response) throw new Error("No faux completeSimple response queued");
		return response;
	};
	return stub;
}

describe("harness compaction", () => {
	beforeEach(() => {
		nextId = 0;
	});

	afterEach(() => {
		_resetCompactGuardBridgeForTest();
	});

	it("calculates total context tokens from usage", () => {
		expect(calculateContextTokens(createMockUsage(1000, 500, 200, 100))).toBe(1800);
		expect(calculateContextTokens(createMockUsage(0, 0, 0, 0))).toBe(0);
	});

	it("checks compaction threshold", () => {
		const settings: CompactionSettings = {
			enabled: true,
			reserveTokens: 10000,
			keepRecentTokens: 20000,
		};
		expect(shouldCompact(95000, 100000, settings)).toBe(true);
		expect(shouldCompact(89000, 100000, settings)).toBe(false);
		expect(shouldCompact(95000, 100000, { ...settings, enabled: false })).toBe(false);
	});

	// The reserve is the room the answer needs. A fixed 16384 is only right for a
	// 16k-output model, so an unset reserve is derived from the model's output
	// budget; the window guards keep a very large reserve (configured or derived)
	// from making the threshold unreachable or forcing a compaction per turn.
	describe("reserve policy", () => {
		it("derives the reserve from the model output budget", () => {
			// 200K window minus the derived 34,048 reserve = 165,952.
			expect(deriveReserveTokens({ contextWindow: 200000, maxTokens: 32000 })).toBe(34048);
			// The 1M window is capped by the output budget, not by the ratio.
			expect(deriveReserveTokens({ contextWindow: 1048576, maxTokens: 65536 })).toBe(67584);
			// A 128k-output model is capped at a quarter of the window.
			expect(deriveReserveTokens({ contextWindow: 200000, maxTokens: 128000 })).toBe(50000);
			// Small windows derive a small reserve instead of the 16k default.
			expect(deriveReserveTokens({ contextWindow: 32768, maxTokens: 4096 })).toBe(6144);
			expect(deriveReserveTokens({ contextWindow: 0, maxTokens: 32000 })).toBeUndefined();
			expect(deriveReserveTokens({ contextWindow: 200000, maxTokens: 0 })).toBe(2048);
		});

		it("caps any reserve at half the window", () => {
			expect(clampReserveTokensToWindow(40960, 200000)).toBe(40960);
			expect(clampReserveTokensToWindow(40960, 32768)).toBe(16384);
			expect(clampReserveTokensToWindow(16384, 0)).toBe(16384);
		});

		it("caps the retained tail so a compacted context fits back under the threshold", () => {
			// 200K/32K derived: threshold 165,952, summary cap 16,384 -> the default 20k
			// tail already fits and is left alone.
			expect(
				clampKeepRecentTokens({
					keepRecentTokens: 20000,
					contextWindow: 200000,
					reserveTokens: 34048,
					summaryOutputTokens: 16384,
				}),
			).toBe(20000);
			// 32K/4K derived: threshold 26,624, summary cap 4,096 (the model cap) -> the
			// default 20k tail still fits.
			expect(
				clampKeepRecentTokens({
					keepRecentTokens: 20000,
					contextWindow: 32768,
					reserveTokens: 6144,
					summaryOutputTokens: 4096,
				}),
			).toBe(20000);
			// Threshold 16,384 (a 32k window with a half-window reserve) cannot hold the
			// 13,107 summary plus a 20k tail, so the tail is what gives way.
			expect(
				clampKeepRecentTokens({
					keepRecentTokens: 20000,
					contextWindow: 32768,
					reserveTokens: 16384,
					summaryOutputTokens: 13107,
				}),
			).toBe(3277);
			// Unknown window: nothing to converge against.
			expect(
				clampKeepRecentTokens({
					keepRecentTokens: 20000,
					contextWindow: 0,
					reserveTokens: 16384,
					summaryOutputTokens: 16384,
				}),
			).toBe(20000);
		});

		it("caps summarization output independently of the reserve", () => {
			// Historical behavior for a 16k reserve (0.8 * reserve).
			expect(summarizationMaxOutputTokens(16384, 32000)).toBe(13107);
			expect(summarizationMaxOutputTokens(16384, 32000, 0.5)).toBe(8192);
			// A raised reserve no longer inflates summary output.
			expect(summarizationMaxOutputTokens(40960, 32000)).toBe(16384);
			expect(summarizationMaxOutputTokens(500000, 128000)).toBe(16384);
			// The model's own cap still wins when it is smaller.
			expect(summarizationMaxOutputTokens(500000, 8192)).toBe(8192);
			// Never zero: max_tokens 0 is rejected by several providers.
			expect(summarizationMaxOutputTokens(0, 32000)).toBe(1);
		});

		// The request clamp keeps every request legal by cutting max_tokens, so a
		// context can be under the threshold and still have no usable answer room.
		// `compactionTriggerForOutputRoom` classifies why preparation is needed;
		// `outputRoomBelowFloor` is the floor branch alone, which callers that run the
		// threshold check separately (the prompt preflight) compose directly.
		describe("output-room gate", () => {
			const settings: CompactionSettings = { enabled: true, reserveTokens: 34048, keepRecentTokens: 20000 };

			it("classifies the threshold trigger", () => {
				expect(compactionTriggerForOutputRoom({ contextTokens: 165_952, contextWindow: 200_000, settings })).toBe(
					undefined,
				);
				expect(compactionTriggerForOutputRoom({ contextTokens: 165_953, contextWindow: 200_000, settings })).toBe(
					"threshold",
				);
			});

			it("classifies the floor trigger", () => {
				// A reserve small enough that the threshold is far away, so only the floor
				// can fire: room = 200,000 - tokens - 4,096 safety.
				const smallReserve: CompactionSettings = { enabled: true, reserveTokens: 4_000, keepRecentTokens: 20_000 };
				expect(
					compactionTriggerForOutputRoom({
						contextTokens: 187_000,
						contextWindow: 200_000,
						settings: smallReserve,
					}),
				).toBe(undefined);
				// 191,808 leaves exactly 4,096: not below the floor yet.
				expect(
					compactionTriggerForOutputRoom({
						contextTokens: 191_808,
						contextWindow: 200_000,
						settings: smallReserve,
					}),
				).toBe(undefined);
				expect(
					compactionTriggerForOutputRoom({
						contextTokens: 191_809,
						contextWindow: 200_000,
						settings: smallReserve,
					}),
				).toBe("output-floor");
				// Custom floor.
				expect(
					compactionTriggerForOutputRoom({
						contextTokens: 191_000,
						contextWindow: 200_000,
						settings: smallReserve,
						floorTokens: 8_192,
					}),
				).toBe("output-floor");
			});

			it("declines the floor trigger when compaction could not restore the floor", () => {
				// The retained tail plus the worst-case summary already fill the 8k window:
				// room after compaction is 8,000 - (4,400 + 1,600) - 4,096 < 0, below the
				// floor, so firing would compact on every turn without ever helping.
				const tiny: CompactionSettings = { enabled: true, reserveTokens: 2_000, keepRecentTokens: 4_400 };
				expect(
					outputRoomBelowFloor({
						contextTokens: 5_000,
						contextWindow: 8_000,
						settings: tiny,
						summaryTokensUpperBound: 1_600,
					}),
				).toBe(false);
				// A window that cannot hold the floor at all (a 100-token test model) must
				// not fire either; the context is below the threshold, so only the floor
				// branch is in play.
				expect(
					outputRoomBelowFloor({
						contextTokens: 70,
						contextWindow: 100,
						settings: { enabled: true, reserveTokens: 25, keepRecentTokens: 55 },
						summaryTokensUpperBound: 20,
					}),
				).toBe(false);
				// Without the bound the floor branch fires: it is the caller's bound that
				// suppresses an unsatisfiable trigger.
				expect(outputRoomBelowFloor({ contextTokens: 5_000, contextWindow: 8_000, settings: tiny })).toBe(true);
				// The threshold is classified in the same window: only the floor branch is
				// bounded by what compaction can restore.
				expect(
					compactionTriggerForOutputRoom({
						contextTokens: 6_001,
						contextWindow: 8_000,
						settings: tiny,
						summaryTokensUpperBound: 1_600,
					}),
				).toBe("threshold");
			});

			it("stays off when compaction is disabled or the window is unknown", () => {
				const disabled: CompactionSettings = { ...settings, enabled: false };
				expect(
					compactionTriggerForOutputRoom({ contextTokens: 199_999, contextWindow: 200_000, settings: disabled }),
				).toBe(undefined);
				expect(outputRoomBelowFloor({ contextTokens: 199_999, contextWindow: 200_000, settings: disabled })).toBe(
					false,
				);
				expect(compactionTriggerForOutputRoom({ contextTokens: 999, contextWindow: 0, settings })).toBe(undefined);
				expect(outputRoomBelowFloor({ contextTokens: 999, contextWindow: 0, settings })).toBe(false);
			});

			it("bounds a compaction by both summary parts of a split turn", () => {
				// 32k/4k derived: reserve 6,144 -> history cap 4,096, turn-prefix cap 3,072.
				expect(summarizationTokensUpperBound(6_144, 4_096)).toBe(4_096 + 3_072);
				// A split turn concatenates both into one entry, so the retained tail is
				// bound against their sum: threshold 26,624 - 7,168 = 19,456.
				expect(
					clampKeepRecentTokens({
						keepRecentTokens: 20_000,
						contextWindow: 32_768,
						reserveTokens: 6_144,
						summaryOutputTokens: summarizationTokensUpperBound(6_144, 4_096),
					}),
				).toBe(19_456);
			});
		});
	});

	it("finds a cut point based on token differences", () => {
		const entries: Entry[] = [];
		let parentId: string | null = null;
		for (let i = 0; i < 10; i++) {
			const user = createMessageEntry(createUserMessage(`User ${i}`), parentId);
			entries.push(user);
			const assistant = createMessageEntry(
				createAssistantMessage(`Assistant ${i}`, createMockUsage(0, 100, (i + 1) * 1000, 0)),
				user.id,
			);
			entries.push(assistant);
			parentId = assistant.id;
		}

		const result = findCutPoint(entries, 0, entries.length, 2500);
		expect(entries[result.firstKeptEntryIndex]?.type).toBe("message");
	});

	it("covers cut-point and turn-start edge cases", () => {
		const thinking = createThinkingLevelEntry("high");
		const modelChange = createModelChangeEntry("openai", "gpt-4", thinking.id);
		expect(findCutPoint([thinking, modelChange], 0, 2, 1)).toEqual({
			firstKeptEntryIndex: 0,
			turnStartIndex: -1,
			isSplitTurn: false,
		});

		const branchSummary: BranchSummaryEntry = {
			type: "branch_summary",
			id: createId(),
			parentId: modelChange.id,
			seq: nextId,
			timestamp: Date.now(),
			fromId: "branch",
			summary: "branch summary",
		};
		expect(findTurnStartIndex([thinking, branchSummary], 1, 0)).toBe(1);
		expect(findTurnStartIndex([thinking, modelChange], 1, 0)).toBe(-1);

		const result = findCutPoint([thinking, branchSummary], 0, 2, 1);
		expect(result.firstKeptEntryIndex).toBe(0);

		const toolResult = createMessageEntry({
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "Read",
			content: [{ type: "text", text: "tool output" }],
			isError: false,
			timestamp: Date.now(),
		});
		expect(findCutPoint([toolResult], 0, 1, 1)).toEqual({
			firstKeptEntryIndex: 0,
			turnStartIndex: -1,
			isSplitTurn: false,
		});

		const user = createMessageEntry(createUserMessage("user"));
		const compaction = createCompactionEntry("summary", user.id);
		const assistant = createMessageEntry(createAssistantMessage("assistant"), compaction.id);
		expect(findCutPoint([user, compaction, assistant], 0, 3, 1).firstKeptEntryIndex).toBe(2);
	});

	it("estimates tokens and context usage across supported message roles", () => {
		const usage = createMockUsage(10, 5, 3, 2);
		const assistant = createAssistantMessage("assistant", usage);
		const assistantWithThinkingAndTool: AssistantMessage = {
			...assistant,
			content: [
				{ type: "thinking", thinking: "thinking" },
				{ type: "toolCall", id: "call-1", name: "Read", arguments: { file_path: "file.ts" } },
			],
		};
		const customString: AgentMessage = {
			role: "custom",
			customType: "note",
			content: "custom text",
			display: true,
			timestamp: Date.now(),
		};
		const toolResultWithImage: AgentMessage = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "Read",
			content: [
				{ type: "text", text: "tool text" },
				{ type: "image", mimeType: "image/png", data: "abc" },
			],
			isError: false,
			timestamp: Date.now(),
		};
		const bashExecution: AgentMessage = {
			role: "bashExecution",
			command: "npm run check",
			output: "ok",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: Date.now(),
		};
		const branchSummaryMessage: AgentMessage = {
			role: "branchSummary",
			summary: "branch",
			fromId: "x",
			timestamp: Date.now(),
		};
		const compactionSummaryMessage: AgentMessage = {
			role: "compactionSummary",
			summary: "compact",
			tokensBefore: 123,
			timestamp: Date.now(),
		};

		expect(estimateTokens({ role: "user", content: "plain user", timestamp: Date.now() })).toBeGreaterThan(0);
		expect(estimateTokens(assistantWithThinkingAndTool)).toBeGreaterThan(0);
		expect(estimateTokens(customString)).toBeGreaterThan(0);
		expect(estimateTokens(toolResultWithImage)).toBeGreaterThan(1000);
		expect(estimateTokens(bashExecution)).toBeGreaterThan(0);
		expect(estimateTokens(branchSummaryMessage)).toBeGreaterThan(0);
		expect(estimateTokens(compactionSummaryMessage)).toBeGreaterThan(0);
		expect(estimateTokens({ role: "unknown", timestamp: Date.now() } as unknown as AgentMessage)).toBe(0);
		expect(
			getLastAssistantUsage([createMessageEntry(createUserMessage("user")), createMessageEntry(assistant)]),
		).toBe(usage);
		expect(
			getLastAssistantUsage([
				createMessageEntry({ ...assistant, stopReason: "aborted" }),
				createMessageEntry({ ...assistant, stopReason: "error" }),
			]),
		).toBeUndefined();
		expect(
			getLastAssistantUsage([
				createMessageEntry(createUserMessage("user")),
				createMessageEntry(assistant),
				createMessageEntry(createAssistantMessage("partial", createMockUsage(0, 0))),
			]),
		).toBe(usage);
		expect(estimateContextTokens([createUserMessage("no usage")]).lastUsageIndex).toBeNull();
		expect(estimateContextTokens([assistant, createUserMessage("tail")])).toMatchObject({
			usageTokens: 20,
			lastUsageIndex: 0,
		});
		const estimate = estimateContextTokens([
			createUserMessage("Hello"),
			assistant,
			createUserMessage("continue"),
			createAssistantMessage("Partial thinking", createMockUsage(0, 0)),
		]);
		expect(estimate.usageTokens).toBe(20);
		expect(estimate.lastUsageIndex).toBe(1);
		expect(estimate.trailingTokens).toBeGreaterThan(0);
		expect(estimate.tokens).toBe(20 + estimate.trailingTokens);
	});

	it("builds session context with a compaction entry", () => {
		const u1 = createMessageEntry(createUserMessage("1"));
		const a1 = createMessageEntry(createAssistantMessage("a"), u1.id);
		const u2 = createMessageEntry(createUserMessage("2"), a1.id);
		const a2 = createMessageEntry(createAssistantMessage("b"), u2.id);
		const compaction = createCompactionEntry("Summary of 1,a,2,b", a2.id, [
			createUserMessage("2"),
			createAssistantMessage("b"),
		]);
		const u3 = createMessageEntry(createUserMessage("3"), compaction.id);
		const a3 = createMessageEntry(createAssistantMessage("c"), u3.id);
		const loaded = buildSessionContext([u1, a1, u2, a2, compaction, u3, a3]);
		expect(loaded.messages).toHaveLength(5);
		expect(loaded.messages[0]?.role).toBe("compactionSummary");
		expect(loaded.messages.map((message) => message.role)).toEqual([
			"compactionSummary",
			"user",
			"assistant",
			"user",
			"assistant",
		]);
	});

	it("tracks model and thinking level changes in built context", () => {
		const user = createMessageEntry(createUserMessage("1"));
		const modelChange = createModelChangeEntry("openai", "gpt-4", user.id);
		const assistant = createMessageEntry(createAssistantMessage("a"), modelChange.id);
		const thinkingChange = createThinkingLevelEntry("high", assistant.id);
		const loaded = buildSessionContext([user, modelChange, assistant, thinkingChange]);
		expect(loaded.model).toEqual({ provider: "anthropic", modelId: "claude-sonnet-4-5" });
		expect(loaded.thinkingLevel).toBe("high");
	});

	it("prepares compaction using the latest compaction summary as previousSummary", () => {
		const u1 = createMessageEntry(createUserMessage("user msg 1"));
		const a1 = createMessageEntry(createAssistantMessage("assistant msg 1"), u1.id);
		const u2 = createMessageEntry(createUserMessage("user msg 2"), a1.id);
		const a2 = createMessageEntry(createAssistantMessage("assistant msg 2", createMockUsage(5000, 1000)), u2.id);
		const compaction1 = createCompactionEntry("First summary", a2.id);
		const u3 = createMessageEntry(createUserMessage("user msg 3"), compaction1.id);
		const a3 = createMessageEntry(createAssistantMessage("assistant msg 3", createMockUsage(8000, 2000)), u3.id);
		const pathEntries = [u1, a1, u2, a2, compaction1, u3, a3];
		const preparation = getOrThrow(prepareCompaction(pathEntries, DEFAULT_COMPACTION_SETTINGS));
		expect(preparation).toBeDefined();
		expect(preparation?.previousSummary).toBe("First summary");
		expect(preparation?.retainedTail.length).toBeGreaterThan(0);
		expect(preparation?.tokensBefore).toBe(estimateContextTokens(buildSessionContext(pathEntries).messages).tokens);
	});

	it("carries a previous compaction's retained tail into the next preparation", () => {
		const retainedUser = createUserMessage("retained user");
		const retainedAssistant = createAssistantMessage("retained assistant");
		const compaction = createCompactionEntry("previous summary", null, [retainedUser, retainedAssistant]);
		const user = createMessageEntry(createUserMessage("new user"), compaction.id);
		const assistant = createMessageEntry(createAssistantMessage("new assistant"), user.id);

		const preparation = getOrThrow(
			prepareCompaction([compaction, user, assistant], {
				enabled: true,
				reserveTokens: 100,
				keepRecentTokens: 1,
			}),
		);
		expect(preparation?.previousSummary).toBe("previous summary");
		expect([
			...(preparation?.messagesToSummarize ?? []),
			...(preparation?.turnPrefixMessages ?? []),
			...(preparation?.retainedTail ?? []),
		]).toEqual([retainedUser, retainedAssistant, user.message, assistant.message]);
	});

	it("prepares split-turn compaction across a previous compaction boundary", () => {
		const u1 = createMessageEntry(createUserMessage("user msg 1"));
		const assistantMessage: AssistantMessage = {
			...createAssistantMessage("assistant msg 1"),
			content: [{ type: "toolCall", id: "tool-1", name: "Write", arguments: { file_path: "written.ts" } }],
		};
		const a1 = createMessageEntry(assistantMessage, u1.id);
		const compaction1: CompactionEntry = createCompactionEntry("First summary", a1.id, [
			createUserMessage("retained user"),
			createAssistantMessage("retained assistant"),
		]);
		// The turn prefix must be non-trivial for the split to stand in pi semantics
		// (the compact-guard plugin folds short prefixes; that behaviour lives in the
		// coding-agent extension, contract-tested below).
		const u2 = createMessageEntry(createUserMessage("large turn ".repeat(4000)), compaction1.id);
		const a2 = createMessageEntry(createAssistantMessage("large assistant message"), u2.id);
		const preparation = getOrThrow(
			prepareCompaction([u1, a1, compaction1, u2, a2], {
				enabled: true,
				reserveTokens: 100,
				keepRecentTokens: 1,
			}),
		);

		expect(preparation).toMatchObject({ previousSummary: "First summary", isSplitTurn: true });
		expect(preparation?.turnPrefixMessages.map((message) => message.role)).toEqual(["user"]);
	});

	it("keeps a short turn prefix split when no compact-guard bridge is registered (pi semantics)", () => {
		const u1 = createMessageEntry(createUserMessage("user msg 1"));
		const a1 = createMessageEntry(createAssistantMessage("assistant msg 1"), u1.id);
		const u2 = createMessageEntry(createUserMessage("short turn"), a1.id);
		const a2 = createMessageEntry(createAssistantMessage("assistant msg 2"), u2.id);
		const preparation = getOrThrow(
			prepareCompaction([u1, a1, u2, a2], { enabled: true, reserveTokens: 100, keepRecentTokens: 1 }),
		);

		expect(preparation).toMatchObject({ isSplitTurn: true });
		expect(preparation?.turnPrefixMessages.map((message) => message.role)).toEqual(["user"]);
	});

	it("folds a split turn prefix when the compact-guard bridge says so", () => {
		registerCompactGuardBridge({
			shouldFoldTurnPrefix: () => true,
		});
		const u1 = createMessageEntry(createUserMessage("user msg 1"));
		const a1 = createMessageEntry(createAssistantMessage("assistant msg 1"), u1.id);
		const u2 = createMessageEntry(createUserMessage("short turn"), a1.id);
		const a2 = createMessageEntry(createAssistantMessage("assistant msg 2"), u2.id);
		const preparation = getOrThrow(
			prepareCompaction([u1, a1, u2, a2], { enabled: true, reserveTokens: 100, keepRecentTokens: 1 }),
		);

		expect(preparation).toMatchObject({ isSplitTurn: false });
		expect(preparation?.turnPrefixMessages).toEqual([]);
		// The prefix messages are kept, just merged into the single summarization input.
		expect(preparation?.messagesToSummarize.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
	});

	it("does not prepare compaction when there is nothing valid to compact", () => {
		const compaction = createCompactionEntry("already compacted");
		expect(getOrThrow(prepareCompaction([compaction], DEFAULT_COMPACTION_SETTINGS))).toBeUndefined();
		expect(getOrThrow(prepareCompaction([], DEFAULT_COMPACTION_SETTINGS))).toBeUndefined();
	});

	it("serializes conversation with truncated tool results", () => {
		const longContent = "x".repeat(5000);
		const messages = convertMessages([
			{
				role: "toolResult",
				toolCallId: "tc1",
				toolName: "Read",
				content: [{ type: "text", text: longContent }],
				isError: false,
				timestamp: Date.now(),
			},
		]);
		const result = serializeConversation(messages);
		expect(result).toContain("[Tool result]:");
		expect(result).toContain("[... 3000 more characters truncated]");
	});

	it("delegates tool result serialization to the compact-guard bridge when registered", () => {
		const longContent = "y".repeat(5000);
		registerCompactGuardBridge({
			serializeToolResult: (content) => `[retained:${content.length}]:${content.slice(-40)}`,
		});
		const messages = convertMessages([
			{
				role: "toolResult",
				toolCallId: "tc1",
				toolName: "Bash",
				content: [{ type: "text", text: longContent }],
				isError: true,
				timestamp: Date.now(),
			},
		]);
		const result = serializeConversation(messages);
		expect(result).toContain("[Tool result]: [retained:5000]:");
		expect(result).toContain("y".repeat(40));
		expect(result).not.toContain("more characters truncated");
	});

	it("passes a length-stopped summary through when no compact-guard bridge is registered", async () => {
		// pi harness semantics: no content checks on summarization responses; the
		// compact-guard extension is the only layer that adjudicates content.
		const messages: AgentMessage[] = [createUserMessage("Summarize this.")];
		const truncated = `## Goal\n${"Do the thing. ".repeat(60)}\n## Progress\n- [x] started\n## Next Ste`;
		const { faux, model } = createFauxModel(false);
		faux.setResponses([fauxAssistantMessage(truncated, { stopReason: "length" })]);

		const summary = getOrThrow(await generateSummary(messages, models, model, 2000));

		expect(summary).toContain("## Progress");
		expect(summary).toContain("## Next Ste"); // raw, unsalvaged
	});

	it("salvages a length-stopped summary via the compact-guard bridge", async () => {
		registerCompactGuardBridge({
			resolveSummarization: (response) =>
				response.stopReason === "length" ? { text: "[bridge salvaged]" } : undefined,
		});
		const messages: AgentMessage[] = [createUserMessage("Summarize this.")];
		const { faux, model } = createFauxModel(false);
		faux.setResponses([fauxAssistantMessage("## Goal\npartial", { stopReason: "length" })]);

		const summary = getOrThrow(await generateSummary(messages, models, model, 2000));

		expect(summary).toBe("[bridge salvaged]");
	});

	it("fails on a summarization response the compact-guard bridge rejects", async () => {
		registerCompactGuardBridge({
			resolveSummarization: (response) =>
				response.content.some((block) => block.type === "toolCall")
					? { failure: "Summarization attempted to call a tool" }
					: undefined,
		});
		const messages: AgentMessage[] = [createUserMessage("Summarize this.")];
		const { faux, model } = createFauxModel(false);
		faux.setResponses([
			fauxAssistantMessage([{ type: "toolCall", id: "call-1", name: "Read", arguments: { file_path: "a.ts" } }]),
		]);

		const result = await generateSummary(messages, models, model, 2000);

		expect(result.ok).toBe(false);
		expect(result.ok ? "" : result.error.message).toMatch(/attempted to call a tool/);
	});

	it("passes reasoning through generateSummary only for reasoning models with thinking enabled", async () => {
		const messages: AgentMessage[] = [createUserMessage("Summarize this.")];
		const seenOptions: Array<Record<string, unknown> | undefined> = [];
		const { faux: fauxReasoning, model: reasoningModel } = createFauxModel(true);
		fauxReasoning.setResponses([
			(_context, options) => {
				seenOptions.push(options as Record<string, unknown> | undefined);
				return fauxAssistantMessage("## Goal\nTest summary");
			},
		]);
		getOrThrow(
			await generateSummary(messages, models, reasoningModel, 2000, undefined, undefined, undefined, "medium"),
		);
		expect(seenOptions[0]).toMatchObject({ reasoning: "medium" });

		const { faux: fauxOff, model: offModel } = createFauxModel(true);
		fauxOff.setResponses([
			(_context, options) => {
				seenOptions.push(options as Record<string, unknown> | undefined);
				return fauxAssistantMessage("## Goal\nTest summary");
			},
		]);
		getOrThrow(await generateSummary(messages, models, offModel, 2000, undefined, undefined, undefined, "off"));
		expect(seenOptions[1]).not.toHaveProperty("reasoning");

		const { faux: fauxNonReasoning, model: nonReasoningModel } = createFauxModel(false);
		fauxNonReasoning.setResponses([
			(_context, options) => {
				seenOptions.push(options as Record<string, unknown> | undefined);
				return fauxAssistantMessage("## Goal\nTest summary");
			},
		]);
		getOrThrow(
			await generateSummary(messages, models, nonReasoningModel, 2000, undefined, undefined, undefined, "medium"),
		);
		expect(seenOptions[2]).not.toHaveProperty("reasoning");
	});

	it("includes previous summaries and custom instructions in generateSummary prompts", async () => {
		const messages: AgentMessage[] = [createUserMessage("Summarize this.")];
		let promptText = "";
		const { faux, model } = createFauxModel(false);
		faux.setResponses([
			(context) => {
				const message = context.messages[0];
				const content = message?.role === "user" ? message.content : [];
				promptText = Array.isArray(content) && content[0]?.type === "text" ? content[0].text : "";
				return fauxAssistantMessage("## Goal\nTest summary");
			},
		]);

		const summary = getOrThrow(
			await generateSummaryWithUsage(messages, models, model, 2000, undefined, "focus", "old summary"),
		);

		expect(summary.text).toContain("Test summary");
		expect(summary.usage.input).toBeGreaterThan(0);
		expect(summary.usage.output).toBeGreaterThan(0);
		expect(summary.usage.totalTokens).toBe(
			summary.usage.input + summary.usage.output + summary.usage.cacheRead + summary.usage.cacheWrite,
		);
		expect(promptText).toContain("<previous-summary>\nold summary\n</previous-summary>");
		expect(promptText).toContain("Additional focus: focus");
	});

	it("preserves the string result from generateSummary", async () => {
		const messages: AgentMessage[] = [createUserMessage("Summarize this.")];
		const { faux, model } = createFauxModel(false);
		faux.setResponses([fauxAssistantMessage("## Goal\nTest summary")]);

		expect(getOrThrow(await generateSummary(messages, models, model, 2000))).toBe("## Goal\nTest summary");
	});

	it("returns error results for failed or aborted summary generations", async () => {
		const messages: AgentMessage[] = [createUserMessage("Summarize this.")];
		const { faux: errorFaux, model: errorModel } = createFauxModel(false);
		errorFaux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "boom" })]);
		const errorResult = await generateSummary(messages, models, errorModel, 2000);
		expect(errorResult).toMatchObject({
			ok: false,
			error: { code: "summarization_failed", message: "Summarization failed: boom" },
		});

		const { faux: abortedFaux, model: abortedModel } = createFauxModel(false);
		abortedFaux.setResponses([fauxAssistantMessage("", { stopReason: "aborted", errorMessage: "stopped" })]);
		const abortedResult = await generateSummary(messages, models, abortedModel, 2000);
		expect(abortedResult).toMatchObject({ ok: false, error: { code: "aborted", message: "stopped" } });
	});

	it("caps compaction summary maxTokens at MAX_SUMMARY_OUTPUT_TOKENS, below the model cap", async () => {
		const messages: AgentMessage[] = [createUserMessage("Summarize this.")];
		const seenOptions: Array<Record<string, unknown> | undefined> = [];
		const { faux, model } = createFauxModel(false, 128000);
		faux.setResponses([
			(_context, options) => {
				seenOptions.push(options as Record<string, unknown> | undefined);
				return fauxAssistantMessage("## Goal\nTest summary");
			},
			(_context, options) => {
				seenOptions.push(options as Record<string, unknown> | undefined);
				return fauxAssistantMessage("## Goal\nTest summary");
			},
		]);
		const preparation: CompactionPreparation = {
			messagesToSummarize: messages,
			turnPrefixMessages: messages,
			retainedTail: messages,
			isSplitTurn: true,
			tokensBefore: 600000,
			settings: { enabled: true, reserveTokens: 500000, keepRecentTokens: 20000 },
		};

		getOrThrow(await compact(preparation, models, model));

		expect(seenOptions.map((options) => options?.maxTokens)).toEqual([16384, 16384]);
		expect(seenOptions.map((options) => options?.cacheRetention)).toEqual(["none", "none"]);
		const sessionIds = seenOptions.map((options) => options?.sessionId);
		expect(sessionIds[0]).not.toBe(sessionIds[1]);
	});

	it("returns compaction error results without throwing", async () => {
		const messages: AgentMessage[] = [createUserMessage("Summarize this.")];
		const preparation: CompactionPreparation = {
			messagesToSummarize: messages,
			turnPrefixMessages: [],
			retainedTail: messages,
			isSplitTurn: false,
			tokensBefore: 100,
			settings: { enabled: true, reserveTokens: 2000, keepRecentTokens: 20 },
		};
		const { faux: historyFaux, model: historyModel } = createFauxModel(false);
		historyFaux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "history failed" })]);
		expect(await compact(preparation, models, historyModel)).toMatchObject({
			ok: false,
			error: { code: "summarization_failed", message: "Summarization failed: history failed" },
		});
	});

	it("combines usage for split-turn compaction summaries", async () => {
		const messages: AgentMessage[] = [createUserMessage("Summarize this.")];
		const { model } = createFauxModel(false);
		const historyUsage = createMockUsage(1, 2, 3, 4);
		const turnPrefixUsage = createMockUsage(5, 6, 7, 8);
		const usageModels = createModelsWithSimpleResponses([
			{ ...fauxAssistantMessage("history summary"), usage: historyUsage },
			{ ...fauxAssistantMessage("turn prefix summary"), usage: turnPrefixUsage },
		]);
		const preparation: CompactionPreparation = {
			messagesToSummarize: messages,
			turnPrefixMessages: messages,
			isSplitTurn: true,
			tokensBefore: 100,
			retainedTail: messages,
			settings: { enabled: true, reserveTokens: 2000, keepRecentTokens: 20 },
		};

		const result = getOrThrow(await compact(preparation, usageModels, model));

		expect(result.usage).toEqual(createMockUsage(6, 8, 10, 12));
	});

	it("passes reasoning through turn-prefix summaries when enabled", async () => {
		const messages: AgentMessage[] = [createUserMessage("Summarize this.")];
		const seenOptions: Array<Record<string, unknown> | undefined> = [];
		const { faux, model } = createFauxModel(true);
		faux.setResponses([
			(_context, options) => {
				seenOptions.push(options as Record<string, unknown> | undefined);
				return fauxAssistantMessage("## Original Request\nTest summary");
			},
		]);
		const preparation: CompactionPreparation = {
			messagesToSummarize: [],
			turnPrefixMessages: messages,
			retainedTail: messages,
			isSplitTurn: true,
			tokensBefore: 100,
			settings: { enabled: true, reserveTokens: 2000, keepRecentTokens: 20 },
		};

		getOrThrow(await compact(preparation, models, model, undefined, undefined, "high"));

		expect(seenOptions[0]).toMatchObject({ reasoning: "high" });
	});

	it("returns turn-prefix compaction errors without throwing", async () => {
		const messages: AgentMessage[] = [createUserMessage("Summarize this.")];
		const preparation: CompactionPreparation = {
			messagesToSummarize: [],
			turnPrefixMessages: messages,
			retainedTail: messages,
			isSplitTurn: true,
			tokensBefore: 100,
			settings: { enabled: true, reserveTokens: 2000, keepRecentTokens: 20 },
		};
		const { faux, model } = createFauxModel(false);
		faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "prefix failed" })]);

		expect(await compact(preparation, models, model)).toMatchObject({
			ok: false,
			error: { code: "summarization_failed", message: "Turn prefix summarization failed: prefix failed" },
		});

		const { faux: abortedFaux, model: abortedModel } = createFauxModel(false);
		abortedFaux.setResponses([fauxAssistantMessage("", { stopReason: "aborted", errorMessage: "prefix stopped" })]);
		expect(await compact(preparation, models, abortedModel)).toMatchObject({
			ok: false,
			error: { code: "aborted", message: "prefix stopped" },
		});
	});

	it("returns a compaction result without appending machine file lists", async () => {
		// The summary's files section is the single place files are
		// reported. The old <read-files>/<modified-files> blocks were dropped: they
		// tracked Read/Write/Edit tool calls only, so they silently missed the many
		// edits made through Bash and read as an authoritative list that was not.
		const u1 = createMessageEntry(createUserMessage("read a file"));
		const assistantMessage: AssistantMessage = {
			...createAssistantMessage("calling tool", createMockUsage(1000, 200)),
			content: [{ type: "toolCall", id: "tool-1", name: "Read", arguments: { file_path: "src/index.ts" } }],
		};
		const a1 = createMessageEntry(assistantMessage, u1.id);
		const u2 = createMessageEntry(createUserMessage("continue"), a1.id);
		const a2 = createMessageEntry(createAssistantMessage("done", createMockUsage(4000, 500)), u2.id);
		const preparation = getOrThrow(
			prepareCompaction([u1, a1, u2, a2], { enabled: true, reserveTokens: 100, keepRecentTokens: 1 }),
		);
		expect(preparation).toBeDefined();
		const { faux, model } = createFauxModel(false);
		// pi semantics: without the compact-guard fold gate this preparation is a
		// split turn, so history and turn-prefix summaries are both requested.
		faux.setResponses([
			fauxAssistantMessage("## Goal\nTest summary"),
			fauxAssistantMessage("## Original Request\nTest prefix summary"),
		]);
		const result = getOrThrow(await compact(preparation!, models, model));
		expect(result.summary).toContain("**Turn Context (split turn):**");
		expect(result.summary.length).toBeGreaterThan(0);
		expect(result.usage?.totalTokens).toBeGreaterThan(0);
		expect(result.retainedTail?.length).toBeGreaterThan(0);
		expect(result.summary).not.toContain("<read-files>");
		expect(result.summary).not.toContain("<modified-files>");
	});
});

function convertMessages(messages: Message[]): Message[] {
	return messages;
}
