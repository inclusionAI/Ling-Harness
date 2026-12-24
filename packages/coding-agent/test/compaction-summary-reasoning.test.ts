import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type CompactionPreparation,
	compact,
	generateSummary,
	generateSummaryWithUsage,
} from "../src/core/compaction/index.ts";

const { completeSimpleMock } = vi.hoisted(() => ({
	completeSimpleMock: vi.fn(),
}));

vi.mock("@earendil-works/pi-ai/compat", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@earendil-works/pi-ai/compat")>();
	return {
		...actual,
		completeSimple: completeSimpleMock,
	};
});

function createModel(reasoning: boolean, maxTokens = 8192): Model<"anthropic-messages"> {
	return {
		id: reasoning ? "reasoning-model" : "non-reasoning-model",
		name: reasoning ? "Reasoning Model" : "Non-reasoning Model",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens,
	};
}

const mockSummaryResponse: AssistantMessage = {
	role: "assistant",
	content: [{ type: "text", text: "## Goal\nTest summary" }],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-sonnet-4-5",
	usage: {
		input: 10,
		output: 10,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 20,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	timestamp: Date.now(),
};

const messages: AgentMessage[] = [{ role: "user", content: "Summarize this.", timestamp: Date.now() }];

describe("generateSummary reasoning options", () => {
	beforeEach(() => {
		completeSimpleMock.mockReset();
		completeSimpleMock.mockResolvedValue(mockSummaryResponse);
	});

	it("uses the provided thinking level for reasoning-capable models", async () => {
		const result = await generateSummaryWithUsage(
			messages,
			createModel(true),
			2000,
			"test-key",
			undefined,
			undefined,
			undefined,
			undefined,
			"medium",
		);

		expect(result.text).toBe("## Goal\nTest summary");
		expect(result.usage).toEqual(mockSummaryResponse.usage);

		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(completeSimpleMock.mock.calls[0][2]).toMatchObject({
			reasoning: "medium",
			apiKey: "test-key",
		});
	});

	it("preserves the string result from generateSummary", async () => {
		await expect(generateSummary(messages, createModel(false), 2000, "test-key")).resolves.toBe(
			"## Goal\nTest summary",
		);
	});

	it("uses fresh routing sessions without prompt caching", async () => {
		await generateSummary(messages, createModel(false), 2000, "test-key");
		await generateSummary(messages, createModel(false), 2000, "test-key");

		const requestOptions = completeSimpleMock.mock.calls.map((call) => call[2]);
		expect(requestOptions).toHaveLength(2);
		expect(requestOptions.every((options) => options?.cacheRetention === "none")).toBe(true);

		const sessionIds = requestOptions.map((options) => options?.sessionId);
		expect(sessionIds[0]).not.toBe(sessionIds[1]);
	});

	it("does not set reasoning when thinking is off", async () => {
		await generateSummary(
			messages,
			createModel(true),
			2000,
			"test-key",
			undefined,
			undefined,
			undefined,
			undefined,
			"off",
		);

		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(completeSimpleMock.mock.calls[0][2]).toMatchObject({
			apiKey: "test-key",
		});
		expect(completeSimpleMock.mock.calls[0][2]).not.toHaveProperty("reasoning");
	});

	it("does not set reasoning for non-reasoning models", async () => {
		await generateSummary(
			messages,
			createModel(false),
			2000,
			"test-key",
			undefined,
			undefined,
			undefined,
			undefined,
			"medium",
		);

		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(completeSimpleMock.mock.calls[0][2]).toMatchObject({
			apiKey: "test-key",
		});
		expect(completeSimpleMock.mock.calls[0][2]).not.toHaveProperty("reasoning");
	});

	it("caps compaction summary maxTokens at MAX_SUMMARY_OUTPUT_TOKENS, below the model cap", async () => {
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "entry-keep",
			messagesToSummarize: messages,
			turnPrefixMessages: messages,
			isSplitTurn: true,
			tokensBefore: 600000,
			settings: { enabled: true, reserveTokens: 500000, keepRecentTokens: 20000 },
		};

		const result = await compact(preparation, createModel(false, 128000), "test-key");

		expect(result.usage).toEqual({
			...mockSummaryResponse.usage,
			input: 20,
			output: 20,
			totalTokens: 40,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		});
		// The 500k reserve would allow 400k of summary output; the fixed ceiling keeps
		// a summary that is carried in every later request small.
		expect(completeSimpleMock.mock.calls.map((call) => call[2]?.maxTokens)).toEqual([16384, 16384]);
	});

	it("keeps the model output cap when it is below the summary ceiling", async () => {
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "entry-keep",
			messagesToSummarize: [],
			turnPrefixMessages: messages,
			isSplitTurn: true,
			tokensBefore: 600000,
			settings: { enabled: true, reserveTokens: 500000, keepRecentTokens: 20000 },
		};

		await compact(preparation, createModel(false, 8192), "test-key");

		expect(completeSimpleMock.mock.calls.map((call) => call[2]?.maxTokens)).toEqual([8192]);
	});
});

// pi #9908: Fable 5.1 refused the turn-prefix request because the tagged wrapper plus
// PREFIX/SUFFIX wording read as "reconstruct content you were not given". The headed
// form and the continuation-oriented outline are the fix, so both are pinned here —
// prompt text alone is invisible to every other test in the suite.
describe("split-turn summarization request shape (pi #9908)", () => {
	function promptTextOf(callIndex: number): string {
		const context = completeSimpleMock.mock.calls[callIndex][1];
		const content = context.messages[0].content;
		return typeof content === "string" ? content : content[0].text;
	}

	beforeEach(() => {
		completeSimpleMock.mockReset();
		completeSimpleMock.mockResolvedValue(mockSummaryResponse);
	});

	it("separates conversation from instructions per channel", async () => {
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "entry-keep",
			messagesToSummarize: messages,
			turnPrefixMessages: messages,
			isSplitTurn: true,
			tokensBefore: 1000,
			settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
		};

		await compact(preparation, createModel(false), "test-key");

		// History channel keeps pi's tagged wrapper; only turn-prefix moved to headings.
		expect(promptTextOf(0)).toContain("<conversation>");
		const turnPrefix = promptTextOf(1);
		expect(turnPrefix).not.toContain("<conversation>");
		expect(turnPrefix.indexOf("# Conversation")).toBeLessThan(turnPrefix.indexOf("# Instructions"));
	});

	it("frames the prefix as earlier context rather than a withheld suffix", async () => {
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "entry-keep",
			messagesToSummarize: [],
			turnPrefixMessages: messages,
			isSplitTurn: true,
			tokensBefore: 1000,
			settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
		};

		await compact(preparation, createModel(false), "test-key");

		const turnPrefix = promptTextOf(0);
		expect(turnPrefix).toContain("earlier context from an ongoing conversation");
		expect(turnPrefix).toContain("## Context Needed to Continue");
		expect(turnPrefix).toContain("Do not infer or recreate later messages");
		expect(turnPrefix).not.toContain("PREFIX");
		expect(turnPrefix).not.toContain("SUFFIX");
	});
});

describe("length-stopped summarization (pi semantics, plugin-off)", () => {
	// Without the compact-guard extension a `length` stop is always rejected: a
	// truncated summary must not become a session checkpoint. Salvage behaviour
	// lives in the compact-guard plugin (test/compact-guard.test.ts).
	function truncatedResponse(text: string): AssistantMessage {
		return { ...mockSummaryResponse, content: [{ type: "text", text }], stopReason: "length" };
	}

	beforeEach(() => {
		completeSimpleMock.mockReset();
	});

	it("fails on a length stop even when most of the summary survived", async () => {
		const usableSummary = `## Goal\n${"Do the thing. ".repeat(60)}\n## Progress\n- [x] started\n## Next Ste`;
		completeSimpleMock.mockResolvedValue(truncatedResponse(usableSummary));

		await expect(generateSummaryWithUsage(messages, createModel(false), 2000, "test-key")).rejects.toThrow(
			/token cap and the summary is incomplete/,
		);
	});

	it("fails when too little of the summary survives", async () => {
		completeSimpleMock.mockResolvedValue(truncatedResponse("## Goal\nbarely started"));

		await expect(generateSummaryWithUsage(messages, createModel(false), 2000, "test-key")).rejects.toThrow(
			/token cap and the summary is incomplete/,
		);
	});

	it("reports a stray tool call as a failure", async () => {
		completeSimpleMock.mockResolvedValue({
			...mockSummaryResponse,
			content: [{ type: "toolCall", id: "call-1", name: "Read", arguments: { file_path: "a.ts" } }],
		});

		await expect(generateSummaryWithUsage(messages, createModel(false), 2000, "test-key")).rejects.toThrow(
			/attempted to call a tool/,
		);
	});
});
