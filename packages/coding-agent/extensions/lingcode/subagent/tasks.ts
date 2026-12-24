/** 任务注册表类型与结束态处理: 终态分类、outcome 提取、轮数上限警告、通知构建。
 *
 * VERDICT/CLAIMS/COVERAGE/BLOCKERS 解析与 acceptance
 * guard、补表 refill、命令对账消费链已移除 —— 此处只留通用委派任务系统
 * (与验证无关的注册表/通知/outcome 面)。SubTask 的 verdict/blockers/claims/coverage
 * 等 verification 字段随之删除。 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { RESULT_PREVIEW_CAP } from "./constants.ts";

/** 终态分类(注册表/通知用词)。同步路径的 details 另有历史词 error/aborted,
 * 映射集中在同步收尾处,分类本身只此一份。 */
export type TerminalKind = "completed" | "failed" | "killed";

/** 运行中任务的产物占位哨兵(产生侧 taskOutcomeText 与检测侧 tool_result 的
 *  占位判定跨文件双写,改文案即静默失效检测——统一为常量,三处引用)。 */
export const STILL_RUNNING_PLACEHOLDER = "(still running)";

/** 唯一的结束原因分类: 同步/后台路径共用,避免 stopReason→状态 映射写两份。 */
export function classifyOutcome(stopReason: string | undefined, promptError?: unknown): TerminalKind {
	if (stopReason === "aborted") return "killed";
	if (stopReason === "error" || promptError) return "failed";
	return "completed";
}

/** 命中轮数上限时前置到回传文本的警告。背景: 命中上限时 loop 是正常 agent_end,
 * 最后一条 assistant 的 stopReason 是 "stop",与自然结束无法区分,只能用
 * assistantMessages >= turnLimit 反推;不讲清楚的话主模型会把半截报告当完整结论用。 */
export function turnLimitWarning(limit: number): string {
	return `[warning] Subagent stopped at its turn limit (${limit} turns) — the report below may be incomplete. Narrow the task and re-dispatch, or raise LINGCODE_SUBAGENT_MAX_TURNS.`;
}

/** 从子会话消息里提取最终助手文本与结束原因。 */
export function extractOutcome(messages: AgentMessage[]): {
	finalText: string;
	stopReason?: string;
	errorMessage?: string;
} {
	let finalText = "";
	let stopReason: string | undefined;
	let errorMessage: string | undefined;
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role !== "assistant") continue;
		if (stopReason === undefined) {
			stopReason = msg.stopReason;
			errorMessage = msg.errorMessage;
		}
		if (!finalText) {
			for (const part of msg.content) {
				if (part.type === "text" && part.text.trim()) {
					finalText = part.text;
					break;
				}
			}
		}
		if (finalText && stopReason !== undefined) break;
	}
	return { finalText, stopReason, errorMessage };
}

/** 共享截断核(truncateText 与 previewResult 的 slice+计数重复已漂移,
 *  收口一处,两个调用点各自传尾注)。 */
function truncateAt(text: string, cap: number, note: (omitted: number) => string): string {
	if (text.length <= cap) return text;
	return `${text.slice(0, cap)}\n${note(text.length - cap)}`;
}

export function truncateText(text: string, cap: number): string {
	// 双换行是仓内既有约定,previewResult 系单换行故 note 不带 \n。
	return truncateAt(text, cap, (omitted) => `\n[Output truncated: ${omitted} chars omitted.]`);
}

export interface SubTask {
	id: string;
	/** 运行结束后置 undefined,释放子会话(全部 transcript + 运行时)给 GC。 */
	session?: AgentSession;
	status: "running" | TerminalKind;
	/** 主模型给的短描述(展示用)。 */
	description: string;
	agentName: string;
	startedAt: number;
	/** 生效的轮数上限(agent 定义或 DEFAULT_MAX_TURNS),后台收尾时反推是否命中。 */
	turnLimit: number;
	durationMs?: number;
	/** 完成后缓存的最终文本(已截断),供 MessageAgent 回读。 */
	result?: string;
	errorMessage?: string;
	/** 通知投递时刻: <task-notification> 消息 message_end(真正进入会话上下文)后置位。
	 *  置位依据"已注入"而非"已发送"——队列被清(用户 Esc)/消息滞留未注入时不置位,
	 *  下一个注入点自愈重投(see pendingNotify)。 */
	deliveredAt?: number;
	/** 结果消费时刻: MessageAgent 读回全文,或模型 Read 任务 output 文件。置位后不再投递通知。 */
	consumedAt?: number;
	/** 终态时刻(排序投递批次用,与 startedAt/终态耗时区分)。 */
	endedAt?: number;
	/** 任务产物文件路径(父会话目录下 <taskId>.output);同步/后台终态各写一次,
	 *  通知与历史消息里的路径永远可 Read(注册表 200 条淘汰不影响文件)。 */
	outputPath?: string;
}

/** 终态任务 → 文本。通知与 MessageAgent 回读共用,避免同一事件两种措辞漂移。
 *  failed/killed 若留下了半截产出(超时前已写出的内容)也一并回传 —— 它是不完整证据,
 *  不是结论,但比只回一句失败原因有用得多(调用方据此只补缺口,而不是整轮重派)。 */
export function taskOutcomeText(task: SubTask): string {
	switch (task.status) {
		case "completed":
			return task.result ?? "(no output)";
		case "failed":
			return `Task failed: ${task.errorMessage ?? "unknown error"}${
				task.result
					? `\n\nPartial output produced before the failure (incomplete evidence, not a conclusion):\n${task.result}`
					: ""
			}`;
		case "killed":
			return `Task was killed${task.errorMessage ? `: ${task.errorMessage}` : ""}.${
				task.result
					? `\n\nPartial output produced before it was stopped (incomplete evidence, not a conclusion):\n${task.result}`
					: ""
			}`;
		default:
			return STILL_RUNNING_PLACEHOLDER;
	}
}

/** 通知内 result 预览截断(指针化): 全文经 outputPath Read 或 MessageAgent 取。
 *  截断尾注按产出通道分流: 有 output 文件指向 Read,否则指回 MessageAgent ——
 *  无产物文件(父会话 inMemory/写盘失败)时不能把模型引向不存在的路径。 */
export function previewResult(text: string, cap: number, hasOutputFile: boolean): string {
	return truncateAt(text, cap, (omitted) =>
		hasOutputFile
			? `[... ${omitted} chars omitted — read the <output_file> for the full report ...]`
			: `[... ${omitted} chars omitted — call MessageAgent with the task_id for the full result ...]`,
	);
}

/** description 预览截断: 专用中性尾注——result 的两条通道尾注(Read/MessageAgent)
 *  对 description 都不成立,复用会指错通道。 */
function previewDescription(text: string, cap: number): string {
	return truncateAt(text, cap, (omitted) => `[description truncated: ${omitted} chars omitted]`);
}

/** 秒格式统一(三处字面重复 + 变体收口一处)。 */
export function formatDurationSeconds(durationMs: number | undefined): string {
	return ((durationMs ?? 0) / 1000).toFixed(1);
}

export function buildTaskNotification(task: SubTask): string {
	// 注意: 字段值未转义直嵌(伪 XML,消费者是模型不是解析器);
	// description/result 若含 </result> 等文本会破坏结构,可接受。
	// 指针化: result 只带预览 + output_file 路径,全文按需 Read —— 重复投递/批量合并时
	// 通知不再携带 100KB 级正文(避免整段正文在通知与输出两处重复进入上下文)。
	// description 无 schema 上限: 与 result 同 cap 截断,防极端长描述把合并
	// 通知单条撑到批预算之外(首任务无条件入批)。
	return [
		"<task-notification>",
		`<task_id>${task.id}</task_id>`,
		`<status>${task.status}</status>`,
		`<description>${previewDescription(task.description, RESULT_PREVIEW_CAP)}</description>`,
		`<agent>${task.agentName}</agent>`,
		`<duration_seconds>${formatDurationSeconds(task.durationMs)}</duration_seconds>`,
		...(task.outputPath ? [`<output_file>${task.outputPath}</output_file>`] : []),
		"<result>",
		previewResult(taskOutcomeText(task), RESULT_PREVIEW_CAP, Boolean(task.outputPath)),
		"</result>",
		"</task-notification>",
	].join("\n");
}
