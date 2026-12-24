import { describe, expect, it, vi } from "vitest";

const bedrockMock = vi.hoisted(() => ({
	streamEvents: [] as unknown[],
}));

vi.mock("@aws-sdk/client-bedrock-runtime", () => {
	class BedrockRuntimeServiceException extends Error {}

	class BedrockRuntimeClient {
		middlewareStack = { add: () => undefined };

		send(): Promise<unknown> {
			const events = bedrockMock.streamEvents;
			return Promise.resolve({
				$metadata: { httpStatusCode: 200 },
				stream: (async function* () {
					yield* events;
				})(),
			});
		}
	}

	class ConverseStreamCommand {
		readonly input: unknown;

		constructor(input: unknown) {
			this.input = input;
		}
	}

	return {
		BedrockRuntimeClient,
		BedrockRuntimeServiceException,
		ConverseStreamCommand,
		StopReason: { END_TURN: "end_turn", STOP_SEQUENCE: "stop_sequence", MAX_TOKENS: "max_tokens" },
		CachePointType: { DEFAULT: "default" },
		CacheTTL: { FIVE_MINUTES: "FIVE_MINUTES", ONE_HOUR: "ONE_HOUR" },
		ConversationRole: { ASSISTANT: "assistant", USER: "user" },
		ImageFormat: { JPEG: "jpeg", PNG: "png", GIF: "gif", WEBP: "webp" },
		ToolResultStatus: { ERROR: "error", SUCCESS: "success" },
	};
});

import { stream as streamBedrock } from "../src/api/bedrock-converse-stream.ts";
import type { Model } from "../src/types.ts";

// #9210 / #8a7b0c03d: Bedrock reports the TTL breakdown per cache write in `cacheDetails`; the 1h
// portion is billed at 2x base input, the rest at the model's 5m cache-write rate.
const model: Model<"bedrock-converse-stream"> = {
	id: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
	name: "Claude Sonnet 4.5 (US)",
	api: "bedrock-converse-stream",
	provider: "amazon-bedrock",
	baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	contextWindow: 200000,
	maxTokens: 64000,
};

const context = { messages: [{ role: "user" as const, content: "hi", timestamp: Date.now() }] };

function setUsage(usage: Record<string, unknown>): void {
	bedrockMock.streamEvents = [
		{ messageStart: { role: "assistant" } },
		{ contentBlockStart: { start: { text: "" }, contentBlockIndex: 0 } },
		{ contentBlockDelta: { delta: { text: "ok" }, contentBlockIndex: 0 } },
		{ contentBlockStop: { contentBlockIndex: 0 } },
		{ messageStop: { stopReason: "end_turn" } },
		{ metadata: { usage } },
	];
}

describe("Bedrock 1h cache write cost", () => {
	it("prices the 1h portion at 2x input and the rest at the 5m cache-write rate", async () => {
		setUsage({
			inputTokens: 100,
			outputTokens: 5,
			cacheWriteInputTokens: 1_000_000,
			cacheDetails: [
				{ ttl: "FIVE_MINUTES", inputTokens: 600_000 },
				{ ttl: "ONE_HOUR", inputTokens: 400_000 },
			],
		});

		const message = await streamBedrock(model, context, { cacheRetention: "long" }).result();

		expect(message.usage.cacheWrite).toBe(1_000_000);
		expect(message.usage.cacheWrite1h).toBe(400_000);
		// 600k * 3.75/Mtok + 400k * 6/Mtok = 2.25 + 2.4
		expect(message.usage.cost.cacheWrite).toBeCloseTo(4.65, 10);
	});

	it("prices everything at the 5m rate when no 1h detail is reported", async () => {
		setUsage({ inputTokens: 100, outputTokens: 5, cacheWriteInputTokens: 1_000_000 });

		const message = await streamBedrock(model, context, { cacheRetention: "none" }).result();

		// Undefined when the provider reports no TTL breakdown; cost calculation treats it as 0.
		expect(message.usage.cacheWrite1h ?? 0).toBe(0);
		expect(message.usage.cost.cacheWrite).toBeCloseTo(3.75, 10);
	});
});
