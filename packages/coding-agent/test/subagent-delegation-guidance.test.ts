// 委派引导回归: Explore 范围禁令 / review 归属 general-purpose /
// 委托成本框架 / trust-but-verify。文案层回归 —— 后续改动时防覆盖,并钉住
// 「通用委派机制不依赖可选验证插件(gate/v2)」这条约束。

import { describe, expect, it } from "vitest";
import { BUILTIN_AGENTS } from "../extensions/lingcode/subagent/agents.ts";
import { buildTaskDescription, DELEGATION_GUIDELINES } from "../extensions/lingcode/subagent/prompts.ts";

describe("subagent 委派引导", () => {
	const explore = BUILTIN_AGENTS.find((a) => a.name === "Explore");
	const generalPurpose = BUILTIN_AGENTS.find((a) => a.name === "general-purpose");

	it("Explore whenToUse 明确禁 review/audit/一致性检查/open-ended analysis", () => {
		expect(explore?.description).toContain("Do NOT use it for code review");
		expect(explore?.description).toContain("design-doc auditing");
		expect(explore?.description).toContain("cross-file consistency checks");
		expect(explore?.description).toContain("reads excerpts rather than whole files");
	});

	it("general-purpose whenToUse 覆盖只读 review/analysis brief", () => {
		expect(generalPurpose?.description).toContain("read-only review");
	});

	it("Explore 提示词按 embedded 分支走 Bash 的 find/grep(白名单无独立 find/grep 工具)", () => {
		expect(explore?.systemPrompt).toContain("Use `find` via Bash");
		expect(explore?.systemPrompt).toContain("Use `grep` via Bash");
		expect(explore?.systemPrompt).not.toContain("Use the find tool");
		expect(explore?.systemPrompt).not.toContain("Use the grep tool");
	});

	it("DELEGATION_GUIDELINES 含成本框架/review 归属,且零可选验证插件依赖", () => {
		const guidelines = DELEGATION_GUIDELINES.join("\n");
		expect(guidelines).toContain("A fresh agent costs more than it looks");
		expect(guidelines).toContain("When in doubt, don't spawn");
		expect(guidelines).toContain("not your conclusion");
		expect(guidelines).toContain("never for code review");
		// 约束: v2 是可选项,通用委派引导不得点名其工具/插件。
		expect(guidelines).not.toMatch(/AuditSpec|verification-v2/);
	});

	it("Agent 工具描述含 trust-but-verify 与 review 分工", () => {
		const description = buildTaskDescription(BUILTIN_AGENTS);
		expect(description).toContain("Trust but verify");
		expect(description).toContain("not for code review or auditing");
	});
});
