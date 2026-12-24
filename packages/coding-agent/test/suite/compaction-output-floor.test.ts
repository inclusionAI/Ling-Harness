import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./harness.ts";

const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

// The request clamp keeps every request legal by cutting max_tokens, so a
// context can be under the compaction threshold and still have no usable answer
// room. The first request of a run has no turn boundary in front of it, and the
// `_checkCompaction` preflight in `prompt()` only sees the *previous* assistant's
// usage — a large prompt is invisible to it. These tests pin the gate that runs
// once the messages to be sent exist.
//
// Model: 20,000 window / 2,000 output. Derived reserve 4,048 -> threshold 15,952.
// Answer room = 20,000 - context - 4,096 safety, floor 4,096, so the gate trips
// once the estimated context passes 11,808 — below the threshold, which is the
// whole point. Estimates are usage-anchored, so the committed context also
// carries the system prompt and tools of the previous request (~2,000 tokens in
// this harness).
describe("output-floor compaction gate", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	async function createHarnessWithSummaryExtension(
		seedCount: number,
		onRequest?: (payload: string) => void,
	): Promise<Harness> {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 20_000, maxTokens: 2_000 }],
			settings: { compaction: { keepRecentTokens: 2_000 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => ({
						compaction: {
							summary: "compacted history",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			...Array.from({ length: seedCount }, (_, index) => fauxAssistantMessage(`seeded ${index + 1}`)),
			(context) => {
				onRequest?.(JSON.stringify(context.messages));
				return fauxAssistantMessage("answer");
			},
		]);
		return harness;
	}

	it("prepares the context before the first request when the prompt leaves no room", async () => {
		let requestPayload = "";
		const harness = await createHarnessWithSummaryExtension(2, (payload) => {
			requestPayload = payload;
		});

		// Two 3,000-token seeds (~8,000 committed with the prompt overhead), then a
		// 4,000-token prompt: ~12,000 estimated, room ~3,900, threshold 15,952.
		await harness.session.prompt("a".repeat(12_000));
		await harness.session.prompt("b".repeat(12_000));
		expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
		await harness.session.prompt("c".repeat(16_000));

		const starts = harness.eventsOfType("compaction_start");
		expect(starts).toHaveLength(1);
		expect(starts[0]).toMatchObject({
			// The floor is its own reason, reported identically to every event channel
			// (session_before_compact / compaction_end see the same value).
			reason: "output-floor",
			limitTokens: 20_000 - 4_048,
			reserveSource: "default-derived",
		});
		expect(harness.eventsOfType("compaction_end").map((event) => event.reason)).toEqual(["output-floor"]);
		// Below the threshold at the trigger: the floor branch asked for this, not the
		// threshold branch.
		expect(starts[0]?.tokensBefore).toBeLessThan(20_000 - 4_048);
		// The compaction ran before the request that carried the large prompt.
		expect(requestPayload).toContain("compacted history");
		expect(requestPayload).toContain("cccc");
		expect(harness.session.getLastAssistantText()).toBe("answer");
	});

	it("does not compact when the prompt still leaves usable room", async () => {
		const harness = await createHarnessWithSummaryExtension(1);

		// One 3,000-token seed (~5,000 committed) and a tiny prompt: room ~10,900.
		await harness.session.prompt("a".repeat(12_000));
		await harness.session.prompt("small");

		expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
		expect(harness.session.getLastAssistantText()).toBe("answer");
	});

	// A custom message that triggers a turn starts a run directly, exactly like a
	// prompt: its first request has no turn boundary in front of it either.
	it("prepares the context for a turn-triggering custom message", async () => {
		const harness = await createHarnessWithSummaryExtension(2);

		await harness.session.prompt("a".repeat(12_000));
		await harness.session.prompt("b".repeat(12_000));
		expect(harness.eventsOfType("compaction_start")).toHaveLength(0);

		await harness.session.sendCustomMessage(
			{ customType: "trigger", content: [{ type: "text", text: "c".repeat(16_000) }], display: false },
			{ triggerTurn: true },
		);

		const starts = harness.eventsOfType("compaction_start");
		expect(starts).toHaveLength(1);
		expect(starts[0]?.reason).toBe("output-floor");
		expect(harness.session.getLastAssistantText()).toBe("answer");
	});

	// The cheap tool-result pass runs before the LLM summary, so a floor-starved
	// prompt whose room the eviction alone restores must not pay for a summary. The
	// re-check therefore has to read the *projection* estimate: an eviction appends a
	// context edit, which invalidates the usage anchor, while a messages-only
	// estimate over state.messages would keep reporting the pre-collection size.
	it("lets the tool-result pass spare the summary", async () => {
		// 60,000 window / 4,000 output: reserve 6,048 -> threshold 53,952, and the
		// floor trips once the estimate passes 60,000 - 8,192 = 51,808.
		let requestPayload = "";
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 60_000, maxTokens: 4_000 }],
			settings: { compaction: { keepRecentTokens: 2_000 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => ({
						compaction: {
							summary: "compacted history",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);

		// A stale 25,000-token Bash result sits before the last user message, so the
		// eviction layer may clear it. The assistant usage models what a provider would
		// have reported for that context.
		const now = Date.now();
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "seed" }],
			timestamp: now - 3_000,
		});
		harness.sessionManager.appendMessage({
			...fauxAssistantMessage("seeded", { timestamp: now - 2_500 }),
			usage: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 100, cost: zeroCost },
		} as never);
		harness.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "stale-1",
			toolName: "Bash",
			content: [{ type: "text", text: "stale output ".repeat(8_000) }],
			isError: false,
			timestamp: now - 2_000,
		});
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "another" }],
			timestamp: now - 1_000,
		});
		harness.sessionManager.appendMessage({
			...fauxAssistantMessage("done", { timestamp: now - 500 }),
			usage: { input: 25_100, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 25_100, cost: zeroCost },
		} as never);
		harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;

		harness.setResponses([
			(context) => {
				requestPayload = JSON.stringify(context.messages);
				return fauxAssistantMessage("answer");
			},
		]);
		// Pending ~30,000 tokens on top of the 25,100-token anchor: 55,100 estimated.
		await harness.session.prompt("c".repeat(120_000));

		// The eviction restored the room, so no summary was paid.
		expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
		expect(harness.eventsOfType("compaction_end")).toHaveLength(0);
		// The stale result was cleared from what the model sees.
		expect(requestPayload).not.toContain("stale output stale output");
		expect(requestPayload).toContain("cccc");
		expect(harness.session.getLastAssistantText()).toBe("answer");
	});
});
