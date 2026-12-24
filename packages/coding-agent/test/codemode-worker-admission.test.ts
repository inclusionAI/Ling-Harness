import { Worker } from "node:worker_threads";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "../src/core/extensions/index.ts";
import { executeCodemode } from "../src/extensions/codemode/execute.ts";
import type { CodemodeToolDetails } from "../src/extensions/codemode/tool.ts";

/**
 * Upstream 3daa20280: fresh sandboxes share one process-global worker budget, and a slot stays
 * occupied until the worker actually exits, not when its script settles.
 */
const terminate = Worker.prototype.terminate;
const terminations = new Map<Worker, (code: number) => void>();

beforeEach(() => {
	vi.spyOn(Worker.prototype, "terminate").mockImplementation(function (this: Worker) {
		this.ref();
		return new Promise<number>((resolve) => {
			terminations.set(this, resolve);
		});
	});
});

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(
		[...terminations].map(async ([worker, resolve]) => {
			resolve(await terminate.call(worker));
		}),
	);
	terminations.clear();
});

const ctx = {
	sessionManager: { getBranch: () => [] },
	tools: [],
	executeTool: async () => {
		throw new Error("no nested tools in this test");
	},
} as unknown as ExtensionContext;

const run = (code: string, signal?: AbortSignal) =>
	executeCodemode("worker-admission", { code }, signal, undefined, ctx);

function textOf(result: AgentToolResult<CodemodeToolDetails | undefined>): string {
	return result.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

describe("codemode worker admission", () => {
	it.each(["timeout", "abort", "success"] as const)(
		"bounds surviving workers after %s",
		async (how) => {
			const once = vi.spyOn(Worker.prototype, "once");
			for (let i = 0; i < 2; i++) {
				const controller = new AbortController();
				const exitListenersBefore = once.mock.calls.filter(([event]) => event === "exit").length;
				const pending = run(
					how === "timeout"
						? '// @options: {"timeout_ms": 200}\nwhile (true) {}'
						: how === "abort"
							? "while (true) {}"
							: "return 1",
					controller.signal,
				);
				if (how === "abort") {
					await vi.waitFor(() =>
						expect(once.mock.calls.filter(([event]) => event === "exit").length).toBeGreaterThan(
							exitListenersBefore,
						),
					);
					controller.abort();
				}
				const result = await pending;
				const text = textOf(result);
				if (how === "success") {
					expect(text).toContain("Script completed");
				} else {
					expect(text).toContain(how === "timeout" ? "Script timed out:" : "Script aborted:");
				}
				expect(terminations.size).toBe(i + 1);
			}

			// Both slots are still occupied by workers whose terminate() has not completed.
			const blocked = await run("return 3");
			expect(textOf(blocked)).toContain(
				"Codemode worker limit reached (2 workers are still running or shutting down)",
			);
			expect(blocked.details?.calls).toEqual([]);
		},
		30_000,
	);
});
