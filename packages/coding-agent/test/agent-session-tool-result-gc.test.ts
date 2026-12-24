import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { getModel, type streamSimple } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { transformMessages } from "../../ai/src/api/transform-messages.ts";
import { AgentSession } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import {
	estimateTokens,
	registerToolResultGcBridge,
	unregisterToolResultGcBridge,
} from "../src/core/compaction/index.ts";
import { toolResultText } from "../src/core/compaction/tool-result-gc.ts";
import { convertToLlm } from "../src/core/messages.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { removeSessionTempFiles } from "../src/core/temp-files.ts";
import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader } from "./utilities.ts";

/**
 * Wiring tests for tool-result collection: the decision functions are covered
 * in tool-result-gc.test.ts, this file checks that AgentSession actually applies
 * their output to the projection at the turn boundary.
 *
 * Everything runs against an in-memory session with no provider calls — the
 * collection pass is pure bookkeeping plus a temp-file write.
 */
describe("AgentSession tool-result collection", () => {
	let session: AgentSession;
	let sessionManager: SessionManager;
	let settingsManager: SettingsManager;
	let tempDir: string;
	/** When set, every boundary run forces this context window on the session model. */
	let tinyWindow: number | undefined;
	/**
	 * Requests the session tried to make. Stays empty: these tests drive the turn
	 * boundary directly, and a compaction firing here would mean the boundary
	 * decided to spend an LLM call.
	 */
	let streamCalls: number;
	/** Tokens a real provider also carries: system prompt plus tool schemas. */
	const SYSTEM_AND_TOOLS_TOKENS = 2_000;

	beforeEach(async () => {
		streamCalls = 0;
		tempDir = join(tmpdir(), `pi-tool-result-gc-${Date.now()}-${Math.random().toString(16).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });

		const model = getModel("anthropic", "claude-sonnet-4-5")!;
		const agent = new Agent({
			// Never a real request: a boundary that decided to compact fails here
			// instead of reaching the network, and the counter records the attempt.
			streamFn: async (...args: Parameters<typeof streamSimple>) => {
				streamCalls++;
				void args;
				throw new Error("no provider calls in this test");
			},
			initialState: { model, systemPrompt: "Test", tools: [] },
		});

		sessionManager = SessionManager.inMemory();
		settingsManager = SettingsManager.create(tempDir, tempDir);
		const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
		await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
		const modelRegistry = await createModelRegistry(authStorage, tempDir);

		session = new AgentSession({
			agent,
			sessionManager,
			settingsManager,
			cwd: tempDir,
			modelRuntime: getModelRuntime(modelRegistry),
			resourceLoader: createTestResourceLoader(),
		});
	});

	afterEach(async () => {
		// dispose() deliberately keeps this session's spilled files (a fork or resume
		// inherits them), so the test must release its own temp files itself.
		session.dispose();
		await removeSessionTempFiles(sessionManager.getSessionId());
		vi.restoreAllMocks();
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true });
		}
	});

	/** Append one assistant turn plus a batch of tool results, as a real turn leaves them. */
	function appendTurn(args: { userId: string; results: Array<{ id: string; chars: number; name?: string }> }): void {
		const model = session.model!;
		// Usage a real provider would report for the request that produced this
		// message: the context so far, plus a fixed allowance for the system prompt
		// and tool schemas it also had to carry. It has to be realistic — the
		// threshold gates anchor on it, so a fake flat usage would make the session
		// look tiny no matter how much history it actually holds.
		const inputTokens =
			SYSTEM_AND_TOOLS_TOKENS +
			sessionManager.buildSessionContext().messages.reduce((sum, message) => sum + estimateTokens(message), 0);
		sessionManager.appendMessage({ role: "user", content: args.userId, timestamp: Date.now() });
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "working" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: inputTokens,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: inputTokens,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: Date.now(),
		});
		for (const result of args.results) {
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: result.id,
				toolName: result.name ?? "Bash",
				content: [{ type: "text", text: "x".repeat(result.chars) }],
				isError: false,
				timestamp: Date.now(),
			});
		}
		session.agent.state.messages = sessionManager.buildSessionContext().messages;
	}

	/** Projected text of the tool result with the given id, or undefined when omitted. */
	function projectedResultText(toolCallId: string): string | undefined {
		for (const entry of sessionManager.buildSessionProjection().entries) {
			for (const message of entry.messages) {
				if (message.role === "toolResult" && message.toolCallId === toolCallId) {
					return toolResultText(message.content as { type: string; text?: string }[]);
				}
			}
		}
		return undefined;
	}

	/** Run the turn-boundary hooks the agent loop would run before the next request. */
	async function runTurnBoundary(): Promise<void> {
		// Re-apply the tiny window each time: the session refreshes the model from the
		// registry, which would otherwise restore the real context window.
		if (tinyWindow) session.model!.contextWindow = tinyWindow;
		const message = session.agent.state.messages[session.agent.state.messages.length - 1];
		await session.agent.prepareNextTurnWithContext?.({
			message: message as never,
			toolResults: [],
			context: {
				systemPrompt: session.agent.state.systemPrompt,
				messages: session.agent.state.messages,
				tools: session.agent.state.tools,
			},
			newMessages: [],
		});
	}

	it("spills a burst that exceeds the per-message budget", async () => {
		// Two 150K results in one turn: 300K against a 200K budget.
		appendTurn({
			userId: "first",
			results: [
				{ id: "burst1", chars: 150_000 },
				{ id: "burst2", chars: 150_000 },
			],
		});

		await runTurnBoundary();

		const spilled = projectedResultText("burst1");
		expect(spilled).toContain("<persisted-output>");
		expect(spilled).toContain("pi-tool-result-");
		expect(spilled!.length).toBeLessThan(5_000);
		// The sibling is untouched: dropping one result is enough to fit the budget.
		expect(projectedResultText("burst2")).toBe("x".repeat(150_000));
	});

	it("leaves a turn under budget untouched", async () => {
		appendTurn({ userId: "first", results: [{ id: "small", chars: 30_000 }] });

		await runTurnBoundary();

		expect(projectedResultText("small")).toBe("x".repeat(30_000));
	});

	it("drops stale results from the projection once the compaction threshold is crossed", async () => {
		// The window is small enough that one oversized result carries the projection
		// over the compaction threshold (window - reserveTokens), and the result is
		// large enough that a single eviction clears the 20K-token gate. It also
		// exceeds the per-message budget on its own, so layer 1 spills it first; the
		// assertion follows the collected form the session actually produces.
		tinyWindow = 25_000;
		settingsManager.applyOverrides({ compaction: { reserveTokens: 3_000, keepRecentTokens: 1 } });

		appendTurn({ userId: "first", results: [{ id: "stale", chars: 220_000 }] });
		appendTurn({ userId: "second", results: [{ id: "current", chars: 1_000 }] });

		await runTurnBoundary();

		// The oversized result is collected down to a preview with its file path; the
		// current turn's result is protected and left alone.
		expect(projectedResultText("stale")).toContain("<persisted-output>");
		expect(projectedResultText("current")).toBe("x".repeat(1_000));
	});

	it("leaves stale results alone while the context is under the threshold", async () => {
		tinyWindow = 1_000_000;
		appendTurn({ userId: "first", results: [{ id: "stale", chars: 20_000 }] });
		appendTurn({ userId: "second", results: [{ id: "current", chars: 1_000 }] });

		await runTurnBoundary();

		expect(projectedResultText("stale")).toBe("x".repeat(20_000));
	});

	it("clears a stale result to a marker when the projection is over threshold", async () => {
		// Each result is well under the per-message budget, so layer 1 stays out of
		// the way; the projected context alone crosses the threshold and the older
		// turn's result is emptied out rather than spilled or dropped.
		tinyWindow = 30_000;
		settingsManager.applyOverrides({ compaction: { reserveTokens: 5_000, keepRecentTokens: 1 } });

		appendTurn({ userId: "first", results: [{ id: "stale", chars: 90_000 }] });
		appendTurn({ userId: "second", results: [{ id: "current", chars: 30_000 }] });

		await runTurnBoundary();

		// The result block survives — dropping it would make the provider synthesize
		// an isError placeholder for the assistant's now-orphaned toolCall.
		expect(projectedResultText("stale")).toBe("[Old tool result content cleared]");
		expect(projectedResultText("current")).toBe("x".repeat(30_000));
		// The replacement is durable and append-only, and raw history still has the text.
		expect(sessionManager.getEntries().some((entry) => entry.type === "context_edit")).toBe(true);
	});

	it("never hands the provider an isError placeholder for a collected result", async () => {
		// The wire-level guarantee behind clearing-to-a-marker: an orphaned toolCall
		// makes transformMessages insert `isError: true, "No result provided"`, and
		// the model would read the collection as a tool failure.
		tinyWindow = 30_000;
		settingsManager.applyOverrides({ compaction: { reserveTokens: 5_000, keepRecentTokens: 1 } });

		appendTurn({ userId: "first", results: [{ id: "stale", chars: 90_000 }] });
		appendTurn({ userId: "second", results: [{ id: "current", chars: 30_000 }] });

		await runTurnBoundary();

		const projection = sessionManager.buildSessionProjection().messages;
		const wire = transformMessages(convertToLlm(projection), session.model!);
		const results = wire.filter((message) => message.role === "toolResult");
		const staleResult = results.find((message) => message.toolCallId === "stale");

		expect(staleResult).toBeDefined();
		expect(staleResult!.isError).toBe(false);
		expect(toolResultText(staleResult!.content as { type: string; text?: string }[])).toBe(
			"[Old tool result content cleared]",
		);
		// No synthesized placeholder anywhere in the request.
		expect(
			results.some(
				(message) =>
					message.isError &&
					toolResultText(message.content as { type: string; text?: string }[]).includes("No result provided"),
			),
		).toBe(false);
	});

	it("records the collection as an append-only edit, leaving raw history intact", async () => {
		tinyWindow = 25_000;
		settingsManager.applyOverrides({ compaction: { reserveTokens: 3_000, keepRecentTokens: 1 } });
		appendTurn({ userId: "first", results: [{ id: "stale", chars: 220_000 }] });
		appendTurn({ userId: "second", results: [{ id: "current", chars: 1_000 }] });

		await runTurnBoundary();

		const edits = sessionManager.getEntries().filter((entry) => entry.type === "context_edit");
		expect(edits.length).toBeGreaterThan(0);
		// The raw entry still carries the original text for /export, billing and search.
		const raw = sessionManager
			.getEntries()
			.find(
				(entry) =>
					entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "stale",
			);
		expect(raw).toBeDefined();
		expect(toolResultText((raw as { message: { content: { type: string; text?: string }[] } }).message.content)).toBe(
			"x".repeat(220_000),
		);
	});

	it("does not consult the eviction bridge where the built-in policy chose nothing", async () => {
		// The bridge is a brake on victims the built-in policy already picked, and
		// its contract says so: it is not consulted when the policy decided not to
		// run. A burst still runs the pass (layer 1 fires), which is what makes this
		// the interesting shape — the pass runs, but there is no victim list to
		// narrow, so the extension must not see an empty consultation either.
		const selectStaleResults = vi.fn(() => undefined);
		const bridge = { selectStaleResults };
		registerToolResultGcBridge(bridge);
		try {
			appendTurn({
				userId: "first",
				results: [
					{ id: "burst1", chars: 150_000 },
					{ id: "burst2", chars: 150_000 },
				],
			});

			await runTurnBoundary();

			expect(projectedResultText("burst1")).toContain("<persisted-output>");
			expect(selectStaleResults).not.toHaveBeenCalled();
		} finally {
			unregisterToolResultGcBridge(bridge);
		}
	});

	it("lets a registered bridge narrow the victim list when there is one", async () => {
		const selectStaleResults = vi.fn(() => ({ clear: [] }));
		const bridge = { selectStaleResults };
		registerToolResultGcBridge(bridge);
		try {
			tinyWindow = 30_000;
			settingsManager.applyOverrides({ compaction: { reserveTokens: 5_000, keepRecentTokens: 1 } });
			appendTurn({ userId: "first", results: [{ id: "stale", chars: 90_000 }] });
			appendTurn({ userId: "second", results: [{ id: "current", chars: 30_000 }] });

			await runTurnBoundary();

			// Consulted with the built-in victims, and its veto is what the session
			// applies: the result keeps its text.
			expect(selectStaleResults).toHaveBeenCalled();
			expect(projectedResultText("stale")).toBe("x".repeat(90_000));
		} finally {
			unregisterToolResultGcBridge(bridge);
		}
	});

	it("does not also run a full compaction after a collection brought the context back", async () => {
		// Both gates must answer the threshold question with the same estimate. The
		// cheap one anchors on the newest provider usage, and the collection pass
		// just invalidated that usage by shrinking the context — so without the
		// projection check the boundary reads HIGH, the collection pass is undone by
		// its own trigger, and the user pays an LLM summary plus a cache break for a
		// context that is already small.
		tinyWindow = 30_000;
		settingsManager.applyOverrides({ compaction: { reserveTokens: 5_000, keepRecentTokens: 1 } });

		appendTurn({ userId: "first", results: [{ id: "stale", chars: 90_000 }] });
		appendTurn({ userId: "second", results: [{ id: "current", chars: 30_000 }] });

		await runTurnBoundary();

		// The collection happened...
		expect(projectedResultText("stale")).toBe("[Old tool result content cleared]");
		// ...and no summary was requested on the strength of the pre-collection size.
		expect(streamCalls).toBe(0);
		expect(sessionManager.getEntries().some((entry) => entry.type === "compaction")).toBe(false);
	});

	it("does not project the session at a boundary that cannot collect anything", async () => {
		// Projecting is the expensive part of the boundary, and most boundaries have
		// nothing to collect: no wire message over its own budget and a context under
		// the threshold. Both are answerable from the message list.
		tinyWindow = 1_000_000;
		appendTurn({ userId: "first", results: [{ id: "small", chars: 30_000 }] });

		const spy = vi.spyOn(sessionManager, "buildSessionProjection");
		await runTurnBoundary();

		expect(spy).not.toHaveBeenCalled();
		expect(projectedResultText("small")).toBe("x".repeat(30_000));
	});

	it("projects once per pass that collects something", async () => {
		// The pass rebuilds the projection to see its own edit, and reuses that
		// rebuild for the next decision instead of building a second one.
		appendTurn({
			userId: "first",
			results: [
				{ id: "burst1", chars: 150_000 },
				{ id: "burst2", chars: 150_000 },
			],
		});

		const projections = vi.spyOn(sessionManager, "buildSessionProjection");
		const contextRebuilds = vi.spyOn(sessionManager, "buildSessionContext");
		await runTurnBoundary();

		// One projection to decide, one to see the pass's own edit. The refresh must
		// not go through buildSessionContext: that builds a SECOND projection of the
		// same session internally (session-manager.ts, buildSessionContext →
		// buildSessionProjection), which is what made every collecting pass cost two
		// full projections.
		expect(projections).toHaveBeenCalledTimes(2);
		expect(contextRebuilds).not.toHaveBeenCalled();
	});

	it("is idempotent across turn boundaries", async () => {
		tinyWindow = 25_000;
		settingsManager.applyOverrides({ compaction: { reserveTokens: 3_000, keepRecentTokens: 1 } });
		appendTurn({ userId: "first", results: [{ id: "stale", chars: 220_000 }] });
		appendTurn({ userId: "second", results: [{ id: "current", chars: 1_000 }] });

		await runTurnBoundary();
		const editCountAfterFirst = sessionManager.getEntries().filter((e) => e.type === "context_edit").length;

		await runTurnBoundary();

		// The second pass sees the collected projection, so it proposes nothing new:
		// the entry is already reduced to a preview whose content is on disk.
		expect(sessionManager.getEntries().filter((e) => e.type === "context_edit").length).toBe(editCountAfterFirst);
		expect(projectedResultText("stale")).toContain("<persisted-output>");
	});

	it("keeps its spilled files across a session dispose, and drops them at quit", async () => {
		appendTurn({
			userId: "first",
			results: [
				{ id: "burst1", chars: 150_000 },
				{ id: "burst2", chars: 150_000 },
			],
		});

		await runTurnBoundary();

		// The replacement carries the path the model reads back.
		const spilled = projectedResultText("burst1")!;
		const filepath = /Full output saved to: (\S+)/.exec(spilled)?.[1];
		expect(filepath).toBeDefined();
		expect(existsSync(filepath!)).toBe(true);

		// dispose() also runs for /fork, /new and /resume, and the replacement
		// session inherits history that names this path — so it must survive.
		session.dispose();
		expect(existsSync(filepath!)).toBe(true);

		// Only the end-of-runtime cleanup removes it (AgentSessionRuntime.dispose).
		await removeSessionTempFiles(sessionManager.getSessionId());
		expect(existsSync(filepath!)).toBe(false);
	});
});
