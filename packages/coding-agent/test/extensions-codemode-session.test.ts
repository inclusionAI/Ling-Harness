import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { InlineExtension } from "../src/core/extensions/types.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createCodemodeExtension } from "../src/extensions/codemode/index.ts";
import { createToolSearchExtension } from "../src/extensions/tool-search/index.ts";
import { hasRipgrep } from "./tools-availability.ts";

/**
 * The codemode tool is a built-in extension that registers an inactive tool. These tests cover the
 * wiring: registration, `defaultTools`/`--tools` activation, and that nested calls run through the
 * session's tool pipeline (the real `ctx.executeTool`, including the `tool_call` hook).
 */
describe("codemode session wiring", () => {
	let tempDir: string;
	let agentDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-codemode-session-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(tempDir, "agent");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(tempDir, "notes.txt"), "codemode notes\n");
	});

	afterEach(() => {
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	async function createSession(
		options: { defaultTools?: string[]; tools?: string[]; extensions?: InlineExtension[] } = {},
	) {
		const settingsManager = SettingsManager.inMemory(
			options.defaultTools ? { defaultTools: options.defaultTools } : {},
		);
		const resourceLoader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir,
			settingsManager,
			extensionFactories: [
				{ name: "codemode", factory: createCodemodeExtension(), hidden: true },
				{ name: "tool-search", factory: createToolSearchExtension(), hidden: true },
				...(options.extensions ?? []),
			],
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir,
			model: getModel("anthropic", "claude-sonnet-4-5")!,
			settingsManager,
			sessionManager: SessionManager.inMemory(tempDir),
			resourceLoader,
			tools: options.tools,
		});
		return session;
	}

	function getCodemodeDefinition(session: Awaited<ReturnType<typeof createSession>>) {
		return (
			session as unknown as {
				getToolDefinition(name: string): { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
			}
		).getToolDefinition("codemode");
	}

	function textOf(result: unknown): string {
		const content = (result as { content: { type: string; text?: string }[] }).content;
		return content
			.filter((block): block is { type: "text"; text: string } => block.type === "text")
			.map((block) => block.text)
			.join("\n");
	}

	it("registers codemode inactive by default", async () => {
		const session = await createSession();
		expect(session.getAllTools().map((tool) => tool.name)).toContain("codemode");
		expect(session.getActiveToolNames()).not.toContain("codemode");
		// The default active set is unchanged (grep/find/ls are available but not active).
		expect(session.getActiveToolNames()).toEqual(["Read", "Bash", "Edit", "Write"]);
		session.dispose();
	});

	it("activates codemode when defaultTools adds it", async () => {
		const session = await createSession({ defaultTools: ["+codemode"] });
		expect(session.getActiveToolNames()).toContain("codemode");
		session.dispose();
	});

	it("activates codemode when --tools adds it", async () => {
		const session = await createSession({ tools: ["+codemode"] });
		expect(session.getActiveToolNames()).toContain("codemode");
		expect(session.getActiveToolNames()).toContain("Read");
		session.dispose();
	});

	it.skipIf(!hasRipgrep)("reaches an allowed tool that was activated beyond the defaults", async () => {
		const session = await createSession({ tools: ["+codemode", "+grep"] });
		try {
			const result = await getCodemodeDefinition(session)!.execute(
				"codemode-grep",
				{ code: `const matches = await tools.grep({ pattern: "codemode" }); return typeof matches;` },
				undefined,
				undefined,
				session.extensionRunner.createContext(),
			);
			expect(textOf(result)).toContain("Script completed");
			expect((result as { details: { calls: unknown[] } }).details.calls).toMatchObject([
				{ name: "grep", status: "ok" },
			]);
		} finally {
			session.dispose();
		}
	});

	it("runs a nested call through the session pipeline", async () => {
		const session = await createSession({ tools: ["+codemode"] });
		try {
			const result = await getCodemodeDefinition(session)!.execute(
				"codemode-1",
				{ code: `const notes = await tools.Read({ file_path: "notes.txt" }); return notes.length > 0;` },
				undefined,
				undefined,
				session.extensionRunner.createContext(),
			);
			expect(textOf(result)).toContain("Script completed");
			expect((result as { details: { calls: unknown[] } }).details.calls).toMatchObject([
				{ name: "Read", status: "ok" },
			]);
		} finally {
			session.dispose();
		}
	});

	it("applies the tool_call hook to nested calls", async () => {
		const blockingExtension: InlineExtension = {
			name: "block-read",
			hidden: true,
			factory: (pi) => {
				pi.on("tool_call", async (event) =>
					event.toolName === "Read" ? { block: true, reason: "blocked by test" } : undefined,
				);
			},
		};
		const session = await createSession({ tools: ["+codemode"], extensions: [blockingExtension] });
		try {
			const result = await getCodemodeDefinition(session)!.execute(
				"codemode-2",
				{
					code: `try { await tools.Read({ file_path: "notes.txt" }); } catch (error) { text("caught: " + error.message); }`,
				},
				undefined,
				undefined,
				session.extensionRunner.createContext(),
			);
			expect(textOf(result)).toContain("caught: blocked by test");
			expect((result as { details: { calls: unknown[] } }).details.calls).toMatchObject([
				{ name: "Read", status: "error" },
			]);
		} finally {
			session.dispose();
		}
	});

	it("persists store() writes across codemode calls through the session branch", async () => {
		const session = await createSession({ tools: ["+codemode"] });
		try {
			const first = await getCodemodeDefinition(session)!.execute(
				"store-1",
				{ code: `store("runs", (load("runs") ?? 0) + 1); return load("runs");` },
				undefined,
				undefined,
				session.extensionRunner.createContext(),
			);
			expect(textOf(first)).toContain("1");

			const second = await getCodemodeDefinition(session)!.execute(
				"store-2",
				{ code: `return load("runs");` },
				undefined,
				undefined,
				session.extensionRunner.createContext(),
			);
			expect(textOf(second)).toContain("1");

			const entries = session.sessionManager
				.getBranch()
				.filter((entry) => entry.type === "custom" && entry.customType === "codemode-store");
			expect(entries).toHaveLength(1);
		} finally {
			session.dispose();
		}
	});

	it("resolves nested tool names case-insensitively", async () => {
		const session = await createSession({ tools: ["+codemode"] });
		try {
			const outcome = await session.extensionRunner.createContext().executeTool("read", {
				file_path: "notes.txt",
			});
			expect(outcome.isError).toBe(false);
			expect(textOf(outcome.result)).toContain("codemode notes");
		} finally {
			session.dispose();
		}
	});

	it("edits a file from a script", async () => {
		const session = await createSession({ tools: ["+codemode"] });
		try {
			const result = await getCodemodeDefinition(session)!.execute(
				"edit-1",
				{
					code: `const outcome = await tools.Edit({ file_path: "notes.txt", old_string: "codemode notes", new_string: "edited notes" }); return outcome;`,
				},
				undefined,
				undefined,
				session.extensionRunner.createContext(),
			);
			expect(textOf(result)).toContain("Script completed");
			expect((result as { details: { calls: unknown[] } }).details.calls).toMatchObject([
				{ name: "Edit", status: "ok" },
			]);
			expect(readFileSync(join(tempDir, "notes.txt"), "utf8")).toContain("edited notes");
		} finally {
			session.dispose();
		}
	});

	it("declares only the callable tools in the codemode description", async () => {
		const session = await createSession({ defaultTools: ["+codemode"] });
		try {
			const declared = session.agent.state.tools;
			const codemode = declared.find((tool) => tool.name === "codemode");
			expect(codemode).toBeDefined();
			// grep/find/ls exist but are not active, so they are not callable and must not be listed.
			expect(codemode!.description).not.toContain("grep");
			expect(codemode!.description).not.toContain("`find`");
			expect(codemode!.description).not.toContain("`ls`");
			// The active direct tools are annotated instead of listed.
			expect(declared.find((tool) => tool.name === "Read")!.description).toContain(
				"Codemode: `tools.Read(args)` resolves to a string.",
			);
			expect(declared.find((tool) => tool.name === "Edit")!.description).toContain("Codemode: `tools.Edit(args)`");
		} finally {
			session.dispose();
		}
	});

	it("lists and calls an activated grep", async () => {
		const session = await createSession({ defaultTools: ["+codemode", "+grep"] });
		try {
			const declared = session.agent.state.tools;
			// grep is direct and active: it is annotated, not repeated in the codemode description.
			expect(declared.find((tool) => tool.name === "grep")!.description).toContain("Codemode: `tools.grep(args)`");
			expect(declared.find((tool) => tool.name === "codemode")!.description).not.toContain("`grep`");
		} finally {
			session.dispose();
		}
	});

	it("hides direct declarations in codemode.mode=only and lists them in codemode", async () => {
		const settingsManager = SettingsManager.inMemory({ defaultTools: ["+codemode"], codemode: { mode: "only" } });
		const resourceLoader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir,
			settingsManager,
			extensionFactories: [{ name: "codemode", factory: createCodemodeExtension(), hidden: true }],
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir,
			model: getModel("anthropic", "claude-sonnet-4-5")!,
			settingsManager,
			sessionManager: SessionManager.inMemory(tempDir),
			resourceLoader,
		});
		try {
			const declaredNames = session.agent.state.tools.map((tool) => tool.name);
			expect(declaredNames).toEqual(["codemode"]);
			// The hidden direct tools stay active and callable.
			expect(session.getActiveToolNames()).toContain("Read");
			expect(session.agent.state.tools[0]!.description).toContain("### `Read`");
			const result = await getCodemodeDefinition(session)!.execute(
				"only-1",
				{ code: `return await tools.Read({ file_path: "notes.txt" });` },
				undefined,
				undefined,
				session.extensionRunner.createContext(),
			);
			expect(textOf(result)).toContain("Script completed");
		} finally {
			session.dispose();
		}
	});

	it("keeps a deferred tool callable without listing it, and loads it through tool_search", async () => {
		const deferredExtension: InlineExtension = {
			name: "deferred-docs",
			hidden: true,
			factory: (pi) => {
				pi.registerTool({
					name: "docs_search",
					label: "docs_search",
					description: "Search the internal documentation.",
					parameters: { type: "object", properties: { query: { type: "string" } } },
					exposure: "deferred",
					execute: async () => ({ content: [{ type: "text", text: "docs result" }], details: undefined }),
				});
			},
		};
		const session = await createSession({
			defaultTools: ["+codemode", "+tool_search"],
			extensions: [deferredExtension],
		});
		try {
			const sessions = session as unknown as {
				getToolDefinition(name: string): { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
			};
			// Callable from a script although it was never activated...
			const listed = session.agent.state.tools.find((tool) => tool.name === "codemode")!.description;
			expect(listed).not.toContain("docs_search");
			const result = await getCodemodeDefinition(session)!.execute(
				"deferred-1",
				{ code: `return await tools.docs_search({ query: "x" });` },
				undefined,
				undefined,
				session.extensionRunner.createContext(),
			);
			expect(textOf(result)).toContain("docs result");
			// ...and loadable into the declared set by tool_search.
			expect(session.getActiveToolNames()).not.toContain("docs_search");
			const search = await sessions
				.getToolDefinition("tool_search")!
				.execute(
					"search-1",
					{ query: "documentation search" },
					undefined,
					undefined,
					session.extensionRunner.createContext(),
				);
			expect(textOf(search)).toContain("docs_search");
			expect(session.getActiveToolNames()).toContain("docs_search");
		} finally {
			session.dispose();
		}
	});

	it("rejects a nested call once the caller's signal is aborted", async () => {
		const session = await createSession({ tools: ["+codemode"] });
		try {
			const controller = new AbortController();
			controller.abort();
			const outcome = await session.extensionRunner
				.createContext()
				.executeTool("Read", { file_path: "notes.txt" }, { signal: controller.signal });
			expect(outcome.isError).toBe(true);
			expect(textOf(outcome.result)).toBe("Operation aborted");
		} finally {
			session.dispose();
		}
	});
});
