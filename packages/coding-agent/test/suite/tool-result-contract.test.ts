import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { InlineExtension, ToolResultEventResult } from "../../src/core/extensions/types.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { createHarness, type Harness } from "./harness.ts";

/**
 * The tool result contract end to end: `isError` reported by a returned result, `structuredContent`
 * preserved/replaced/dropped across `tool_result` handlers, and what a codemode script sees for
 * each shape. These are the paths a `ctx.executeTool()` caller and a script depend on.
 */
describe("tool result contract", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	const structuredSchema = Type.Object({ code: Type.String() });

	function extensions(hook: () => ToolResultEventResult | undefined): InlineExtension[] {
		return [
			{
				name: "contract-tools",
				hidden: true,
				factory: (pi) => {
					pi.registerTool({
						name: "structured_ok",
						label: "structured_ok",
						description: "Succeeds with structured content.",
						parameters: Type.Object({}),
						outputSchema: structuredSchema,
						execute: async () => ({
							content: [{ type: "text", text: "ok" }],
							details: undefined,
							structuredContent: { code: "OK" },
						}),
					});
					pi.registerTool({
						name: "structured_fail",
						label: "structured_fail",
						description: "Fails with structured content.",
						parameters: Type.Object({}),
						outputSchema: structuredSchema,
						execute: async () => ({
							content: [{ type: "text", text: "failed: bad input" }],
							details: undefined,
							structuredContent: { code: "BAD" },
							isError: true,
						}),
					});
					pi.registerTool({
						name: "plain_fail",
						label: "plain_fail",
						description: "Fails without structured content.",
						parameters: Type.Object({}),
						execute: async () => ({
							content: [{ type: "text", text: "plain failure" }],
							details: undefined,
							isError: true,
						}),
					});
					pi.on("tool_result", async () => hook());
				},
			},
		];
	}

	async function createSession(hook: () => ToolResultEventResult | undefined, withCodemode = false) {
		const harness = await createHarness({
			extensionFactories: [
				...extensions(hook),
				...(withCodemode ? [{ name: "codemode", factory: createCodemodeExtension(), hidden: true }] : []),
			],
			initialActiveToolNames: withCodemode
				? ["structured_ok", "structured_fail", "plain_fail", "codemode"]
				: ["structured_ok", "structured_fail", "plain_fail"],
		});
		harnesses.push(harness);
		return harness;
	}

	it("reports a returned isError as an error and keeps the structured content", async () => {
		const harness = await createSession(() => undefined);
		const ctx = harness.session.extensionRunner.createContext();
		const ok = await ctx.executeTool("structured_ok", {});
		expect(ok.isError).toBe(false);
		expect(ok.result.structuredContent).toEqual({ code: "OK" });

		const failed = await ctx.executeTool("structured_fail", {});
		expect(failed.isError).toBe(true);
		expect(failed.result.structuredContent).toEqual({ code: "BAD" });

		const plain = await ctx.executeTool("plain_fail", {});
		expect(plain.isError).toBe(true);
		expect(plain.result.structuredContent).toBeUndefined();
	});

	it("keeps structured content when a handler changes other fields only", async () => {
		const harness = await createSession(() => ({ details: { audited: true } }));
		const outcome = await harness.session.extensionRunner.createContext().executeTool("structured_ok", {});
		expect(outcome.result.details).toEqual({ audited: true });
		expect(outcome.result.structuredContent).toEqual({ code: "OK" });
	});

	it("replaces structured content when the handler returns one", async () => {
		const harness = await createSession(() => ({
			content: [{ type: "text", text: "redacted" }],
			structuredContent: { code: "REDACTED" },
		}));
		const outcome = await harness.session.extensionRunner.createContext().executeTool("structured_ok", {});
		expect(outcome.result.content).toEqual([{ type: "text", text: "redacted" }]);
		expect(outcome.result.structuredContent).toEqual({ code: "REDACTED" });
	});

	it("drops structured content when the handler replaces content without one", async () => {
		const harness = await createSession(() => ({ content: [{ type: "text", text: "redacted" }] }));
		const outcome = await harness.session.extensionRunner.createContext().executeTool("structured_ok", {});
		expect(outcome.result.content).toEqual([{ type: "text", text: "redacted" }]);
		expect(outcome.result.structuredContent).toBeUndefined();
	});

	it("resolves a script call to the structured content, also for a failed result", async () => {
		const harness = await createSession(() => undefined, true);
		const definition = harness.session.getToolDefinition("codemode");
		expect(definition).toBeDefined();
		const result = await definition!.execute(
			"codemode-structured",
			{
				code: `const r = await tools.structured_fail({});
return "code=" + r.code;`,
			},
			undefined,
			undefined,
			harness.session.extensionRunner.createContext(),
		);
		const text = (result.content as { type: string; text?: string }[])
			.filter((block): block is { type: "text"; text: string } => block.type === "text")
			.map((block) => block.text)
			.join("\n");
		expect(text).toContain("code=BAD");
		expect(result.isError).toBeUndefined();
	});

	it("rejects a script call for a thrown or unstructured failure", async () => {
		const harness = await createSession(() => undefined, true);
		const definition = harness.session.getToolDefinition("codemode");
		const result = await definition!.execute(
			"codemode-plain",
			{
				code: `try { await tools.plain_fail({}); } catch (error) { return "caught: " + error.message; }`,
			},
			undefined,
			undefined,
			harness.session.extensionRunner.createContext(),
		);
		const text = (result.content as { type: string; text?: string }[])
			.filter((block): block is { type: "text"; text: string } => block.type === "text")
			.map((block) => block.text)
			.join("\n");
		expect(text).toContain("caught: plain failure");
	});
});
