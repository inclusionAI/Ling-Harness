import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { describe, expect, test, vi } from "vitest";
import type { ExtensionContext } from "../src/core/extensions/index.ts";
import { executeCodemode } from "../src/extensions/codemode/execute.ts";
import {
	CODEMODE_STORE_ENTRY_TYPE,
	type CodemodeToolDetails,
	createCodemodeDescription,
	createCodemodeToolDefinition,
	MAX_RECORDED_CALLS,
} from "../src/extensions/codemode/tool.ts";

const CALLABLE = ["Read", "grep", "find", "ls", "Bash", "Edit", "Write"];

/** A minimal callable tool, as `ctx.tools` supplies them. */
function toolStub(name: string, description = `The ${name} tool.`): AgentTool {
	return {
		name,
		label: name,
		description,
		parameters: Type.Unsafe({ type: "object", properties: {} }),
		execute: async () => ({ content: [{ type: "text", text: `${name}: ok` }], details: undefined }),
	};
}

/** Estimated tokens one tool section costs, the unit `inlineBudget` is measured in. */
function sectionCost(tool: AgentTool): number {
	return Math.ceil((createCodemodeDescription([tool]).length - createCodemodeDescription([]).length) / 4);
}

interface NestedCall {
	name: string;
	args: unknown;
	toolCallId: string | undefined;
}

/**
 * A context stub whose `tools`/`executeTool` behave like the session's: unknown tools throw, the
 * callable tools return their text result, the missing-file `Read` returns an error result, and
 * `Bash slow` never settles.
 */
function createContext(options: { branch?: Record<string, unknown>[]; files?: Record<string, string> }): {
	ctx: ExtensionContext;
	calls: NestedCall[];
} {
	const calls: NestedCall[] = [];
	const callable = new Set(CALLABLE);
	const files = options.files ?? { "a.txt": "alpha", "b.txt": "bravo" };
	const ok = (name: string, args: unknown, text: string, durationMs: number) => ({
		toolCall: { id: "nested", name, arguments: args as Record<string, unknown> },
		result: { content: [{ type: "text", text }], details: undefined },
		isError: false,
		durationMs,
	});
	const ctx = {
		sessionManager: {
			getBranch: () => options.branch ?? [],
		},
		tools: CALLABLE.map((name) => toolStub(name)),
		executeTool: async (name: string, args: unknown, callOptions?: { toolCallId?: string }) => {
			calls.push({ name, args, toolCallId: callOptions?.toolCallId });
			if (!callable.has(name)) throw new Error(`Tool "${name}" not found`);
			if (name === "Bash") {
				const command = (args as { command?: string }).command ?? "";
				if (command.includes("slow")) {
					await new Promise((resolve) => setTimeout(resolve, 30_000));
				}
				return ok(name, args, `bash: ${command}`, 1);
			}
			if (name === "Read") {
				const path = (args as { path?: string }).path ?? "";
				if (!(path in files)) throw new Error(`ENOENT: ${path}`);
				return ok(name, args, files[path]!, 2);
			}
			return ok(name, args, `${name}: ok`, 1);
		},
	} as unknown as ExtensionContext;
	return { ctx, calls };
}

function textOf(result: AgentToolResult<CodemodeToolDetails | undefined>): string {
	return result.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

describe("codemode tool", () => {
	test("registers a codemode tool whose description lists only the given callable tools", () => {
		const definition = createCodemodeToolDefinition();
		expect(definition.name).toBe("codemode");
		expect(definition.exposure).toBe("model-only");
		expect(definition.defaultActive).toBe(false);
		// Without a loadout there is nothing to list; the description is filled on activation.
		expect(definition.description).toContain("Run JavaScript that calls other tools");
		expect(definition.description).not.toContain("declare const tools");

		const description = createCodemodeDescription([toolStub("Read"), toolStub("Edit")]);
		expect(description).toContain("### `Read`");
		expect(description).toContain("### `Edit`");
		expect(description).toContain("declare const tools");
		expect(description).not.toContain("`Bash`");
		expect(description).not.toContain("codemode(");
	});

	test("never lists a deferred tool but keeps it callable", () => {
		const description = createCodemodeDescription([toolStub("Read"), toolStub("search_docs")], {
			deferred: new Set(["search_docs"]),
		});
		expect(description).toContain("### `Read`");
		expect(description).not.toContain("search_docs");
	});

	test("lists every callable tool when no inline budget is set", () => {
		const names = [
			"Read",
			"Bash",
			"Edit",
			"Write",
			"AuditSpec",
			"Agent",
			"TaskCreate",
			"TaskGet",
			"TaskUpdate",
			"TaskList",
			"BashBgStatus",
			"BashBgStop",
			"MessageAgent",
			"SubagentList",
			"TaskStop",
		];
		const description = createCodemodeDescription(names.map((name) => toolStub(name)));
		for (const name of names) expect(description).toContain(`### \`${name}\``);
		// Nothing is omitted, so the notice that sends the model looking is absent.
		expect(description).not.toContain("omitted from this list");
	});

	test("drops tool sections that do not fit the inline budget and names what it left out", () => {
		const description = createCodemodeDescription([toolStub("zz_one"), toolStub("zz_two")], { inlineBudget: 0 });
		expect(description).toContain("Nested tools:");
		expect(description).not.toContain("### `zz_one`");
		expect(description).toContain("2 tools omitted from this list: zz_one, zz_two.");
	});

	test("lists the core built-ins whatever the budget leaves", () => {
		const core = ["Read", "Bash", "Edit", "Write"].map((name) => toolStub(name));
		const fillers = Array.from({ length: 10 }, (_, index) => toolStub(`zz${index}`, "z"));
		const description = createCodemodeDescription([...core, ...fillers], { inlineBudget: 0 });
		for (const tool of core) expect(description).toContain(`### \`${tool.name}\``);
		expect(description).not.toContain("### `zz0`");
	});

	test("round-robins across namespaces so a crowded one cannot fill the budget", () => {
		const crowded = Array.from({ length: 10 }, (_, index) => toolStub(`mcp__a__tool${index}`, "z"));
		const other = toolStub("mcp__b__tool", "y".repeat(400));
		const description = createCodemodeDescription([...crowded, other], {
			inlineBudget: sectionCost(other) + sectionCost(crowded[0]!),
		});
		expect(description).toContain("### `mcp__b__tool`");
	});

	test("runs a script that calls tools in parallel and reports the value and output", async () => {
		const { ctx, calls } = createContext({});
		const updates: CodemodeToolDetails[] = [];
		const result = await executeCodemode(
			"call-1",
			{
				code: `const [a, b] = await Promise.all([tools.Read({ path: "a.txt" }), tools.Read({ path: "b.txt" })]);
text(a + "+" + b);
return a.length + b.length;`,
			},
			undefined,
			(update) => {
				if (update.details) updates.push(update.details);
			},
			ctx,
		);
		expect(textOf(result)).toContain("Script completed");
		expect(textOf(result)).toContain("alpha+bravo");
		expect(calls.map((call) => call.name)).toEqual(["Read", "Read"]);
		expect(calls[0]!.toolCallId).toBe("call-1/1");
		expect(calls[1]!.toolCallId).toBe("call-1/2");
		expect(result.details?.calls).toMatchObject([
			{ id: "call-1/1", name: "Read", status: "ok", durationMs: 2 },
			{ id: "call-1/2", name: "Read", status: "ok", durationMs: 2 },
		]);
		expect(result.details?.callsTruncated).toBeUndefined();
		expect(result.details?.summary).toEqual({ status: "ok", nestedCalls: 2, nestedDurationMs: 4 });
		// The row sees the running call before the script finishes.
		expect(updates.some((details) => details.calls.some((call) => call.status === "running"))).toBe(true);
	});

	test("rejects a nested call inside the script and records the error", async () => {
		const { ctx } = createContext({});
		const result = await executeCodemode(
			"call-2",
			{
				code: `try { await tools.Read({ path: "missing.txt" }); } catch (error) { text("caught: " + error.message); }
return "done";`,
			},
			undefined,
			undefined,
			ctx,
		);
		const text = textOf(result);
		expect(text).toContain("Script completed");
		expect(text).toContain("caught: ENOENT: missing.txt");
		expect(result.details?.calls).toMatchObject([{ name: "Read", status: "error" }]);
	});

	test("keeps a tool that is not callable unreachable", async () => {
		const { ctx } = createContext({});
		const result = await executeCodemode(
			"call-3",
			{ code: `return await tools.NotATool({ file_path: "a.txt" });` },
			undefined,
			undefined,
			ctx,
		);
		const text = textOf(result);
		expect(text).toContain("Script failed");
		expect(text).toMatch(/NotATool/);
		expect(result.details?.calls).toEqual([]);
		expect(result.isError).toBe(true);
	});

	test("calls Edit from a script like any other callable tool", async () => {
		const { ctx, calls } = createContext({});
		const result = await executeCodemode(
			"call-3b",
			{ code: `return await tools.Edit({ file_path: "a.txt" });` },
			undefined,
			undefined,
			ctx,
		);
		expect(textOf(result)).toContain("Script completed");
		expect(calls.map((call) => call.name)).toEqual(["Edit"]);
		expect(result.isError).toBeUndefined();
	});

	test("rejects an empty searchTools query like tool_search does", async () => {
		const { ctx } = createContext({});
		const result = await executeCodemode(
			"call-3d",
			{ code: `try { await searchTools("  "); } catch (error) { return "caught: " + error.message; }` },
			undefined,
			undefined,
			ctx,
		);
		expect(textOf(result)).toContain("caught: query must not be empty");
	});

	test("finds a tool the description left out through searchTools", async () => {
		const { ctx } = createContext({});
		const result = await executeCodemode(
			"call-3c",
			{
				code: `const hits = await searchTools("find files by pattern"); return hits.map((hit) => hit.name).join(",");`,
			},
			undefined,
			undefined,
			ctx,
		);
		const text = textOf(result);
		expect(text).toContain("Script completed");
		expect(text).toContain("find");
		expect(result.details?.calls).toEqual([]);
	});

	test("a failed script returns its partial output", async () => {
		const { ctx } = createContext({});
		const result = await executeCodemode(
			"call-4",
			{ code: `text("before"); await tools.Read({ path: "a.txt" }); throw new Error("boom");` },
			undefined,
			undefined,
			ctx,
		);
		const text = textOf(result);
		expect(text).toContain("Script failed");
		expect(text).toContain("before");
		expect(text).toContain("boom");
		expect(result.isError).toBe(true);
		expect(result.details?.calls).toMatchObject([{ name: "Read", status: "ok" }]);
	});

	test("persists store() writes and reads them from the branch", async () => {
		const appended: { customType: string; data: unknown }[] = [];
		const { ctx } = createContext({
			branch: [{ type: "custom", customType: CODEMODE_STORE_ENTRY_TYPE, data: { set: { runs: 2 }, delete: [] } }],
		});
		const result = await executeCodemode(
			"call-5",
			{ code: `store("runs", (load("runs") ?? 0) + 1); return load("runs");` },
			undefined,
			undefined,
			ctx,
			{ appendEntry: (customType, data) => appended.push({ customType, data }) },
		);
		expect(textOf(result)).toContain("3");
		expect(appended).toEqual([{ customType: CODEMODE_STORE_ENTRY_TYPE, data: { set: { runs: 3 }, delete: [] } }]);
	});

	test("honors the @options timeout and reports the deadline as a failure", async () => {
		const { ctx } = createContext({});
		const result = await executeCodemode(
			"call-6",
			{
				code: `// @options: {"timeout_ms": 200}
await tools.Bash({ command: "slow" });
return "never";`,
			},
			undefined,
			undefined,
			ctx,
		);
		expect(textOf(result)).toContain("Script timed out");
		// The failure says how to budget a nested call that legitimately needs longer.
		expect(textOf(result)).toContain('// @options: {"timeout_ms": 1800000}');
		expect(result.details?.calls).toMatchObject([{ name: "Bash", status: "cancelled" }]);
		// The summary names the deadline without the model having to parse the result text.
		expect(result.details?.summary).toMatchObject({ status: "timeout", nestedCalls: 1 });
	}, 30_000);

	test("aborts a running script through the caller's signal", async () => {
		const { ctx, calls } = createContext({});
		const controller = new AbortController();
		const promise = executeCodemode(
			"call-7",
			{ code: `await tools.Bash({ command: "slow" });` },
			controller.signal,
			undefined,
			ctx,
		);
		// Abort once the nested call is running, not while the worker is still starting.
		while (calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
		controller.abort(new Error("stop"));
		const result = await promise;
		expect(textOf(result)).toContain("Script aborted");
		expect(result.details?.calls).toMatchObject([{ name: "Bash", status: "cancelled" }]);
	}, 30_000);

	test("caps runaway output instead of growing host memory", async () => {
		const { ctx } = createContext({});
		const result = await executeCodemode(
			"call-8",
			{ code: `for (let i = 0; i < 200000; i++) text("x".repeat(200));` },
			undefined,
			undefined,
			ctx,
		);
		expect(textOf(result)).toContain("Script failed");
	}, 30_000);

	test("bounds the recorded nested calls", async () => {
		const { ctx } = createContext({});
		const result = await executeCodemode(
			"call-10",
			{ code: `for (let i = 0; i < ${MAX_RECORDED_CALLS + 44}; i++) await tools.Read({ path: "a.txt" });` },
			undefined,
			undefined,
			ctx,
		);
		expect(textOf(result)).toContain("Script completed");
		expect(result.details?.calls).toHaveLength(MAX_RECORDED_CALLS);
		expect(result.details?.calls.at(-1)?.id).toBe(`call-10/${MAX_RECORDED_CALLS}`);
		expect(result.details?.callsTruncated).toBe(true);
		// The summary counts every call, not just the recorded ones.
		expect(result.details?.summary?.nestedCalls).toBe(MAX_RECORDED_CALLS + 44);
	});

	test("publishes the running script through onUpdate", async () => {
		const { ctx } = createContext({});
		const onUpdate = vi.fn();
		const result = await executeCodemode("call-9", { code: `return 1` }, undefined, onUpdate, ctx);
		expect(textOf(result)).toContain("Script completed");
		expect(onUpdate).toHaveBeenCalled();
	});
});
