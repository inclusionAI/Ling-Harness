import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./harness.ts";

// Context-usage observability for the compaction reserve policy: the footer,
// RPC and extensions read `getContextUsage()`, so the fields that explain *why*
// an answer is being clamped (effective reserve, threshold, remaining output
// budget) have to be right there rather than only derivable from settings.json.
const harnesses: Harness[] = [];

afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
	vi.restoreAllMocks();
});

describe("context usage policy", () => {
	it("reports the derived reserve, threshold and unclamped output budget", async () => {
		const harness = await createHarness({ models: [{ id: "faux-1", contextWindow: 200_000, maxTokens: 32_000 }] });
		harnesses.push(harness);

		const usage = harness.session.getContextUsage();
		expect(usage).toBeDefined();
		// min(maxTokens + 2048, 25% of the window)
		expect(usage).toMatchObject({
			contextWindow: 200_000,
			reserveTokens: 34_048,
			reserveSource: "default-derived",
			reserveClamped: false,
			limitTokens: 200_000 - 34_048,
			outputBudget: 32_000,
			outputClamped: false,
		});
		expect(usage?.tokens).not.toBeNull();
		expect(usage?.percent).toBeCloseTo(((usage?.tokens ?? 0) / 200_000) * 100, 6);
		expect(usage?.limitPercent).toBeCloseTo(((usage?.tokens ?? 0) / (200_000 - 34_048)) * 100, 6);
	});

	it("reports a clamped output budget once the context squeezes the answer", async () => {
		const harness = await createHarness({ models: [{ id: "faux-1", contextWindow: 200_000, maxTokens: 32_000 }] });
		harnesses.push(harness);

		// 660k chars / 3.5 = 188,572 tokens, past the point where `max_tokens` is cut
		// (200k - 32k - 4096 safety = 163,904).
		const bigUserMessage: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: "x".repeat(660_000) }],
			timestamp: Date.now(),
		};
		harness.session.agent.state.messages = [...harness.session.agent.state.messages, bigUserMessage];

		const usage = harness.session.getContextUsage();
		expect(usage?.outputClamped).toBe(true);
		// 660,000 chars / 3.5 = 188,572 tokens; 200,000 - 188,572 - 4,096 safety = 7,332.
		expect(usage?.tokens).toBe(188_572);
		expect(usage?.outputBudget).toBe(7_332);
		// The pressure reading is against the threshold, not the raw window.
		expect(usage?.limitPercent).toBeGreaterThan(usage?.percent ?? 0);
	});

	it("caps a reserve that cannot fit the window and reports the guard once", async () => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 32_768, maxTokens: 4_096 }],
			settings: { compaction: { reserveTokens: 40_960, keepRecentTokens: 20_000 } },
		});
		harnesses.push(harness);

		const usage = harness.session.getContextUsage();
		// Half of a 32k window; the configured value is preserved for reporting.
		expect(usage).toMatchObject({
			reserveTokens: 16_384,
			reserveSource: "settings",
			reserveClamped: true,
			limitTokens: 16_384,
		});

		const guardLines = (): string[] =>
			stderr.mock.calls
				.map((call) => String(call[0]))
				.filter((line) => line.startsWith("[compaction] window guard:"));
		expect(guardLines()).toHaveLength(1);
		expect(guardLines()[0]).toContain("reserve 40960->16384");
		expect(guardLines()[0]).toContain("keepRecent 20000->8192");

		// Repeated reads (the footer renders every frame) must not re-report.
		harness.session.getContextUsage();
		harness.session.getContextUsage();
		expect(guardLines()).toHaveLength(1);
	});
});
