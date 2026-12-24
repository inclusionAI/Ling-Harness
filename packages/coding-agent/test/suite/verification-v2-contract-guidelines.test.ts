// verification-v2 主 agent 合同 → 最终 systemPrompt 的 # Guidelines 段(参照路径回归):
// 合同经 AuditSpec 工具的 promptGuidelines(verification-v2/index.ts)进入 buildSystemPrompt 的
// # Guidelines;与 workflow-prompt 共载时 Recommended Workflow 仍占末位。走真实扩展链 + 真实 base,
// 锁住 stub 级单测覆盖不到的"工具注册 → 系统提示词渲染"管线。
// (原 workflow-prompt-guidelines-injection.test.ts 中守则注入相关断言随功能删除,保留此参照路径。)
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import verificationV2 from "../../extensions/lingcode/verification-v2/index.ts";
import { MAIN_AGENT_CONTRACT } from "../../extensions/lingcode/verification-v2/prompt.ts";
import workflowPrompt, { RECOMMENDED_WORKFLOW } from "../../extensions/lingcode/workflow-prompt/index.ts";
import { createHarness, type Harness } from "./harness.ts";

const bashTool: AgentTool = {
	name: "Bash",
	label: "Bash",
	description: "fake bash for verification-v2 contract guidelines test",
	parameters: Type.Object({ command: Type.String() }),
	execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
};

describe("verification-v2 主 agent 合同 → # Guidelines(真实 session)", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("MAIN_AGENT_CONTRACT 经 AuditSpec promptGuidelines 落入 # Guidelines, 共载时 Recommended Workflow 仍最末", async () => {
		const h = await createHarness({ tools: [bashTool], extensionFactories: [verificationV2, workflowPrompt] });
		harnesses.push(h);
		h.setResponses([fauxAssistantMessage("hi")]);
		await h.session.prompt("start");

		const prompt = h.session.systemPrompt;
		expect(prompt).toContain("# Harness");
		expect(prompt.match(/^# Guidelines$/gm)?.length ?? 0).toBe(1);
		for (const item of MAIN_AGENT_CONTRACT) {
			expect(prompt).toContain(`- ${item}`);
		}
		// 层次消歧: subagent review 不替代 AuditSpec 复核。
		expect(MAIN_AGENT_CONTRACT.some((c) => c.includes("does not satisfy this: a subagent report is text"))).toBe(
			true,
		);
		expect(prompt.endsWith(RECOMMENDED_WORKFLOW)).toBe(true);
	});
});
