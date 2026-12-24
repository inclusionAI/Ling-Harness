// repeat-guard × workflow-prompt 共存回归:
// 两个插件都从 before_agent_start 返回 { systemPrompt }, runner 按扩展顺序链式覆盖(后者拿到前者结果)。
// 锁两件事: (1) Harness 循环控制 bullet 在两个顺序下都存活且只出现一次;
// (2) workflow-prompt 的 Recommended Workflow 仍占最末位(不被我们的注入顶掉语义)。
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	attachRepeatGuard,
	REPEAT_GUARD_REMINDER_BULLET,
} from "../../extensions/lingcode/output-anomaly-guard/repeat-guard.ts";
import { createPlugin as createWorkflowPrompt } from "../../extensions/lingcode/workflow-prompt/index.ts";
import { stashRepeatGuardEnv } from "../repeat-guard-env.ts";
import { createHarness, type Harness } from "./harness.ts";

const bashTool: AgentTool = {
	name: "Bash",
	label: "Bash",
	description: "fake bash for repeat-guard × workflow-prompt coexistence test",
	parameters: Type.Object({ command: Type.String() }),
	execute: async () => ({ content: [{ type: "text", text: "same output" }], details: {} }),
};

/** workflow-prompt 依赖注入: 不跑真实 git(与 plugin 自带单测同款最小 deps)。 */
const workflowDeps = {
	cwd: "/tmp/coexist",
	isGit: false,
	isWorktree: false,
	platform: "linux",
	unameSR: "Linux 6.0.0",
	shellLine: "bash",
	additionalDirs: [] as string[],
	git: null,
};

async function run(extensionFactories: Array<(pi: ExtensionAPI) => void>): Promise<Harness> {
	const harness = await createHarness({ tools: [bashTool], extensionFactories });
	harness.setResponses([fauxAssistantMessage("hi")]);
	await harness.session.prompt("start");
	return harness;
}

describe("repeat-guard × workflow-prompt 共存(合并后评估)", () => {
	const harnesses: Harness[] = [];
	let restoreEnv: () => void;

	beforeEach(() => {
		restoreEnv = stashRepeatGuardEnv();
	});
	afterEach(() => {
		restoreEnv();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("guard 在前 / workflow 在后: bullet 存活且只出现一次, workflow 段落仍在其后", async () => {
		const h = await run([
			(pi) => attachRepeatGuard(pi, () => {}),
			createWorkflowPrompt({ collectDeps: async () => workflowDeps }),
		]);
		harnesses.push(h);
		const prompt = h.session.systemPrompt;
		expect(prompt.split(REPEAT_GUARD_REMINDER_BULLET).length - 1).toBe(1);
		expect(prompt).not.toContain("System reminders:"); // 声明段已废
		expect(prompt).toContain("## Recommended Workflow");
		expect(prompt.indexOf(REPEAT_GUARD_REMINDER_BULLET)).toBeLessThan(prompt.indexOf("## Recommended Workflow"));
	});

	it("workflow 在前 / guard 在后: 同样只注入一次(顺序无关幂等)", async () => {
		const h = await run([
			createWorkflowPrompt({ collectDeps: async () => workflowDeps }),
			(pi) => attachRepeatGuard(pi, () => {}),
		]);
		harnesses.push(h);
		const prompt = h.session.systemPrompt;
		expect(prompt.split(REPEAT_GUARD_REMINDER_BULLET).length - 1).toBe(1);
		expect(prompt).toContain("## Recommended Workflow");
	});
});
