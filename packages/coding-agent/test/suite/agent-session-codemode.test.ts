import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

/**
 * End-to-end through the agent loop: the faux model calls `codemode`, the script calls a nested
 * Read, and only the script's text output and return value reach the transcript.
 */
describe("AgentSession codemode tool", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("declares only the callable tools to the model", async () => {
		const harness = await createHarness({
			initialActiveToolNames: ["codemode", "Read"],
			extensionFactories: [{ name: "codemode", factory: createCodemodeExtension(), hidden: true }],
		});
		harnesses.push(harness);
		const declared = harness.session.agent.state.tools;
		const codemode = declared.find((tool) => tool.name === "codemode");
		expect(codemode).toBeDefined();
		// mode "on": direct tools are annotated, not listed, and the codemode description carries
		// only the script API. grep/find/ls are not active, so nothing advertises them.
		expect(codemode!.description).not.toContain("### `");
		expect(declared.find((tool) => tool.name === "Read")!.description).toContain(
			"Codemode: `tools.Read(args)` resolves to a string.",
		);
		for (const name of ["grep", "find", "ls", "Edit", "Write"]) {
			expect(declared.find((tool) => tool.name === name)).toBeUndefined();
		}
	});

	it('keeps a model-only tool declared but out of the script in mode "only"', async () => {
		const harness = await createHarness({
			initialActiveToolNames: ["codemode", "Read", "Probe"],
			settings: { codemode: { mode: "only" } },
			extensionFactories: [
				{ name: "codemode", factory: createCodemodeExtension(), hidden: true },
				{
					name: "probe",
					hidden: true,
					factory: (pi) =>
						pi.registerTool({
							name: "Probe",
							label: "Probe",
							description: "A long-running tool that is only called directly.",
							parameters: Type.Unsafe({ type: "object", properties: {} }),
							// What AuditSpec and Agent declare: a script cannot reach it.
							exposure: "model-only",
							execute: async () => ({ content: [{ type: "text", text: "probe ran" }], details: undefined }),
						}),
				},
			],
		});
		harnesses.push(harness);
		const declared = harness.session.agent.state.tools;
		const codemode = declared.find((tool) => tool.name === "codemode");
		// Declared to the model even in mode "only", which hides only direct tools.
		expect(declared.map((tool) => tool.name)).toContain("Probe");
		// Not advertised to the script, so a script cannot reach it.
		expect(codemode?.description).not.toContain("Probe");
		// A direct tool is the other way around: hidden from the declarations, listed for the script.
		expect(declared.map((tool) => tool.name)).not.toContain("Read");
		expect(codemode?.description).toContain("### `Read`");
	});

	it("marks a failed script as an error result and keeps its output", async () => {
		const harness = await createHarness({
			initialActiveToolNames: ["codemode"],
			extensionFactories: [{ name: "codemode", factory: createCodemodeExtension(), hidden: true }],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code: `text("before"); throw new Error("boom");` })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("run a failing script");

		const toolEnds = harness.eventsOfType("tool_execution_end");
		expect(toolEnds).toHaveLength(1);
		expect(toolEnds[0]!.isError).toBe(true);
		const text = getMessageText({ content: toolEnds[0]!.result.content });
		expect(text).toContain("Script failed");
		expect(text).toContain("before");
		expect(text).toContain("boom");
		const toolResults = harness.session.messages.filter((message) => message.role === "toolResult");
		expect(toolResults).toHaveLength(1);
		expect((toolResults[0] as { isError?: boolean }).isError).toBe(true);
	});

	it("runs a script through the agent loop and keeps nested results out of the transcript", async () => {
		const harness = await createHarness({
			initialActiveToolNames: ["codemode", "Read"],
			extensionFactories: [{ name: "codemode", factory: createCodemodeExtension(), hidden: true }],
		});
		harnesses.push(harness);
		writeFileSync(join(harness.tempDir, "notes.txt"), "from disk");
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `const notes = await tools.Read({ file_path: "notes.txt" }); text(notes); return 7;`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("read the notes");

		const toolEnds = harness.eventsOfType("tool_execution_end");
		expect(toolEnds).toHaveLength(1);
		expect(toolEnds[0]!.toolName).toBe("codemode");
		expect(toolEnds[0]!.isError).toBe(false);
		const text = getMessageText({ content: toolEnds[0]!.result.content });
		expect(text).toContain("Script completed");
		expect(text).toContain("from disk");
		expect(text).toContain("7");
		// The nested Read result is not persisted as its own tool result message.
		const toolResults = harness.session.messages.filter((message) => message.role === "toolResult");
		expect(toolResults).toHaveLength(1);
	});
});
