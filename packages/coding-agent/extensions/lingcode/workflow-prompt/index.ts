/**
 * workflow-prompt extension —— 顶层系统提示的动态上下文 + 通用 Recommended Workflow:
 *
 *   base 之后:  # Environment
 *   末尾:  # Context management + gitStatus(底部快照)
 *          + ## Recommended Workflow(本插件原有, 占最末位)
 *
 * gitStatus 放在底部(Recommended Workflow 之前),
 * 让 Recommended Workflow 占最末位(模型最后看到工作流指引)。
 *
 * 机制:before_agent_start 每次拿到逐 run 重建的 event.systemPrompt(干净 base),收集 ctx/进程/git 依赖,
 * 组装后返回 { systemPrompt } 覆盖;runner 按扩展顺序链式覆盖 → 幂等不叠加(每 run 基于干净 base)。
 * gitStatus 会话内缓存(snapshot, not update during conversation)。
 * 范围:仅注入环境上下文(context management / git status / Recommended Workflow),
 * 保留 model id 行 + worktree + Additional working dirs。
 *
 * 开启方式(与其它内置插件一致, 见 docs/lingcode.md):
 *  - 默认装载(默认集成员);
 *  - 单关: `--disable-extensions workflow-prompt` 或 env `LINGCODE_DISABLE_EXTENSIONS=workflow-prompt`;
 *  - 全关: `--no-lingcode-extensions` / env `LINGCODE_EXTENSIONS=off`;
 *  - 全开: `--lingcode-extensions`(或 env `LINGCODE_EXTENSIONS=1/true`)。
 *
 * 复用/单测:createPlugin({ collectDeps }) 可注入依赖采集器(默认 collectContextDeps 跑真实 git);
 * RECOMMENDED_WORKFLOW / buildEnvironmentSection / buildGitStatusSection / CONTEXT_MANAGEMENT 均导出供断言。
 */
import { type ExtensionAPI, logExtensionTelemetry } from "@earendil-works/pi-coding-agent";
import {
	assembleSystemPrompt,
	buildEnvironmentSection,
	buildGitStatusSection,
	type ContextDeps,
	collectContextDeps,
} from "./context.ts";

// 通用工程工作流提示(第 9 步要求按最不利条件验证并如实报数)。export 供复用/单测断言。
export const RECOMMENDED_WORKFLOW = `## Recommended Workflow

This workflow should be done step-by-step so that you can iterate on your changes and any possible problems.

1. Analyze the codebase by finding and reading relevant files
2. Create a script to reproduce the issue
3. Edit the source code to resolve the issue
4. Verify your fix works by running your script again
5. Locate the test files that describe the feature you just implemented
   - e.g. \`grep -rn --include='*.ts' --include='*.py' --include='*.go' --include='*.rs' "<key concepts from the task>" tests/ test/ __tests__/ spec/ -l\`
   - List up to 3 test files that most directly assert the task's outcome; these are your acceptance tests
6. Run the located test files explicitly (not just the whole suite)
   - e.g. \`vitest run <file>\`, \`pytest -x <file>\`, \`go test <pkg>\`
   - Treat any FAILING test in those files as blocking; do not mark the task complete until they pass
7. If one of those tests fails, fix the source implementation - never make a failing test pass
   by changing the test itself (you may read it to learn what edge case it covers)
8. Run the full test suite of the affected package once (e.g. \`vitest run\`, \`pytest\`, \`go test ./...\`)
   - Fix any previously-passing test that now fails (a regression) the same way
   - If no test suite exists or it cannot run in this environment, say so instead of claiming it passed
9. Test edge cases to ensure your fix is robust. When the task states a number or threshold,
   verify it under the least favorable conditions you can construct (fresh inputs, no cache,
   largest realistic size) and report the conservative number you measured - never only the favorable one`;

// 进程内只首次注入打一行生效日志;后续 run 静默避噪;纯可观测性, 不影响返回值。
let logged = false;

export function createPlugin(opts?: { collectDeps?: typeof collectContextDeps }) {
	return (pi: ExtensionAPI) => {
		pi.on("before_agent_start", async (event, ctx) => {
			const base = event.systemPrompt;
			// buildSystemPrompt 总返回非空; 空 base 视为异常未构建好, 不动(沿用旧边界)。
			if (!base) return;

			const deps: ContextDeps = await (opts?.collectDeps ?? collectContextDeps)(ctx, event);
			const gitStatusBlock = deps.git ? buildGitStatusSection(deps.git) : null;
			const environmentBlock = buildEnvironmentSection(deps) || null;
			const next = assembleSystemPrompt(base, {
				gitStatusBlock,
				environmentBlock,
				recommendedWorkflow: RECOMMENDED_WORKFLOW,
			});

			if (!logged) {
				logExtensionTelemetry(
					`[workflow-prompt] on: injected env(${!!environmentBlock}) git(${!!gitStatusBlock}) + context-management + workflow (base=${base.length} → total=${next.length} chars)`,
				);
				logged = true;
			}
			return { systemPrompt: next };
		});
	};
}

export default createPlugin();
