/** 模型可见文本与参数 schema: 委派引导(promptGuidelines)、Agent 工具描述、TASK_PARAMS。
 *
 * 验收契约(VERIFICATION_CONTRACT)与补表 refill 文案族
 * 已随 v1 验证栈移除;此处只剩通用委派文案。 */
import { Type } from "typebox";
import type { AgentDefinition } from "./agents.ts";
import { MAX_CONCURRENT_TASKS } from "./constants.ts";

/**
 * 委派政策(系统提示 / 工具描述 / 角色 whenToUse 同义, 不绑题型):
 * 只派有界切片; 改动写不出范围就先探再派; brief 须自立。
 */
export const DELEGATION_GUIDELINES: string[] = [
	// 委派成本引导(裁剪版):交接损耗 / 自信语气的错误 / 假设回声。
	"A fresh agent costs more than it looks: it knows only your brief, you see only its report, and both handoffs drop detail — its mistakes come back in the same confident register as its findings, and an agent handed your hypothesis tends to return it confirmed. Do the work yourself when it is a handful of tool calls or a lookup you already know; once you delegate, don't also run it yourself. When in doubt, don't spawn.",
	"Use Agent for a bounded slice you will integrate. A slice is one question (Explore), or one scoped change or read-only review whose done-condition you can write down (general-purpose). Do not use Agent as a stand-in for the user's request unless that request already is one slice. Launch independent slices in parallel.",
	"If the change is not yet specifiable, Explore (or search yourself), synthesize, then delegate. Do not send the user's request to general-purpose to figure out and do.",
	"The brief must stand alone. The subagent sees only your prompt. If it depends on reasoning you have not written down, do the work yourself.",
	// LingCode: 粒度约束——禁止把理解推给子代理(整站外包的本质)。
	// 角色分工引导:资产扫描/探索→Explore,写代码/只读 review→general-purpose。
	// (验证已不再是 subagent 角色;此处零提及,
	//  免得 subagent 单装时把模型指向未注册的工具名。v2 是可选插件,通用委派的
	//  review 出路只能落在必装的 general-purpose 上。)
	// brief 质量标准:必须写清 done-condition,写不出就说明任务太大该拆。
	"Never delegate understanding. Don't write 'based on your findings, implement it' or 'build the website based on the prototypes' — those phrases push synthesis onto the subagent instead of doing it yourself. If the task requires your design decisions (layout, style consistency, cross-file structure), do it yourself. Write prompts that prove you understood: include file paths, line numbers, what specifically to change or check.",
	// Explore 的「禁 review/audit」句 + review 归属 general-purpose。
	"Choose the right agent type: Explore for read-only codebase search and asset cataloging (finding files, identifying images, mapping resources) — never for code review, design-doc auditing, cross-file consistency checks, or open-ended analysis, since it reads excerpts rather than whole files and will miss content past its read window; general-purpose for a scoped change or a read-only review/analysis brief — for a review, delegate only when you want a read that isn't anchored on yours, and give it the code and the question, not your conclusion. Never use general-purpose for pure exploration — it's slower and can write files you don't need.",
	"The brief must include: (1) what to do, (2) how to verify it's done (e.g., 'the file X exists and command Y returns 200', 'image Z maps to card W'). Do not write open-ended goals like 'build a website' or 'implement the feature' — break it into slices first. If you can't write a done-condition, the task is too big to delegate.",
];

/** 软截止收尾提醒(通用,所有 agent 类型共用;经 session.steer 在下一次模型调用前注入,
 *  不打断进行中的工具)。措辞刻意与角色无关 —— 不提 CLAIMS/VERDICT 一类 verification 协议物件,
 *  只说"按你任务要求的收尾格式现在就产出"。硬 abort 之前拿到一份半成品报告,永远优于零。 */
export function buildSoftDeadlineSteer(remainingSeconds: number): string {
	return `[harness] Time check: about ${remainingSeconds}s of your wall-clock budget remain. When it runs out this run is stopped and anything you have not written down is lost — including work you have already done.

Stop starting new work now. Finish only the step already in flight, then write your final report from what you have: what you did, what you established and with what evidence, and explicitly which parts you could not finish and why. If your task requires a specific closing format, produce that format now instead of further investigation.`;
}

export const TASK_PARAMS = Type.Object({
	description: Type.String({
		description: "A short (3-5 word) label for the task, used for display.",
	}),
	prompt: Type.String({
		description:
			"The complete task instructions for the subagent to execute. The subagent sees ONLY this text — it has no access to your conversation, earlier tool results, or anything not written here.",
	}),
	subagent_type: Type.Optional(
		Type.String({
			description:
				'The type of specialized agent to use. Defaults to "general-purpose". Use "Explore" for read-only codebase search — not for code review or auditing.',
		}),
	),
	model: Type.Optional(
		Type.String({
			description:
				'Optional model override ("provider/model-id" or "model-id"). If omitted, the subagent inherits the current session model.',
		}),
	),
	run_in_background: Type.Optional(
		Type.Boolean({
			description:
				"Set true to run the task in the background: the tool returns immediately with a task id (and usually an output_file path). A <task-notification> message is injected into your next turn when the task finishes — keep working meanwhile, no polling or sleep-waiting. If the notification carries an <output_file>, Read that file for the full report; otherwise call MessageAgent with the task_id. Use MessageAgent to send instructions to a running background task. Omit or false to block until the subagent completes.",
		}),
	),
});

export function buildTaskDescription(agents: AgentDefinition[]): string {
	const lines = [
		"Launch a subagent for a bounded slice. Isolated context; you get a final text report. Intermediate tool calls stay out of your context. The subagent cannot ask you questions.",
		"A slice is one question, or one scoped change or read-only review with a done-condition. You stay the integrator of the user's request. If a change is not yet specifiable, Explore (or search yourself) first.",
		"Available agent types:",
	];
	for (const agent of agents) {
		const source = agent.source === "built-in" ? "" : ` (${agent.source})`;
		lines.push(`- ${agent.name}${source}: ${agent.description}`);
	}
	lines.push(
		"Project-local agent definitions (e.g. .lingcode/agents in the working directory) may additionally be available at run time; unknown subagent_type errors list everything currently available.",
		"",
		"When NOT to use the Agent tool:",
		"- The brief has the same goal and scope as the user's request — unless that request already is one slice.",
		"- Sending general-purpose before the area is known. Explore (or search yourself) first.",
		"- Reading a specific file path — use the read tool directly, it is faster.",
		"- Searching for a specific symbol or class definition — use the grep/find tools directly.",
		"- Searching code within a known file or 2-3 known files — read them directly.",
		"- Trivial single-step tasks that don't benefit from an isolated context.",
		"",
		"Usage notes:",
		"- Include a short description (3-5 words) of what the subagent will do.",
		// 槽位数装载期读 env 冻结进描述,与运行期检查同源(env 运行中不变),自洽。
		`- Launch multiple independent subagents in a single message with multiple Agent calls; they run concurrently. At most ${MAX_CONCURRENT_TASKS} tasks may run at once — further launches are rejected until a slot frees up.`,
		"- The subagent's report is returned to you, not shown to the user — relay the essentials in your own reply.",
		"- Don't redo the subagent's work: its report is your evidence. Re-verify only specific claims that look inconsistent.",
		// 子代理摘要=意图自述,写类成果必须核对实际改动(替换旧口径 "outputs should generally be trusted")。
		"- Trust but verify: a subagent's summary describes what it intended to do, not necessarily what it did. When it writes or edits code, check the actual changes before reporting the work as done.",
		'- Search and exploration: subagent_type="Explore" (read-only; not for code review or auditing). Writes and edits, and read-only review with the code in hand: general-purpose — only after you can specify the slice.',
		"- State in the prompt whether the subagent should write or only research — it cannot see the user's intent.",
		"- SubagentList shows all subagent tasks with their states (use it to find task ids); TaskStop(task_id) aborts a running background task that is no longer needed or going in the wrong direction.",
		"- By default the call blocks until the subagent finishes (foreground). Use run_in_background: true when you have genuinely independent work to continue meanwhile; it returns immediately with a task id. The <task-notification> is injected into your next turn automatically when the task finishes — even while you are mid-loop with other tools — so keep working and do NOT sleep or poll for it (a sleep only delays your own next turn). If the notification carries an <output_file> path, Read that file for the full report; if it does not (sessions without file persistence), call MessageAgent(task_id, message) and the final result is returned. Interim status via SubagentList. If the result was already retrieved (notification read or MessageAgent call), the notification is not re-sent. Note: in non-interactive (print/json) runs background mode is rejected — call synchronously there.",
		"",
		"Writing the prompt:",
		"The subagent sees only this text. State the slice, the scope, and what done looks like.",
		"Explore: the question and where to look, or that the location is unknown. Do not invent paths.",
		"general-purpose: the change (or review brief), and the done-condition. Include paths and checks when you have them — not before.",
	);
	return lines.join("\n");
}
