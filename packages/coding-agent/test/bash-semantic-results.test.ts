import { expect, it } from "vitest";
import { createBashTool } from "../src/core/tools/bash.ts";

it("distinguishes true and false silent predicates in model-visible Bash content", async () => {
	const run = async (exitCode: number) => {
		const bash = createBashTool(process.cwd(), { operations: { exec: async () => ({ exitCode }) } });
		return (await bash.execute("predicate", { command: "test -f artifact" })).content;
	};
	expect(await run(0)).toEqual([{ type: "text", text: "(Bash completed with no output)" }]);
	expect(await run(1)).toEqual([{ type: "text", text: "Condition is false" }]);
});
