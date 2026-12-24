import { describe, expect, it } from "vitest";
import { calculateCost } from "../src/models.ts";
import type { Model, Usage } from "../src/types.ts";

function createModel(cost: Model<"openai-completions">["cost"]): Model<"openai-completions"> {
	return {
		id: "test-model",
		name: "Test Model",
		api: "openai-completions",
		provider: "openrouter",
		baseUrl: "https://example.invalid/v1",
		reasoning: false,
		input: ["text"],
		cost,
		contextWindow: 1_000_000,
		maxTokens: 8192,
	};
}

function createUsage(overrides: Partial<Usage> = {}): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		...overrides,
	};
}

describe("calculateCost", () => {
	it("prices a plain request from the base rates", () => {
		const model = createModel({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
		const cost = calculateCost(model, createUsage({ input: 1_000_000, output: 100_000 }));
		expect(cost.input).toBeCloseTo(3, 10);
		expect(cost.output).toBeCloseTo(1.5, 10);
		expect(cost.total).toBeCloseTo(4.5, 10);
	});

	// #10326: long-context requests are billed at the higher request-wide tier.
	it("uses the highest matching tier for the whole request", () => {
		const model = createModel({
			input: 1,
			output: 2,
			cacheRead: 0.1,
			cacheWrite: 1,
			tiers: [{ inputTokensAbove: 272_000, input: 2, output: 3, cacheRead: 0.2, cacheWrite: 2 }],
		});

		const below = calculateCost(model, createUsage({ input: 100_000, output: 1_000 }));
		expect(below.input).toBeCloseTo(0.1, 10);

		const above = calculateCost(model, createUsage({ input: 300_000, output: 1_000 }));
		expect(above.input).toBeCloseTo(0.6, 10);
		expect(above.output).toBeCloseTo(0.003, 10);
		// Cache traffic counts toward the tier threshold and is priced at the tier's rate.
		const withCache = calculateCost(model, createUsage({ input: 200_000, cacheRead: 100_000 }));
		expect(withCache.cacheRead).toBeCloseTo(0.02, 10);
	});

	// #9210: 1-hour Anthropic cache writes cost 2x the base input rate, not the 5-minute rate.
	it("prices 1h cache writes at 2x input and the rest at the cache-write rate", () => {
		const model = createModel({ input: 10, output: 20, cacheRead: 1, cacheWrite: 12.5 });
		const cost = calculateCost(model, createUsage({ cacheWrite: 1_000_000, cacheWrite1h: 400_000 }));
		// 600k * 12.5/Mtok + 400k * 20/Mtok = 7.5 + 8.0
		expect(cost.cacheWrite).toBeCloseTo(15.5, 10);
	});

	// #10672: OpenRouter reports -1,000,000 per 1M tokens for router models such as `openrouter/auto`.
	// A placeholder is not a credit, so the cost must not go negative.
	it("treats negative placeholder rates as zero", () => {
		const model = createModel({ input: -1_000_000, output: -1_000_000, cacheRead: 0, cacheWrite: 0 });
		const cost = calculateCost(model, createUsage({ input: 1_000_000, output: 1_000_000 }));
		expect(cost.input).toBe(0);
		expect(cost.output).toBe(0);
		expect(cost.total).toBe(0);
	});
});
