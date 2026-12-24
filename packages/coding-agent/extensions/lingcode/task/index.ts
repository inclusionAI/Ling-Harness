/**
 * task/index.ts — V2 task 插件入口(内部多工具,不依赖 subagent)。
 *
 * - `registerTool` ×4:TaskCreate / TaskGet / TaskUpdate / TaskList(TypeBox schema + execute 返 text/details)
 * - reconstructState(session_start/session_tree):扫 toolResult details 回放
 * - 周期 reminder(pi.on context):
 *   节流 10/10,距上次 TaskCreate/Update ≥10 turn 且距上次 reminder ≥10 turn → 注入文案 "task tools haven't been
 *   used recently..." + 现有 task 列表。默认开启,env LINGCODE_TASK_REMINDER=off 关(文案在 prompts.ts,不精简)。
 * - detectCycle:addBlocks/addBlockedBy DFS 环检测防循环依赖卡死
 * - 生命周期(本分支:HWM/清轮):
 *   全完成 5s 窗到期复核仍全完成 → resetTaskList(清+HWM 归零, 新轮
 *   ID 从 1) + 落 taskRoundReset CustomEntry 供回放收敛; 手动全删空
 *   (store 侧)同视为清轮; 窗口内新建任务即放弃本次清轮
 * - verification nudge:TaskUpdate completed 全 done ≥3 无 verify 关键字且本轮未 nudge 过 → 追加一次提示(轮清轮后复位)
 *   (文案条件化指向验证工具,不硬点工具名 —— task 不知道验证插件是否装载;
 *   无验证工具时回退自跑验证,保留单 agent 可用性;
 *   关键字含 verify/verification/验证/测试,不再只认英文字面;nudgedOnce 去重避免反复标 completed 产生噪音)
 *
 * 细节修正:
 * - TaskUpdate 逐字段 diff:字段值 !==existing 才进 updates+updatedFields;无变化返 noop 文本
 *   `Task #<id> already <status> — no fields changed (do not re-mark ...)` + details.noop,不写盘(无变化不调用;noop 文本明确提示避免重复标记)
 * - nudge 去重(nudgedOnce); 同 (taskId,status) noop 重复 ≥NOOP_REMARK_WARN_THRESHOLD → `[task] WARN re-mark` 埋点(便于 RCA 诊断)
 * - TaskUpdate 正引导 / TaskCreate 鼓励拆分见 prompts.ts
 * - 不包含 allDone 强终止、TaskList 静默或 TaskList filter
 */
import { StringEnum } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionContext, logExtensionTelemetry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { TASK_PANEL_WIDGET_KEY, taskPanelComponent } from "./panel.ts";
import {
	buildTaskReminderText,
	TASK_CREATE_DESCRIPTION,
	TASK_GET_DESCRIPTION,
	TASK_LIST_DESCRIPTION,
	TASK_REMINDER_ENABLED,
	TASK_UPDATE_DESCRIPTION,
} from "./prompts.ts";
import {
	renderTaskCreateCall,
	renderTaskCreateResult,
	renderTaskGetCall,
	renderTaskGetResult,
	renderTaskListCall,
	renderTaskListResult,
	renderTaskUpdateCall,
	renderTaskUpdateResult,
} from "./render.ts";
import {
	createTask,
	getAllTasks,
	getRoundGeneration,
	getTask,
	isAllCompleted,
	listTasks,
	normalizeInline,
	replayCreate,
	replayUpdate,
	resetTaskList,
	type TaskRecord,
	type TaskStatus,
	type TaskUpdateInput,
	updateTask,
} from "./tasks-store.ts";

/**
 * session 重建:扫 branch 所有 toolResult(TaskCreate/TaskUpdate)按序回放
 * create/update; `taskRoundReset` CustomEntry(live 侧 5s 全完成清轮的落痕)
 * 回放时同步 resetTaskList —— CustomEntry 在 getBranch 里按写入顺序出现,
 * 恢复态与 live session 收敛(含 HWM 归零的 ID 从 1 重开)。
 * 逐消息镜像清表规则会把"清表附近 reopen"的合法序列吞掉, 故不这么做。
 */
const reconstructState = (ctx: ExtensionContext) => {
	// session 内分支切换(session_tree)不派发 session_shutdown: 旧分支武装的
	// 清轮 timer 若留着, 会按残余毫秒数到点清掉新分支的轮(并把
	// taskRoundReset entry 写进新分支)。先作废, 再按新分支重排。
	cancelRoundResetTimer();
	resetTaskList();
	nudgedOnce = false;
	reMarkCount.clear();
	lastRoundGeneration = getRoundGeneration();
	lastReminderCallCount = -1;
	contextCallCount = 0;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "custom") {
			if (entry.customType === TASK_ROUND_RESET_ENTRY_TYPE) resetTaskList();
			continue;
		}
		if (entry.type !== "message") continue;
		const msg = entry.message as { role?: string; toolName?: string; details?: unknown };
		if (msg.role !== "toolResult") continue;
		const details = (msg.details ?? {}) as { taskId?: string; input?: unknown; error?: unknown };
		// 被拒的 TaskUpdate(环检测等)也带着原始 input, 但从未生效 —— 回放它
		// 会把 live 拒绝掉的循环依赖物化(replayUpdate 不再检环)。
		if (details.error !== undefined) continue;
		if (msg.toolName === "TaskCreate" && details.taskId && details.input) {
			replayCreate(details.taskId, details.input as Omit<TaskRecord, "id">);
		} else if (msg.toolName === "TaskUpdate" && details.taskId && details.input) {
			replayUpdate(details.taskId, details.input as TaskUpdateInput);
		}
	}
	// 回放路径不经过 execute,收口在此(刷新点之一;spinner 联动同源)。
	spinnerMessage = undefined;
	lastTaskCtx = ctx;
	refreshTaskWidget(ctx);
	refreshTaskSpinner(ctx);
	// 恢复后旧轮可能就是全完成: 重排 5s 清轮窗(与 live 一致)
	scheduleOrCancelRoundReset();
};

// verification 中文盲点修正:含 verify/verification/验证/测试 任一即视为验证步骤,不触发 nudge
const VERIFY_RE = /(verif|verify|验证|测试)/i;

// nudge 去重:本轮已触发过 verification nudge,不再重复追加(避免反复标 completed 产生噪音);
// 轮边界复位(nudgedOnce / reMarkCount 都按轮, 不按 session —— 见 syncRoundGeneration)
let nudgedOnce = false;

//  noop 埋点:同 (taskId,status) 重复 noop 计数,≥阈值告警便于 RCA 诊断
const reMarkCount = new Map<string, number>();
const NOOP_REMARK_WARN_THRESHOLD = 3;

/**
 * 轮代数快照(session ≠ round):本 merge 引入 session 内清轮(5s 窗 / 手动全删空)
 * 后,单个 session 会跨多轮,上面两个计数必须 per-round 复位 —— 否则第 1 轮
 * nudge 过后后续轮永远拿不到验证提醒;新轮 ID 从 1 重开还会继承旧轮
 * (taskId,status) 的 reMark 计数,提前误报 WARN。比对点在 TaskUpdate 入口。
 */
let lastRoundGeneration = 0;

/** 轮变了 → 复位 per-round 计数(TaskUpdate 入口调用,早于任何读取)。 */
const syncRoundGeneration = (): void => {
	const generation = getRoundGeneration();
	if (generation === lastRoundGeneration) return;
	lastRoundGeneration = generation;
	nudgedOnce = false;
	reMarkCount.clear();
};

// 周期 reminder 节流(10/10):距上次 TaskCreate/Update / 距上次 reminder 的 assistant turn 数
const TURNS_SINCE_WRITE = 10;
const TURNS_BETWEEN_REMINDERS = 10;
let lastReminderCallCount = -1;
let contextCallCount = 0;

/** 从后往前扫,找最近一次 TaskCreate/TaskUpdate toolCall,数之后的 assistant turn。 */
const turnsSinceLastTaskTool = (messages: ReadonlyArray<{ role?: string; content?: unknown }>): number => {
	let turns = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m.role !== "assistant") continue;
		const content = m.content;
		if (!Array.isArray(content)) continue;
		const hasTaskTool = content.some(
			(b) =>
				typeof b === "object" &&
				b !== null &&
				(b as { type?: string; name?: string }).type === "toolCall" &&
				((b as { name?: string }).name === "TaskCreate" || (b as { name?: string }).name === "TaskUpdate"),
		);
		if (hasTaskTool) break;
		turns++;
	}
	return turns;
};

// ── TUI 面板与 spinner 联动 ────
// 面板显隐两态:默认展开 —— TaskCreate/Update 触发
// 自动展开并保持(展开态由进程内标志记忆);收起是
// 用户显式行为(alt+t),收起即完全隐藏(无折叠汇总单行)。
let panelExpanded = true;
// spinner 联动节流:派生文案与上次一致即不调 setWorkingMessage(避免每次
// tool_result 都重设流式 loader 文案)。
let spinnerMessage: string | undefined;

/** UI 通道收口:headless(noOpUIContext)下 setWidget/setWorkingMessage 是 no-op,
 *  无需 mode 守卫;ctx.ui 缺失(测试假 ctx)同样安全跳过。stale ctx
 *  (会话替换/重载瞬间)静默 —— 下次事件用新 ctx 重挂。 */
const withUi = (ctx: ExtensionContext | undefined, run: (ui: ExtensionContext["ui"]) => void): void => {
	const ui = ctx?.ui;
	if (!ui) return;
	try {
		run(ui);
	} catch {
		// stale ctx 等瞬态:静默,下个事件自愈。
	}
};

/** 面板刷新:0 任务或用户收起时隐藏 widget;否则挂展开清单。 */
const refreshTaskWidget = (ctx: ExtensionContext | undefined): void => {
	withUi(ctx, (ui) => {
		const tasks = listTasks();
		if (tasks.length === 0 || !panelExpanded) {
			ui.setWidget(TASK_PANEL_WIDGET_KEY, undefined);
			return;
		}
		// factory 每次 setWidget 重建并捕获当前快照;theme 由 interactive-mode
		// 注入,重挂即取最新(组件恒为展开形态,收起=卸下 widget)。
		const snapshot = tasks;
		// terminalRows 在 factory 时刻读取(刷新粒度,行数自适应);
		// now 交给 completedAt flash 排序,同刻取值。
		ui.setWidget(TASK_PANEL_WIDGET_KEY, (_tui, theme) =>
			taskPanelComponent(snapshot, theme, {
				now: Date.now(),
				terminalRows: process.stdout.rows ?? 80,
			}),
		);
	});
};

/**
 * spinner 联动(恰有一个 in_progress → activeForm ?? subject;
 * 0 个或多于 1 个 → 恢复默认文案)。
 */
const refreshTaskSpinner = (ctx: ExtensionContext): void => {
	withUi(ctx, (ui) => {
		const inProgress = listTasks().filter((t) => t.status === "in_progress");
		const next = inProgress.length === 1 ? (inProgress[0].activeForm ?? inProgress[0].subject) : undefined;
		if (next === spinnerMessage) return;
		spinnerMessage = next;
		if (next === undefined) ui.setWorkingMessage();
		else ui.setWorkingMessage(next);
	});
};

// ── 5s 全完成清轮窗(生命周期层)────
/** 清轮落痕 entry(live 清轮只发生在 timer 到期; 回放按序消费, 见 reconstructState)。 */
const TASK_ROUND_RESET_ENTRY_TYPE = "taskRoundReset";

/** 全 completed 后的 5s 窗。 */
const HIDE_AFTER_ALL_DONE_MS = 5000;

let roundResetTimer: ReturnType<typeof setTimeout> | undefined;
/** 最近一次 task 事件的 ctx(reset 后据此刷新面板; stale 由 withUi 兜住)。 */
let lastTaskCtx: ExtensionContext | undefined;
/** default(pi) 注入(pi.appendEntry 清轮落痕用; 模块态, 多实例以最后注册为准)。 */
let roundResetPi: ExtensionAPI | undefined;

/** 作废未到期的清轮 timer(session 边界/树内分支切换/session_shutdown)。 */
const cancelRoundResetTimer = (): void => {
	if (!roundResetTimer) return;
	clearTimeout(roundResetTimer);
	roundResetTimer = undefined;
};

/** 逐次 task 事件复核: 全完成且未排 timer → 排一次性 5s timer; 有未完成 → 取消。 */
const scheduleOrCancelRoundReset = (): void => {
	if (isAllCompleted(1)) {
		if (roundResetTimer) return;
		roundResetTimer = setTimeout(() => {
			roundResetTimer = undefined;
			// 到期复核: 窗口内开新任务(未全完成)→ 不清
			if (!isAllCompleted(1)) return;
			// 清轮 + 落 taskRoundReset entry(transcript 是恢复态唯一
			// 载体, 不落痕回放发散; 写失败不阻断清轮)。store 侧含
			// 手动全删空清轮路径(无 UI 依赖, 那条不用 entry —— deleted
			// 记录天然随 transcript 回放)
			resetTaskList();
			try {
				roundResetPi?.appendEntry(TASK_ROUND_RESET_ENTRY_TYPE, {});
			} catch (e) {
				logExtensionTelemetry(
					`[task] round-reset entry WRITE FAILED: ${e instanceof Error ? e.message : String(e)}`,
				);
			}
			refreshTaskWidget(lastTaskCtx);
		}, HIDE_AFTER_ALL_DONE_MS);
	} else {
		// 有未完成任务: 取消未到期 timer
		cancelRoundResetTimer();
	}
};

export default function (pi: ExtensionAPI): void {
	roundResetPi = pi;
	pi.on("session_start", async (_e, ctx) => reconstructState(ctx));
	pi.on("session_tree", async (_e, ctx) => reconstructState(ctx));

	// ── TUI 刷新点 ────
	// tool_result:4 个任务工具的 result 落地后重挂面板;spinner 联动对全部
	// tool_result 重算(spinner 文案在任何活动期间都反映当前 in_progress
	// 任务),变更检测节流保证幂等。
	const TASK_TOOL_NAMES = ["TaskCreate", "TaskGet", "TaskUpdate", "TaskList"];
	pi.on("tool_result", (e, ctx) => {
		if (TASK_TOOL_NAMES.includes(e.toolName)) {
			lastTaskCtx = ctx;
			// 建/改任务自动展开(用户手动收起后,下一次任务活动重新展开)。
			if (e.toolName === "TaskCreate" || e.toolName === "TaskUpdate") {
				panelExpanded = true;
			}
			refreshTaskWidget(ctx);
			// 生命周期: 全完成排 5s 清轮窗(与 panelExpanded 无关, 收起时照常清)
			scheduleOrCancelRoundReset();
		}
		refreshTaskSpinner(ctx);
	});

	// session 结束清掉未到期 timer, 防迟到 reset 误写进下个会话分支
	pi.on("session_shutdown", () => {
		lastTaskCtx = undefined;
		// 同 cwd 多 runtime(embedded host)下 last-wins: 释放旧 API 引用,
		// 防已结束会话的整会话图被下一个注册覆盖前的迟到 fire 用到。
		roundResetPi = undefined;
		cancelRoundResetTimer();
	});

	// run 边界统一恢复默认 spinner,clean 跨 run 残留覆盖。
	pi.on("agent_settled", (_e, ctx) => {
		withUi(ctx, (ui) => {
			if (spinnerMessage === undefined) return;
			spinnerMessage = undefined;
			ui.setWorkingMessage();
		});
	});

	// 面板显隐切换(展开=唯一形态,收起=卸下):alt+t(ctrl+t 被
	// app.thinking.toggle 占用,默认改 alt+t)/
	// /tasks 命令,同一开关。
	const toggleTaskPanel = (ctx: ExtensionContext): void => {
		panelExpanded = !panelExpanded;
		refreshTaskWidget(ctx);
	};
	pi.registerShortcut("alt+t", {
		description: "Toggle task panel visibility (expanded/hidden)",
		handler: (ctx) => {
			toggleTaskPanel(ctx);
		},
	});
	pi.registerCommand("tasks", {
		description: "Toggle task panel visibility (expanded/hidden)",
		handler: async (_args, ctx) => {
			toggleTaskPanel(ctx);
		},
	});

	// ── 周期 reminder(pi.on context)────
	// 默认开启(TASK_REMINDER_ENABLED),env LINGCODE_TASK_REMINDER=off 关。节流 10/10:距上次 TaskCreate/Update 的 assistant turn
	// ≥10 且距上次 reminder ≥10 → pi.sendSystemMessage 持久化 role:"system" 消息进 state.messages 后不删除(reminder 累积
	// 留在消息历史)。线上形态按 provider 能力分叉: openai-completions/mistral 有中段 system 分支原样透传
	// (原生中段 system 形态); anthropic-messages 无该分支, 走 user + <system-reminder> 回退形态
	// (见 pi-ai api/system-reminder.ts), 不再静默丢提醒。
	// listTasks() 全列;空列表也注入 preamble。
	pi.on("context", async (event) => {
		if (!TASK_REMINDER_ENABLED) return undefined;
		const tasks = listTasks();
		contextCallCount++;
		const sinceWrite = turnsSinceLastTaskTool(event.messages as ReadonlyArray<{ role?: string; content?: unknown }>);
		const sinceReminder = lastReminderCallCount === -1 ? Infinity : contextCallCount - lastReminderCallCount;
		if (sinceWrite >= TURNS_SINCE_WRITE && sinceReminder >= TURNS_BETWEEN_REMINDERS) {
			lastReminderCallCount = contextCallCount;
			const text = buildTaskReminderText(tasks);
			const doneN = tasks.filter((t) => t.status === "completed").length;
			// 持久化 role:"system" 进 state.messages(不删除,reminder 留在消息历史累积)。streaming 中 defer 到本轮结束
			// append(agent-session._appendSystemMessage),下轮起随上下文发模型: 支持中段 system 的 provider 透传,
			// anthropic-messages 转 user + <system-reminder>。
			pi.sendSystemMessage(text);
			logExtensionTelemetry(`[task] reminder persisted total=${tasks.length} done=${doneN}`);
		}
		return undefined;
	});

	logExtensionTelemetry(`[task] v2 plugin loaded; reminder=${TASK_REMINDER_ENABLED ? "on" : "off"}`);

	// ── TaskCreate ─────────────────────────────────────────────────────────────
	pi.registerTool({
		name: "TaskCreate",
		label: "TaskCreate",
		description: TASK_CREATE_DESCRIPTION,
		parameters: Type.Object({
			subject: Type.String({ minLength: 1, description: "A brief title for the task" }),
			description: Type.String({ minLength: 1, description: "What needs to be done" }),
			activeForm: Type.Optional(
				Type.String({
					description: 'Present continuous form shown in spinner when in_progress (e.g., "Running tests")',
				}),
			),
			metadata: Type.Optional(
				Type.Record(Type.String(), Type.Unknown(), { description: "Arbitrary metadata to attach to the task" }),
			),
		}),
		async execute(_toolCallId, params) {
			const id = createTask({
				subject: params.subject,
				description: params.description,
				activeForm: params.activeForm,
				metadata: params.metadata,
			});
			return {
				// 回显归一后的值(与 TaskList/TaskGet 读回单一口径), 否则模型记忆的
				// 原文与一切读回不同, raw 重发概率天然高(TaskUpdate diff 见 normalizeInline)
				content: [{ type: "text", text: `Task #${id} created successfully: ${normalizeInline(params.subject)}` }],
				details: {
					taskId: id,
					input: {
						subject: params.subject,
						description: params.description,
						activeForm: params.activeForm,
						metadata: params.metadata,
						status: "pending",
						owner: undefined,
						blocks: [],
						blockedBy: [],
					},
				},
			};
		},
		renderCall: (args, theme) => renderTaskCreateCall(args, theme),
		renderResult: (result, options, theme) => renderTaskCreateResult(result, options, theme),
	});

	// ── TaskGet ────────────────────────────────────────────────────────────────
	pi.registerTool({
		name: "TaskGet",
		label: "TaskGet",
		description: TASK_GET_DESCRIPTION,
		parameters: Type.Object({
			taskId: Type.String({ minLength: 1, description: "The ID of the task to retrieve" }),
		}),
		async execute(_toolCallId, params) {
			const t = getTask(params.taskId);
			const details = { taskId: params.taskId, notFound: !t, task: t };
			if (!t) {
				return {
					content: [{ type: "text", text: "Task not found" }],
					details,
				};
			}
			const lines = [`Task #${t.id}: ${t.subject}`, `Status: ${t.status}`, `Description: ${t.description}`];
			if (t.blockedBy.length > 0) lines.push(`Blocked by: ${t.blockedBy.map((id) => `#${id}`).join(", ")}`);
			if (t.blocks.length > 0) lines.push(`Blocks: ${t.blocks.map((id) => `#${id}`).join(", ")}`);
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details,
			};
		},
		renderCall: (args, theme) => renderTaskGetCall(args, theme),
		renderResult: (result, options, theme) => renderTaskGetResult(result, options, theme),
	});

	// ── TaskUpdate ─────────────────────────────────────────────────────────────
	pi.registerTool({
		name: "TaskUpdate",
		label: "TaskUpdate",
		description: TASK_UPDATE_DESCRIPTION,
		parameters: Type.Object({
			taskId: Type.String({ minLength: 1, description: "The ID of the task to update" }),
			status: Type.Optional(
				StringEnum(["pending", "in_progress", "completed", "deleted"] as const, {
					description: "New status for the task",
				}),
			),
			subject: Type.Optional(Type.String({ description: "New subject for the task" })),
			description: Type.Optional(Type.String({ description: "New description for the task" })),
			activeForm: Type.Optional(
				Type.String({
					description: 'Present continuous form shown in spinner when in_progress (e.g., "Running tests")',
				}),
			),
			owner: Type.Optional(Type.String({ description: "New owner for the task" })),
			addBlocks: Type.Optional(Type.Array(Type.String(), { description: "Task IDs that this task blocks" })),
			addBlockedBy: Type.Optional(Type.Array(Type.String(), { description: "Task IDs that block this task" })),
			metadata: Type.Optional(
				Type.Record(Type.String(), Type.Unknown(), {
					description: "Metadata keys to merge into the task. Set a key to null to delete it.",
				}),
			),
		}),
		async execute(_toolCallId, params) {
			// 轮变了(上一轮被 5s 窗/全删空清掉)→ 先复位 per-round 计数再读。
			syncRoundGeneration();
			// reconstruct 忠实重放用:完整请求字段(无关 diff)
			const reqInput: TaskUpdateInput = {};
			if (params.subject !== undefined) reqInput.subject = params.subject;
			if (params.description !== undefined) reqInput.description = params.description;
			if (params.activeForm !== undefined) reqInput.activeForm = params.activeForm;
			if (params.owner !== undefined) reqInput.owner = params.owner;
			if (params.metadata !== undefined) reqInput.metadata = params.metadata;
			if (params.status !== undefined) reqInput.status = params.status as TaskStatus;
			if (params.addBlocks !== undefined) reqInput.addBlocks = params.addBlocks;
			if (params.addBlockedBy !== undefined) reqInput.addBlockedBy = params.addBlockedBy;

			// deleted 单独处理(status=deleted 直接删,不参与 diff)
			if (params.status === "deleted") {
				const r = updateTask(params.taskId, { status: "deleted" });
				if ("error" in r && r.error) {
					return {
						content: [{ type: "text", text: r.error }],
						details: { taskId: params.taskId, error: r.error },
					};
				}
				return {
					content: [{ type: "text", text: `Task #${params.taskId} deleted` }],
					details: { taskId: params.taskId, deleted: true, input: reqInput },
				};
			}

			// 取 latest(验存在 + diff 比较)
			const existing = getTask(params.taskId);
			if (!existing) {
				return {
					content: [{ type: "text", text: "Task not found" }],
					details: { taskId: params.taskId, notFound: true },
				};
			}

			// 每字段 !== existing 才进 updates + updatedFields
			const updates: TaskUpdateInput = {};
			const updatedFields: string[] = [];
			let statusChange: { from: string; to: string } | undefined;
			// 与存储口径一致:store 落盘前 normalizeInline(`\s+`→单空格), 入参先归一
			// 再比 —— 否则含空白 run 的同值重发永远判"已变更", noop 分支不可达。
			if (params.subject !== undefined && normalizeInline(params.subject) !== existing.subject) {
				updates.subject = params.subject;
				updatedFields.push("subject");
			}
			if (params.description !== undefined && params.description !== existing.description) {
				updates.description = params.description;
				updatedFields.push("description");
			}
			if (params.activeForm !== undefined && normalizeInline(params.activeForm) !== existing.activeForm) {
				updates.activeForm = params.activeForm;
				updatedFields.push("activeForm");
			}
			if (params.owner !== undefined && params.owner !== existing.owner) {
				updates.owner = params.owner;
				updatedFields.push("owner");
			}
			if (params.metadata !== undefined) {
				updates.metadata = params.metadata;
				updatedFields.push("metadata");
			}
			if (params.status !== undefined && params.status !== existing.status) {
				updates.status = params.status as TaskStatus;
				updatedFields.push("status");
				statusChange = { from: existing.status, to: params.status };
			}
			// 依赖边只加新边(新边走 store 内 detectCycle 环检测)
			if (params.addBlocks?.length) {
				const newBlocks = params.addBlocks.filter((id) => !existing.blocks.includes(id));
				if (newBlocks.length > 0) {
					updates.addBlocks = newBlocks;
					updatedFields.push("blocks");
				}
			}
			if (params.addBlockedBy?.length) {
				const newBlockedBy = params.addBlockedBy.filter((id) => !existing.blockedBy.includes(id));
				if (newBlockedBy.length > 0) {
					updates.addBlockedBy = newBlockedBy;
					updatedFields.push("blockedBy");
				}
			}

			// noop:无任何字段变化 → 不写盘,返显式 noop 文本给出明确负反馈(无变化不调用 + 尾空,另补强显式提示)
			if (updatedFields.length === 0) {
				const curStatus = existing.status;
				const key = `${params.taskId}:${curStatus}`;
				const count = (reMarkCount.get(key) ?? 0) + 1;
				reMarkCount.set(key, count);
				//  埋点:同 (taskId,status) 重复 noop ≥阈值告警(便于 RCA 诊断)
				if (
					count >= NOOP_REMARK_WARN_THRESHOLD &&
					(count === NOOP_REMARK_WARN_THRESHOLD || count % NOOP_REMARK_WARN_THRESHOLD === 0)
				) {
					logExtensionTelemetry(`[task] WARN re-mark #${params.taskId} ${curStatus} x${count} (no-change loop)`);
				}
				const text = `Task #${params.taskId} already ${curStatus} — no fields changed (do not re-mark ${curStatus}; to verify run tests, to resume set in_progress with a reason)`;
				return {
					content: [{ type: "text", text }],
					details: { taskId: params.taskId, input: reqInput, noop: true, status: curStatus, reMarkCount: count },
				};
			}

			// 有变化:调 store apply(store 内 detectCycle + blocks 镜像 + completed 解锁)
			const result = updateTask(params.taskId, updates);
			if ("error" in result && result.error) {
				return {
					content: [{ type: "text", text: result.error }],
					details: { taskId: params.taskId, error: result.error, input: reqInput },
				};
			}
			const task = result as TaskRecord;

			// 正常文本(Updated task #<id> <fields>)
			let text = `Updated task #${task.id} ${updatedFields.join(", ")}`;

			const details: Record<string, unknown> = {
				taskId: task.id,
				input: reqInput,
				updatedFields,
				statusChange,
			};

			// verification nudge:本次 status→completed 且全 done ≥3 且
			// 无 verify/验证/测试 任务且本轮未触发过 → 追加一次(避免反复标 completed 产生噪音)
			if (
				updates.status === "completed" &&
				!nudgedOnce &&
				isAllCompleted(3) &&
				!getAllTasks().some((t) => VERIFY_RE.test(t.subject) || VERIFY_RE.test(t.description ?? ""))
			) {
				// nudge 不硬点任何工具名(task 不知道验证插件是否装载):条件式指引 + 自跑 fallback,
				// 任何插件组合下都不指向未注册的工具。
				text +=
					"\n\nNOTE: You just closed out 3+ tasks and none was a verification step. Before writing your final summary, verify the work independently — if a verification tool is available, call it and act on its verdict, and do not self-assign PARTIAL by listing caveats in your summary. (If no verification tool is available, run tests / build / self-check yourself before ending your turn.)";
				details.verificationNudge = true;
				nudgedOnce = true;
			}

			return { content: [{ type: "text", text }], details };
		},
		renderCall: (args, theme) => renderTaskUpdateCall(args, theme),
		renderResult: (result, options, theme) => renderTaskUpdateResult(result, options, theme),
	});

	// ── TaskList ────────────────────────────────────────────────────────────────
	pi.registerTool({
		name: "TaskList",
		label: "TaskList",
		description: TASK_LIST_DESCRIPTION,
		parameters: Type.Object({}),
		async execute(_toolCallId, _params) {
			// 全列 summary(blockedBy 过滤已 completed;无 filter),空 → "No tasks found"
			const list = listTasks();
			if (list.length === 0) {
				return {
					content: [{ type: "text", text: "No tasks found" }],
					details: { empty: true, tasks: [] },
				};
			}
			const lines = list.map((t) => {
				const owner = t.owner ? ` (${t.owner})` : "";
				const blocked =
					t.blockedBy.length > 0 ? ` [blocked by ${t.blockedBy.map((id) => `#${id}`).join(", ")}]` : "";
				return `#${t.id} [${t.status}] ${t.subject}${owner}${blocked}`;
			});
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { empty: false, tasks: list },
			};
		},
		renderCall: (_args, theme) => renderTaskListCall(theme),
		renderResult: (result, options, theme) => renderTaskListResult(result, options, theme),
	});
}
