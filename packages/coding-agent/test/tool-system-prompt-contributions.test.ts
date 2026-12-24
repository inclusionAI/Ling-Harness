import { describe, expect, test } from "vitest";
import { bashToolSystemPromptContribution, createBashToolDefinition } from "../src/core/tools/bash.ts";
import { createEditToolDefinition, editToolSystemPromptContribution } from "../src/core/tools/edit.ts";
import { createFindToolDefinition, findToolSystemPromptContribution } from "../src/core/tools/find.ts";
import { createGrepToolDefinition, grepToolSystemPromptContribution } from "../src/core/tools/grep.ts";
import { createLsToolDefinition, lsToolSystemPromptContribution } from "../src/core/tools/ls.ts";
import { createReadToolDefinition, readToolSystemPromptContribution } from "../src/core/tools/read.ts";
import { createWriteToolDefinition, writeToolSystemPromptContribution } from "../src/core/tools/write.ts";

const cases = [
	["Read", readToolSystemPromptContribution, createReadToolDefinition],
	["Bash", bashToolSystemPromptContribution, createBashToolDefinition],
	["Edit", editToolSystemPromptContribution, createEditToolDefinition],
	["Write", writeToolSystemPromptContribution, createWriteToolDefinition],
	["grep", grepToolSystemPromptContribution, createGrepToolDefinition],
	["find", findToolSystemPromptContribution, createFindToolDefinition],
	["ls", lsToolSystemPromptContribution, createLsToolDefinition],
] as const;

describe("built-in tool system prompt contributions", () => {
	test.each(cases)("keeps the %s tool definition aligned with its contribution", (_name, contribution, create) => {
		const definition = create("/workspace");

		expect(definition.promptSnippet).toBe(contribution.snippet);
	});

	// 主系统提示词无 Guidelines 段, 工具路由/用法说明归
	// description 内嵌 + Harness 一条总纲): 核心工具不再注入 pi promptGuidelines。
	test.each(cases)("core tool %s injects no system-prompt guidelines", (_name, _contribution, create) => {
		const definition = create("/workspace");

		expect(definition.promptGuidelines).toBeUndefined();
	});
});
