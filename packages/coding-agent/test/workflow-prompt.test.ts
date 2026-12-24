import { describe, expect, it, vi } from "vitest";
import {
	buildEnvironmentSection,
	buildGitStatusSection,
	CONTEXT_MANAGEMENT,
	type ContextDeps,
	type GitInfo,
} from "../extensions/lingcode/workflow-prompt/context.ts";
import piFactory, { createPlugin, RECOMMENDED_WORKFLOW } from "../extensions/lingcode/workflow-prompt/index.ts";

// 固定 deps(注入 stub,不跑真实 git);shape 同 collectContextDeps 输出。
function gitDeps(overrides: Partial<ContextDeps> = {}): ContextDeps {
	return {
		cwd: "/repo",
		modelId: "claude-opus-4-6",
		isGit: true,
		isWorktree: false,
		platform: "darwin",
		unameSR: "Darwin 25.3.0",
		shellLine: "Shell: zsh",
		additionalDirs: [],
		git: {
			branch: "main",
			mainBranch: "main",
			status: " M file.ts\nA new.ts",
			log: "abc1234 msg1\ndef5678 msg2",
			userName: "alice",
		},
		...overrides,
	};
}

// 注入 createPlugin 的 stub collectDeps(忽略 event/ctx,纯返回固定 deps)。
function setup(deps: ContextDeps) {
	const handlers: Record<string, (event?: any, ctx?: any) => any> = {};
	const pi: any = {
		on: vi.fn((event: string, handler: any) => {
			handlers[event] = handler;
		}),
	};
	const factory = createPlugin({ collectDeps: async () => deps });
	factory(pi);
	return handlers;
}

const BASE = "You are an expert coding assistant.";

describe("workflow-prompt plugin", () => {
	it("non-git 注入 env + context-management + workflow,无 gitStatus 段;Recommended Workflow 占末位", async () => {
		const h = setup(gitDeps({ git: null, isGit: false }));
		const r = await h.before_agent_start({ prompt: "hi", systemPrompt: BASE });
		const out = r?.systemPrompt ?? "";
		expect(out.startsWith(BASE)).toBe(true);
		expect(out).toContain("# Environment");
		expect(out).toContain("You have been invoked in the following environment:");
		expect(out).toContain("Primary working directory: /repo");
		expect(out).toContain("You are powered by the model claude-opus-4-6.");
		expect(out).not.toContain("knowledge cutoff");
		expect(out).toContain("# Context management");
		expect(out).toContain("When the conversation grows long");
		expect(out.endsWith(RECOMMENDED_WORKFLOW)).toBe(true);
		// 非 git 不注入仓库快照段
		expect(out).not.toContain("Recent commits");
		expect(out).not.toContain("Current branch:");
		// 顺序:# Environment < # Context management < Recommended Workflow
		expect(out.indexOf("# Environment")).toBeLessThan(out.indexOf("# Context management"));
		expect(out.indexOf("# Context management")).toBeLessThan(out.indexOf(RECOMMENDED_WORKFLOW));
	});

	it("git 注入: gitStatus 段在底部(Workflow 前)、base/Environment/Context management 在前;含分支/提交", async () => {
		const h = setup(gitDeps());
		const r = await h.before_agent_start({ prompt: "hi", systemPrompt: BASE });
		const out = r?.systemPrompt ?? "";
		const gitHeading = "This is the git status at the start of the conversation";
		// base 在顶(gitStatus 不再 prepend 到顶部)
		expect(out.startsWith(BASE)).toBe(true);
		expect(out).toContain("Current branch: main");
		expect(out).toContain("Main branch (you will usually use this for PRs): main");
		expect(out).toContain("Git user: alice");
		expect(out).toContain("Status:\n M file.ts\nA new.ts");
		expect(out).toContain("Recent commits:\nabc1234 msg1\ndef5678 msg2");
		// 顺序: base < # Environment < # Context management < gitStatus < Recommended Workflow
		expect(out.indexOf("# Environment")).toBeLessThan(out.indexOf("# Context management"));
		expect(out.indexOf("# Context management")).toBeLessThan(out.indexOf(gitHeading));
		expect(out.indexOf(gitHeading)).toBeLessThan(out.indexOf(RECOMMENDED_WORKFLOW));
		expect(out).toContain("# Environment");
		expect(out).toContain("# Context management");
		expect(out.endsWith(RECOMMENDED_WORKFLOW)).toBe(true);
	});

	it("model 行直接用 model id, 无营销名/knowledge-cutoff 行", () => {
		const deps = gitDeps({ modelId: "gpt-4o", git: null });
		const block = buildEnvironmentSection(deps);
		expect(block).toContain("You are powered by the model gpt-4o.");
		expect(block).not.toContain("knowledge cutoff");
		expect(block).not.toContain("model named");
	});

	it("空 systemPrompt 不注入(返回 undefined)", async () => {
		const h = setup(gitDeps());
		const r = await h.before_agent_start({ prompt: "hi", systemPrompt: "" });
		expect(r).toBeUndefined();
	});

	it("systemPrompt 字段缺失(undefined)不注入(返回 undefined)", async () => {
		const h = setup(gitDeps());
		const r = await h.before_agent_start({ prompt: "hi" });
		expect(r).toBeUndefined();
	});

	it("连续两次同一 base 幂等(每 run 基于干净 base, 不叠加)", async () => {
		const h = setup(gitDeps({ git: null, isGit: false }));
		const r1 = await h.before_agent_start({ prompt: "hi", systemPrompt: BASE });
		const r2 = await h.before_agent_start({ prompt: "hi", systemPrompt: BASE });
		expect(r1?.systemPrompt).toEqual(r2?.systemPrompt);
		const workflowCount = (r2?.systemPrompt ?? "").match(/## Recommended Workflow/g)?.length ?? 0;
		expect(workflowCount).toBe(1);
		const cmCount = (r2?.systemPrompt ?? "").match(/# Context management/g)?.length ?? 0;
		expect(cmCount).toBe(1);
		const envCount = (r2?.systemPrompt ?? "").match(/# Environment/g)?.length ?? 0;
		expect(envCount).toBe(1);
	});

	it("base 含其它 ## 段时, Recommended Workflow 仍在最末", async () => {
		const h = setup(gitDeps({ git: null, isGit: false }));
		const baseWithSections = `${BASE}\n\n## Tool Guidance\n\n- do the thing`;
		const r = await h.before_agent_start({ prompt: "hi", systemPrompt: baseWithSections });
		const out = r?.systemPrompt ?? "";
		expect(out.endsWith(RECOMMENDED_WORKFLOW)).toBe(true);
	});

	it("链式覆盖: 前一 handler 改过 systemPrompt 时, 各段追加在其输出之末", async () => {
		const h = setup(gitDeps({ git: null, isGit: false }));
		const prevOutput = `${BASE}\n\n## Tool Guidance`;
		const r = await h.before_agent_start({ prompt: "hi", systemPrompt: prevOutput });
		const out = r?.systemPrompt ?? "";
		expect(out.startsWith(prevOutput)).toBe(true);
		expect(out.endsWith(RECOMMENDED_WORKFLOW)).toBe(true);
		expect(out.match(/## Recommended Workflow/g)?.length ?? 0).toBe(1);
	});

	it("RECOMMENDED_WORKFLOW 文案逐字含标题/说明/9 条步骤(含目标 test 定位与全量 suite)", () => {
		expect(RECOMMENDED_WORKFLOW).toContain("## Recommended Workflow");
		expect(RECOMMENDED_WORKFLOW).toContain(
			"This workflow should be done step-by-step so that you can iterate on your changes and any possible problems.",
		);
		expect(RECOMMENDED_WORKFLOW).toContain("1. Analyze the codebase by finding and reading relevant files");
		// 定位并显式运行目标测试可避免 task→test 覆盖缺口;
		// 工作流共享层负责"定位目标 test → 显式跑 → 修源码不动 test → 全量 suite"。
		expect(RECOMMENDED_WORKFLOW).toContain("5. Locate the test files that describe the feature you just implemented");
		expect(RECOMMENDED_WORKFLOW).toContain("6. Run the located test files explicitly (not just the whole suite)");
		expect(RECOMMENDED_WORKFLOW).toContain("Treat any FAILING test in those files as blocking");
		expect(RECOMMENDED_WORKFLOW).toContain(
			"7. If one of those tests fails, fix the source implementation - never make a failing test pass",
		);
		expect(RECOMMENDED_WORKFLOW).toContain("8. Run the full test suite of the affected package once");
		expect(RECOMMENDED_WORKFLOW).toContain("9. Test edge cases to ensure your fix is robust");
		// 第 9 步"最不利口径"增补(有阈值任务的自验指引),锁两句要点防被静默删。
		expect(RECOMMENDED_WORKFLOW).toContain("When the task states a number or threshold,");
		expect(RECOMMENDED_WORKFLOW).toContain(
			"verify it under the least favorable conditions you can construct (fresh inputs, no cache,",
		);
		expect(RECOMMENDED_WORKFLOW).toContain(
			"largest realistic size) and report the conservative number you measured - never only the favorable one",
		);
	});

	it("CONTEXT_MANAGEMENT 逐字", () => {
		expect(CONTEXT_MANAGEMENT).toContain("# Context management");
		expect(CONTEXT_MANAGEMENT).toContain(
			"When the conversation grows long, some or all of the current context is summarized",
		);
	});

	it("纯构造器: buildGitStatusSection 输出固定串", () => {
		const g: GitInfo = {
			branch: "main",
			mainBranch: "main",
			status: "M a.ts",
			log: "abc1msg",
			userName: "alice",
		};
		const out = buildGitStatusSection(g);
		const expected = [
			"This is the git status at the start of the conversation. Note that this status is a snapshot in time, and will not update during the conversation.",
			"Current branch: main",
			"Main branch (you will usually use this for PRs): main",
			"Git user: alice",
			"Status:\nM a.ts",
			"Recent commits:\nabc1msg",
		].join("\n\n");
		expect(out).toBe(expected);
	});

	it("纯构造器: buildEnvironmentSection 含全部环境字段", () => {
		const block = buildEnvironmentSection(gitDeps({ git: null }));
		expect(block).toContain("# Environment");
		expect(block).toContain("You have been invoked in the following environment:");
		expect(block).toContain("- Primary working directory: /repo");
		expect(block).toContain("  - Is a git repository: true");
		expect(block).toContain("- Platform: darwin");
		expect(block).toContain("- Shell: zsh");
		expect(block).toContain("- OS Version: Darwin 25.3.0");
		expect(block).toContain("You are powered by the model claude-opus-4-6.");
	});

	it("默认导出是 pi-factory 函数", () => {
		expect(typeof piFactory).toBe("function");
	});
});
