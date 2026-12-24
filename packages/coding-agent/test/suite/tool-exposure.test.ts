import { afterEach, describe, expect, it } from "vitest";
import type { InlineExtension } from "../../src/core/extensions/types.ts";
import { createHarness, type Harness } from "./harness.ts";

/**
 * The exposure contract: `direct`/`model-only` tools are declared while active, `codemode` and
 * `deferred` tools are callable whenever registered, `hidden` tools are unreachable, and a
 * `prepareLoadout` hook can rewrite declarations and hide them.
 */
describe("tool exposure and loadout", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	const extensions: InlineExtension[] = [
		{
			name: "exposure-test",
			hidden: true,
			factory: (pi) => {
				const echo = (name: string) => async () => ({
					content: [{ type: "text" as const, text: `${name}: ok` }],
					details: undefined,
				});
				pi.registerTool({
					name: "cm_only",
					label: "cm_only",
					description: "Codemode-callable tool.",
					parameters: { type: "object", properties: {} },
					exposure: "codemode",
					execute: echo("cm_only"),
				});
				pi.registerTool({
					name: "df_only",
					label: "df_only",
					description: "Deferred tool.",
					parameters: { type: "object", properties: {} },
					exposure: "deferred",
					execute: echo("df_only"),
				});
				pi.registerTool({
					name: "mo_only",
					label: "mo_only",
					description: "Model-only tool.",
					parameters: { type: "object", properties: {} },
					exposure: "model-only",
					execute: echo("mo_only"),
				});
				pi.registerTool({
					name: "hid_only",
					label: "hid_only",
					description: "Hidden tool.",
					parameters: { type: "object", properties: {} },
					exposure: "hidden",
					execute: echo("hid_only"),
				});
				pi.registerTool({
					name: "orchestrator",
					label: "orchestrator",
					description: "Original description.",
					parameters: { type: "object", properties: {} },
					prepareLoadout: (loadout) => ({
						descriptions: {
							orchestrator: `Callable: ${loadout.callable
								.map((tool) => tool.name)
								.sort()
								.join(",")}`,
							mo_only: "Rewritten mo_only description.",
						},
						hiddenDeclarations: ["mo_only"],
					}),
					execute: echo("orchestrator"),
				});
			},
		},
	];

	it("keeps callable-only exposures out of the default active set", async () => {
		const harness = await createHarness({ extensionFactories: extensions });
		harnesses.push(harness);
		// `direct` and `model-only` tools are activated when registered; `codemode`, `deferred`, and
		// `hidden` tools opt in by name.
		expect(harness.session.getActiveToolNames()).not.toContain("cm_only");
		expect(harness.session.getActiveToolNames()).not.toContain("df_only");
		expect(harness.session.getActiveToolNames()).not.toContain("hid_only");
		expect(harness.session.getActiveToolNames()).toContain("mo_only");
	});

	it("activates codemode/deferred tools by name and reports the exposed set", async () => {
		const harness = await createHarness({
			extensionFactories: extensions,
			initialActiveToolNames: ["orchestrator", "mo_only", "cm_only", "hid_only"],
		});
		harnesses.push(harness);
		const active = harness.session.getActiveToolNames();
		expect(active).toContain("orchestrator");
		expect(active).toContain("mo_only");
		expect(active).toContain("cm_only");
		// Activating a hidden tool has no effect.
		expect(active).not.toContain("hid_only");

		const exposures = new Map(harness.session.getAllTools().map((tool) => [tool.name, tool.exposure]));
		expect(exposures.get("cm_only")).toBe("codemode");
		expect(exposures.get("df_only")).toBe("deferred");
		expect(exposures.get("mo_only")).toBe("model-only");
		expect(exposures.get("hid_only")).toBe("hidden");
		expect(exposures.get("Read")).toBe("direct");
	});

	it("makes only the callable set reachable and never declares hidden tools", async () => {
		const harness = await createHarness({
			extensionFactories: extensions,
			initialActiveToolNames: ["orchestrator", "mo_only", "cm_only", "hid_only"],
		});
		harnesses.push(harness);

		const declared = harness.session.agent.state.tools.map((tool) => tool.name);
		expect(declared).toContain("orchestrator");
		// hid_only is never declared; mo_only is active but its declaration is hidden by the hook.
		expect(declared).not.toContain("hid_only");
		expect(declared).not.toContain("mo_only");

		const callable = harness.session.getCallableTools().map((tool) => tool.name);
		expect(callable).toContain("orchestrator");
		expect(callable).toContain("cm_only");
		// Registered codemode/deferred tools are callable without being active.
		expect(callable).toContain("df_only");
		expect(callable).not.toContain("mo_only");
		expect(callable).not.toContain("hid_only");

		const ctx = harness.session.extensionRunner.createContext();
		expect((await ctx.executeTool("df_only", {})).isError).toBe(false);
		expect((await ctx.executeTool("cm_only", {})).isError).toBe(false);
		await expect(ctx.executeTool("mo_only", {})).rejects.toThrow('Tool "mo_only" is not callable');
		await expect(ctx.executeTool("hid_only", {})).rejects.toThrow('Tool "hid_only" is not callable');
	});

	it("composes several prepareLoadout hooks: later description wins, hidden is a union", async () => {
		const hook = (toolName: string, description: string, hidden: string[]): InlineExtension => ({
			name: `hook-${toolName}`,
			hidden: true,
			factory: (pi) => {
				pi.registerTool({
					name: toolName,
					label: toolName,
					description: "original",
					parameters: { type: "object", properties: {} },
					prepareLoadout: () => ({
						descriptions: { target: description },
						hiddenDeclarations: hidden,
					}),
					execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: undefined }),
				});
				pi.registerTool({
					name: "target",
					label: "target",
					description: "original",
					parameters: { type: "object", properties: {} },
					execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: undefined }),
				});
				pi.registerTool({
					name: "secret",
					label: "secret",
					description: "original",
					parameters: { type: "object", properties: {} },
					execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: undefined }),
				});
			},
		});
		const harness = await createHarness({
			extensionFactories: [hook("first", "from first", ["secret"]), hook("second", "from second", [])],
			initialActiveToolNames: ["first", "second", "target", "secret"],
		});
		harnesses.push(harness);
		const declared = harness.session.agent.state.tools;
		// The active-set order decides: the second hook writes last.
		expect(declared.find((tool) => tool.name === "target")!.description).toBe("from second");
		// `hiddenDeclarations` is a union: the second hook cannot unhide what the first hid.
		expect(declared.map((tool) => tool.name)).not.toContain("secret");
		expect(harness.session.getActiveToolNames()).toContain("secret");
	});

	it("applies prepareLoadout descriptions and still runs the original tool", async () => {
		const harness = await createHarness({
			extensionFactories: extensions,
			initialActiveToolNames: ["orchestrator", "mo_only"],
		});
		harnesses.push(harness);
		const declared = harness.session.agent.state.tools;
		const orchestrator = declared.find((tool) => tool.name === "orchestrator");
		// Registered codemode/deferred tools are callable without being active; model-only and
		// hidden tools never are.
		expect(orchestrator!.description).toBe("Callable: cm_only,df_only,orchestrator");
		expect(orchestrator!.description).not.toContain("mo_only");
		const outcome = await harness.session.extensionRunner.createContext().executeTool("orchestrator", {});
		expect((outcome.result.content[0] as { text: string }).text).toBe("orchestrator: ok");
	});
});
