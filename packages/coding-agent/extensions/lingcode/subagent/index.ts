/**
 * Subagent Extension — 通用委派子代理(支持同步与后台/通信)。
 *
 * 本插件是纯通用委派 —— verification 角色及其运行保障已移除,
 * subagent-side 零 verification 感知;与 verification-v2 可任意组合装载。
 *
 * (子代理 = 同一套 agent loop + 隔离上下文 + 裁剪工具池 + 独立消息数组),定义发现/渲染/
 * 信任确认沿用了本仓 examples/extensions/subagent/ 的做法,但本实现为 in-process:
 * 工具 execute 内部用公开 SDK createAgentSession 再开一个独立会话,对 core 只是一次普通工具调用。
 *
 * 模块布局(职责边界,新机制按此归位):
 * - constants.ts: 共享常量与 env 解析;
 * - agents.ts: agent 定义类型、内置定义(Explore/general-purpose)、文件定义发现与合并;
 * - session.ts: 子会话工厂、模型/工具白名单解析、深度计数;
 * - tasks.ts: SubTask 注册表类型、终态分类、outcome 提取、通知构建;
 * - render.ts: TUI 展示辅助与 renderCall/renderResult 实现;
 * - prompts.ts: 委派引导(promptGuidelines)、Agent 工具描述、参数 schema;
 * - index.ts(本文件): 信任确认、任务注册表与后台运行、4 个工具注册(Agent/MessageAgent/SubagentList/TaskStop)。
 *
 * 装载(与其他内置插件对齐,装载即生效,两层关闭手段,任一关即零影响):
 * 1. 内置插件装载门: LINGCODE_EXTENSIONS=1 或 LINGCODE_ENABLE_EXTENSIONS=subagent(core 既有);
 * 2. --no-extensions / noExtensions(core 既有)。
 *
 * 防坑清单落实:
 * - 子会话 resourceLoader 传 noExtensions 的 DefaultResourceLoader → 不递归加载插件(含 Agent 自己),杜绝套娃;
 *   另加 globalThis 深度计数兜底;
 * - 子会话不 bindExtensions/不接交互 UI,进度只走 subscribe() 事件;
 * - Agent 是插件工具,子会话无插件 → 天然不进子代理工具池(单层);
 * - 同步模式子会话接工具 signal(ESC 一起停);后台模式不接 signal,
 *   只受 TaskStop 与 session_shutdown 控制——否则主会话 ESC 会误杀后台任务。
 *
 * 子会话系统提示词: agent 定义正文经 loader 的 systemPrompt 选项走 buildSystemPrompt 的
 * customPrompt 路径(agent-session.ts _rebuildSystemPrompt),整体替换默认提示词,
 * 项目上下文文件(AGENTS.md)与 cwd 照常附加。
 *
 * 后台与通信(状态投影式通知):
 * - run_in_background=true: 建任务入注册表立即返回,子会话在后台 promise 里跑;
 * - 终态产物写 <taskId>.output 文件(位于父会话文件同目录——默认配置下与子会话 jsonl 同目录;
 *   自定义 sessionDir 时两者分居,消费点均持绝对路径),通知/历史里的路径永远可 Read;
 * - 通知是注册表状态的投影而非完成时刻的入队事件: 注入点(turn_end/agent_settled/idle 收尾)
 *   实时查询「terminal && !deliveredAt && !consumedAt」合并为单条 CustomMessage 投递
 *   (deliverAs:"steer" —— agent-loop 每 turn 末轮询、下一次模型调用前注入,busy 期间可达;
 *   旧 followUp 语义只在 agent 停止边界 drain,主会话连续 tool loop 时通知不可达,
 *   可能导致分钟级延迟 + 模型被迫 sleep 轮询/MessageAgent 催收);
 * - deliveredAt 只在通知 message_end(真正进入会话上下文)时置位 → Esc 清队列/崩溃丢投/
 *   fork 后下一个注入点自愈重投(所有通道一律如此,不盲盖;后 aborted
 *   settle 也改走 nextTurn: 静止会话的 steer 通道 message_end 不达扩展层,旧发送点盲盖
 *   在 fire-and-forget send 异步失败时会永久丢通知);consumedAt 由 MessageAgent 全文读取/
 *   模型 Read output 文件(与内置 Read 同基准解析路径)置位(失败 Read 不算消费)
 *   → 已消费结果不再推二次;
 * - agent_settled 的 aborted / run 末轮 error 不唤起会话(用户主动中止后不自动续跑;error
 *   轮不对其 provider 再起无人请求的模型轮)→ nextTurn 静默停放,随下次用户交互送达;
 * - MessageAgent: 运行中 → session.steer(); 已结束 → 回读缓存结果;
 * - 终态登记走 CustomEntry(subagentTaskOutcome 全量 + subagentTaskDelta 时间戳,不进 LLM
 *   context),session_start/session_tree 按字段合并 fold 重建;**置终态即同步 finalize**
 *   (shutdown/timeout/TaskStop 钩子逐处前置,files+entry 在 runner 仍 active 时落盘——
 *   teardownCurrent 的同步 dispose 会把 stale 收尾的 pi 调用全部 assertActive 吞掉);
 * - session_shutdown(退出/重载/换会话)仍中止运行中后台任务/killed 当场登记;旧
 *   suppressNotifications 已删(原先"永久静默"是 reload 后 bug)。
 *
 * steer 语义已核实: 入队后由 agent-loop 在每 turn 末轮询、下一次模型调用前注入
 * (agent-loop.ts:262/185),不打断进行中的工具;followUp 仅在 agent 即将停止时追加新一轮。
 * 已实现: SubagentList / TaskStop。
 * SubagentList 不叫 TaskList: task 插件已占用该名,同开会触发工具冲突并 process.exit(1)。
 *
 * 委派引导: 系统提示 / 工具描述 / 角色 whenToUse 共用同一政策(有界切片、先探再派、brief 自立)。
 *
 * 护栏:
 * - hitTurnLimit: 命中轮数上限时 stopReason 无法区分,反推后在回传/通知里前置半截警告;
 * - 并发软上限 MAX_CONCURRENT_TASKS(LINGCODE_SUBAGENT_MAX_CONCURRENT, 默认 3);
 * - 拒绝文案一律"原因 + 出路"(避免模型原地重试死循环)。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { uuidv7 } from "@earendil-works/pi-agent-core";
import {
	type AgentSession,
	type AgentSessionEvent,
	type ExtensionAPI,
	type ExtensionContext,
	logExtensionTelemetry,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveReadProbePath } from "../shared/read-probe.ts";
import { type AgentDefinition, discoverAllAgents } from "./agents.ts";
import { type BackgroundPanelHandlers, buildBackgroundPanelRows, openBackgroundPanel } from "./background-panel.ts";
import {
	BUILTIN_TOOL_NAMES,
	DEFAULT_MAX_TURNS,
	EXCLUDED_BUILTIN_TOOL_NAMES,
	LOG_PREFIX,
	MAX_CONCURRENT_TASKS,
	MAX_REGISTRY_ENTRIES,
	MAX_SUBAGENT_DEPTH,
	NOTIFY_BATCH_MAX_CHARS,
	NOTIFY_BATCH_MAX_TASKS,
	OUTPUT_FILE_TTL_DAYS,
	RESULT_TEXT_CAP,
	RUN_TIMEOUT_MS,
	SOFT_TIMEOUT_MS,
} from "./constants.ts";
import { renderTaskNotificationMessage } from "./notification-render.ts";
import { buildSoftDeadlineSteer, buildTaskDescription, DELEGATION_GUIDELINES, TASK_PARAMS } from "./prompts.ts";
import { emptyDetails, renderTaskCall, renderTaskResult, type SubagentDetails } from "./render.ts";
import { createSubagentSession, currentDepth, enterChildCreation, exitChildCreation, resolveModel } from "./session.ts";
import { SUBAGENT_STATUS_KEY, SUBAGENT_STATUS_TICK_MS, subagentStatusLine } from "./statusline.ts";
import {
	buildTaskNotification,
	classifyOutcome,
	extractOutcome,
	formatDurationSeconds,
	type SubTask,
	type TerminalKind,
	taskOutcomeText,
	truncateText,
	turnLimitWarning,
} from "./tasks.ts";

/** test-only 挂点: 注册表在扩展工厂闭包内,单测须经此注入 running 任务
 *  才能覆盖 session_shutdown 的 kill 收口(正常流建不出"注册表内有 running"的快照)。
 *  harness 场景外部遍历生产代码用不到它。 */
export const __registryForTests: { tasks?: Map<string, SubTask> } = {};

export default function (pi: ExtensionAPI) {
	// 与其他内置插件对齐: 装载即生效,无插件内开关。装载由装载门控制
	// (LINGCODE_EXTENSIONS / LINGCODE_ENABLE_EXTENSIONS / --no-extensions)。
	// 套娃兜底: 本扩展只应在主会话层加载;若未来 loader 变更导致子会话也加载,拒绝再开。
	if (currentDepth() >= MAX_SUBAGENT_DEPTH) {
		logExtensionTelemetry(`${LOG_PREFIX} refused to register at depth ${currentDepth()} (max ${MAX_SUBAGENT_DEPTH})`);
		return;
	}

	// 项目级 agent 目录的信任确认: 每目录每进程只问一次。
	const trustedProjectDirs = new Set<string>();
	const rejectedProjectDirs = new Set<string>();
	// 工具名单漂移检查只做一次(每会话)。
	let toolDriftChecked = false;

	/** 装载期名单只含 cwd 无关来源(内置 + 用户级): 工具描述在装载时冻结,
	 * 而项目级定义依赖运行期 cwd,两者可能不同,名单差异由描述尾注说明。 */
	const agentsAtLoad = discoverAllAgents(process.cwd(), false);

	/** 项目级定义信任确认(照示例做法;无 UI 模式直接拒绝,防注入)。返回错误文本或 undefined。 */
	const ensureProjectTrust = async (agent: AgentDefinition, ctx: ExtensionContext): Promise<string | undefined> => {
		if (agent.source !== "project" || !agent.filePath) return undefined;
		const projectDir = path.dirname(agent.filePath);
		if (trustedProjectDirs.has(projectDir)) return undefined;
		if (rejectedProjectDirs.has(projectDir)) return `Canceled: project-local agent "${agent.name}" not approved.`;
		if (!ctx.hasUI) {
			// 拒绝文案带出路: 只给原因不给出路,模型会原地重试到死。
			return `Project-local agent "${agent.name}" (${projectDir}) requires interactive trust confirmation, which is unavailable in this mode. Use a built-in or user-level agent instead (or pre-approve the directory in an interactive run).`;
		}
		const ok = await ctx.ui.confirm(
			"Run project-local agent?",
			`Agent: ${agent.name}\nSource: ${agent.filePath}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
		);
		if (!ok) {
			rejectedProjectDirs.add(projectDir);
			return `Canceled: project-local agent "${agent.name}" not approved.`;
		}
		trustedProjectDirs.add(projectDir);
		return undefined;
	};

	// ---------- 任务注册表与后台运行 ----------

	// 注册表: **本扩展实例生命周期**(per-session,loader 每次装载重建闭包)内所有子代理任务,
	// MessageAgent 据此定位;换会话/重载后由 reconstructState 从 timeline 重建(
	// 旧"进程生命周期"注释与 per-session 实例语义从来就不符,reconstruct 之前是"清零"而非
	// "跨会话保留")。同步任务也登记(结束态)。上限 MAX_REGISTRY_ENTRIES(见 evictTerminalTasks,
	// 优先裁已投+已消费者)。test-only 挂点作用域见 __registryForTests。
	const tasks = new Map<string, SubTask>();
	__registryForTests.tasks = tasks;

	/** 终态任务快照(CustomEntry data,Omit 单遗漏字段,防三处手工列表漂移)。 */
	type TaskOutcomeSnapshot = Omit<SubTask, "session">;
	const snapshotTask = (task: SubTask): TaskOutcomeSnapshot => {
		const { session: _session, ...rest } = task;
		return rest;
	};

	/** stale 会话错误的识别(三处真实文案都是 "This extension ctx is stale after
	 *  session replacement or reload. ..."——assertActive 只出现在栈帧名,不在 message),
	 *  静默是设计语义;其它写盘/持久化错误是真错,升级告警。 */
	const isStaleSessionError = (err: unknown): boolean =>
		err instanceof Error && /extension ctx is stale/i.test(err.message ?? "");

	// ---------- footer 状态行投影(in-flight 快照) ----------
	// 最新活跃 ctx:本扩展实例 per-session(闭包寿命 = 会话寿命),事件/工具
	// 入口逐处刷新;stale 瞬间(会话替换/重载)的 setStatus 抛错静默收口,
	// 下个事件用新 ctx 重挂。
	let liveCtx: ExtensionContext | undefined;
	const bindCtx = (ctx: ExtensionContext | undefined): void => {
		if (ctx) liveCtx = ctx;
	};

	/** footer 状态行单点刷新(终态方案,零 core:setStatus 现成通道):
	 *  单行 = `⏺ 描述 · elapsed`(+N 折其余运行,unread 折未投终态),投影收敛在
	 *  statusline.ts;有 running 任务时挂 5s tick 刷新
	 *  注册表各变动点(launch / terminateTask / finalizeTask / markDelivered /
	 *  markConsumed / reconstructState)统一调用。 */
	let statusTick: ReturnType<typeof setInterval> | undefined;
	const ensureStatusTick = (): void => {
		const running = Array.from(tasks.values()).some((t) => t.status === "running");
		if (running && statusTick === undefined) {
			statusTick = setInterval(() => refreshStatusline(), SUBAGENT_STATUS_TICK_MS);
			statusTick.unref?.();
		} else if (!running && statusTick !== undefined) {
			clearInterval(statusTick);
			statusTick = undefined;
		}
	};
	const stopStatusTick = (): void => {
		if (statusTick !== undefined) {
			clearInterval(statusTick);
			statusTick = undefined;
		}
	};
	const refreshStatusline = (): void => {
		const ctx = liveCtx;
		if (!ctx?.ui) return;
		try {
			ctx.ui.setStatus(SUBAGENT_STATUS_KEY, subagentStatusLine(tasks.values(), Date.now()));
		} catch (err) {
			if (!isStaleSessionError(err)) {
				logExtensionTelemetry(
					`${LOG_PREFIX} statusline refresh failed: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
		// tick 生命周期随注册表 running 计数联动;stale 抛错时下个事件用新 ctx 自愈。
		ensureStatusTick();
	};

	/** 终态登记: CustomEntry 不进 LLM context(session-manager 注释语义),fork 复制,
	 *  reconstructState 据此重建注册表。写过渡态用 delta(entry 只带时间戳,
	 *  全量快照 ×3 的写放大)——重建侧按 id 字段合并 fold。 */
	const recordTaskOutcome = (task: SubTask): void => {
		try {
			pi.appendEntry("subagentTaskOutcome", snapshotTask(task));
		} catch (err) {
			if (isStaleSessionError(err)) return; // stale 收尾的既定静默路径(登记已前置)
			logExtensionTelemetry(
				`${LOG_PREFIX} outcome entry WRITE FAILED for ${task.id}: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	};
	const recordTaskDelta = (task: SubTask, delta: { deliveredAt?: number; consumedAt?: number }): void => {
		try {
			pi.appendEntry("subagentTaskDelta", { id: task.id, ...delta });
		} catch (err) {
			if (isStaleSessionError(err)) return;
			logExtensionTelemetry(
				`${LOG_PREFIX} delta entry WRITE FAILED for ${task.id}: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	};

	/** 交付标记协议(4 份手写守卫→置位→登记收口一处,telemetry 统一)。 */
	const markDelivered = (task: SubTask): void => {
		if (task.deliveredAt !== undefined) return;
		task.deliveredAt = Date.now();
		recordTaskDelta(task, { deliveredAt: task.deliveredAt });
		refreshStatusline();
	};
	const markConsumed = (task: SubTask, via: string): void => {
		if (task.consumedAt !== undefined) return;
		task.consumedAt = Date.now();
		recordTaskDelta(task, { consumedAt: task.consumedAt });
		logExtensionTelemetry(`${LOG_PREFIX} ${task.id} result consumed via ${via}`);
		refreshStatusline();
	};

	/** 任务产物写入 <taskId>.output(位于父会话文件同目录——仅默认配置下与子会话 jsonl 同
	 *  目录,自定义 sessionDir 时两者分居,所有消费点都持绝对路径,无配对依赖)。
	 *  纯 fs,不经 lingcode —— stale(会话已 dispose)时也能落盘。终态一次写全(completed=终稿,
	 *  failed/killed=半截产出+状态行,通知到达时文件必然完整)。
	 *  写失败处理: 重试一次;仍失败则把任务的 outputPath 无效化,通知退回
	 *  no-file 分支(preview+MessageAgent 指引),并尽力删除遗留在盘上的启动占位符
	 *  (启动回执仍在上下文里指引模型 Read 该路径,冻结的
	 *  "(still running)" 会让模型误判任务未完成而轮询/重派;删掉后 Read 落入
	 *  file-not-found,配合通知的 no-file 文案纠偏)。 */
	const writeTaskOutputFile = (task: SubTask): void => {
		const outputPath = task.outputPath;
		if (outputPath === undefined) return;
		const footer = [
			"",
			"---",
			`task_id: ${task.id}`,
			`agent: ${task.agentName}`,
			`status: ${task.status}`,
			`duration_seconds: ${formatDurationSeconds(task.durationMs)}`,
		].join("\n");
		const body = `${taskOutcomeText(task)}\n${footer}\n`;
		for (let attempt = 1; attempt <= 2; attempt++) {
			try {
				fs.writeFileSync(outputPath, body, "utf8");
				return;
			} catch (err) {
				if (attempt === 2) {
					logExtensionTelemetry(
						`${LOG_PREFIX} OUTPUT FILE WRITE FAILED for ${task.id} (falling back to no-file notifications): ${err instanceof Error ? err.message : String(err)}`,
					);
					task.outputPath = undefined;
					try {
						fs.rmSync(outputPath, { force: true });
					} catch {
						// 尽力而为: 删不掉时最多退化为旧的“占位符滞留”行为。
					}
				}
			}
		}
	};

	/** 统一终态收尾: endedAt + 产物文件 + 终态登记。consumed=true 用于结果直接进入
	 *  上下文的路径(同步 toolResult)。幂等: 终态登记只允许一次——shutdown/
	 *  timeout/TaskStop 的前置 finalize 先落盘,stale 的 finally 再进时跳过重复登记。 */
	const finalizeTask = (task: SubTask, opts: { consumed?: boolean } = {}): void => {
		if (task.endedAt !== undefined) return;
		task.endedAt = Date.now();
		if (opts.consumed) task.consumedAt ??= task.endedAt;
		writeTaskOutputFile(task);
		recordTaskOutcome(task);
		refreshStatusline();
	};

	/** 半截采集( 四处 guard→extract→trim→truncate 收口;这四处采集时机不齐
	 *  正是  病灶的土壤)。注意 state.messages 只在 message_end 提交——中流 kill 时
	 *  本函数见到的是空 partial 也不为怪,abort 把累计流文本作为 error 事件 commit 回来
	 *  后,finally 再跑一次同一函数才取得到。
	 *  devtool: 采集自 task.session(调用方保证子会话仍持活,或在 abort 后已 commit)。
	 *  返回本次调用是否真正采集到结果(runBackgroundTask finally
	 *  的重写/补登以此做门控——前置 finalize 已写盘后,无新采集的重写是每任务一次的
	 *  全量 fs 写 + 100KB 级 jsonl 重登纯重复)。 */
	const capturePartialOutput = (task: SubTask): boolean => {
		if (task.result !== undefined) return false;
		if (!task.session) return false;
		const partial = extractOutcome(task.session.messages).finalText.trim();
		if (partial) {
			task.result = truncateText(partial, RESULT_TEXT_CAP);
			return true;
		}
		return false;
	};

	/** 同步终止序列统一收口: 置终态/错误文案/半截采集/时长/abort/
	 *  finalize 原先在 session_shutdown、runTimeout、TaskStop 三处手抄且顺序已漂移(前两处
	 *  abort→finalize,超时分支相反)。统一为 capture→abort→finalize 序(capture 恒在 abort
	 *  前;finalize 恒在 runner 仍 active 的钩子内同步完成——teardownCurrent 同步 dispose 会
	 *  把 stale 收尾的 pi 调用 assertActive 吞掉);迟到的 runBackgroundTask finally
	 *  对已 finalize 的任务幂等跳过。 */
	const terminateTask = (task: SubTask, status: TerminalKind, message: string): void => {
		task.status = status;
		task.errorMessage = message;
		capturePartialOutput(task);
		task.durationMs = Date.now() - task.startedAt;
		if (task.session) void task.session.abort();
		finalizeTask(task);
	};

	/** 待投递集合 —— 通知是状态投影: 注入点实时查询,投递失败/队列被清(用户 Esc)/
	 *  fork/重启后集合不变,下一个注入点自愈重投;consumed(MessageAgent/Read)自然摘除。 */
	const pendingNotify = (): SubTask[] =>
		Array.from(tasks.values())
			.filter((t) => t.status !== "running" && !t.deliveredAt && !t.consumedAt)
			.sort((a, b) => (a.endedAt ?? a.startedAt) - (b.endedAt ?? b.startedAt));

	/** 注册表小程序: 超上限时分层裁最老终态任务。
	 *  tier0 已投+已消费 → tier1 已投 → tier2 已消费(未投);**欠送(!delivered &&
	 *  !consumed)者永不淘汰**(: 旧 tier2 是"任意终态",会把最老欠送者裁掉——
	 *  pendingNotify 恰好最优先要投它,docs/CHANGELOG 的 never-dropped 承诺字面失实)。
	 *  欠送堆积的超限是暂态: 注入点每轮 park 32/批、投递后进 tier1 回收;极端静止场景
	 *  (会话无动作+全量欠送)注册表允许暂时超过上限而不是静默吞通知。 */
	const evictTerminalTasks = (): void => {
		if (tasks.size <= MAX_REGISTRY_ENTRIES) return;
		const tiers = [
			(t: SubTask) => t.deliveredAt !== undefined && t.consumedAt !== undefined, // tier0
			(t: SubTask) => t.deliveredAt !== undefined, // tier1
			(t: SubTask) => t.consumedAt !== undefined, // tier2 (: 已消费者;欠送者不在任何层)
		];
		for (const tier of tiers) {
			const victims = Array.from(tasks.values())
				.filter((t) => t.status !== "running" && tier(t))
				.sort((a, b) => a.startedAt - b.startedAt);
			for (const victim of victims) {
				if (tasks.size <= MAX_REGISTRY_ENTRIES) return;
				tasks.delete(victim.id);
			}
		}
	};

	/** 合并投递: 单条 CustomMessage(content N 个 text part,details.taskIds 是
	 *  message_end 批量置 deliveredAt 的键)。批上限 16K 字符/32 任务先到先停(首任务
	 *  无条件入批——保"链必然收敛",单超限任务不能永远空批循环),余量由下一个
	 *  注入点接力(turn_end 每轮可触发,text-only 轮同样有效)。
	 *  deliveredAt 一律以 message_end 闭环(不盲盖): pi.sendMessage 是 fire-and-forget
	 *  (异步 rejection 只经 runner.emitError 逃离,扩展的同步 try/catch 看不到),投递
	 *  失败/队列被清 → deliveredAt 不置 → 下一个注入点自愈重投(
	 *  旧 markDeliveredOnSend 在发送点盲盖、异步失败即通知永久丢失,已删)。 */
	const deliverNotifications = (opts: {
		deliverAs: "steer" | "followUp" | "nextTurn";
		triggerTurn?: boolean;
	}): void => {
		const pending = pendingNotify();
		if (pending.length === 0) return;
		const parts: string[] = [];
		const chosen: SubTask[] = [];
		let budget = NOTIFY_BATCH_MAX_CHARS;
		for (const task of pending) {
			if (chosen.length >= NOTIFY_BATCH_MAX_TASKS) break;
			const text = buildTaskNotification(task);
			if (parts.length > 0 && text.length > budget) break;
			chosen.push(task);
			parts.push(text);
			budget -= text.length;
		}
		try {
			pi.sendMessage(
				{
					customType: "taskNotification",
					content: chosen.map((_, i) => ({ type: "text" as const, text: parts[i] })),
					display: true,
					details: { taskIds: chosen.map((t) => t.id) },
				},
				opts,
			);
			logExtensionTelemetry(`${LOG_PREFIX} notification batch sent: ${chosen.map((t) => t.id).join(", ")}`);
		} catch (err) {
			// 注入失败(如 stale 会话) → deliveredAt 不置,下一个注入点重投。
			if (!isStaleSessionError(err)) {
				logExtensionTelemetry(
					`${LOG_PREFIX} notification batch send failed: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
	};

	/** 软截止: 硬超时前一次性 steer"请收尾"。steer 语义是入队、下一次模型调用前消费,
	 *  不打断进行中的工具(见文件头 steer 语义说明),所以它既不会打断长命令,也不会丢。
	 *  失败一律吞掉: 会话可能恰好已结束/已 abort,软截止是尽力而为的增益,不能反过来弄挂任务。
	 *  先落本地 const 再收窄: 导入绑定的收窄在闭包里不保留(TS18048),setTimeout 回调里
	 *  直接用 SOFT_TIMEOUT_MS 会被判 possibly undefined。 */
	const scheduleSoftDeadline = (session: AgentSession, taskId: string): NodeJS.Timeout | undefined => {
		const softMs = SOFT_TIMEOUT_MS;
		if (softMs === undefined) return undefined;
		const remaining = Math.round((RUN_TIMEOUT_MS - softMs) / 1000);
		return setTimeout(() => {
			void (async () => {
				try {
					await session.steer(buildSoftDeadlineSteer(remaining));
					logExtensionTelemetry(`${LOG_PREFIX} ${taskId} soft deadline steer sent (${remaining}s left)`);
				} catch (err) {
					logExtensionTelemetry(
						`${LOG_PREFIX} ${taskId} soft deadline steer failed: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
			})();
		}, softMs);
	};

	// 退出/重载/换会话: 中止所有运行中后台任务。后台任务不接主会话 signal(防 ESC 误杀),
	// 终止手段仅 TaskStop 与本钩子。
	// 登记必须在本钩子内当场完成: teardownCurrent 在 shutdown 事件派发完后
	// **同步** dispose 旧 runner,而子会话 abort 的 settle 是宏任务——迟到的
	// runBackgroundTask finally 必然撞 stale(assertActive)把 appendEntry/sendMessage 全部
	// 吞掉,登记与通知都会丢。钩子时刻 runner 仍 active,这里落盘后 finally 再幂等跳过。
	pi.on("session_shutdown", (_e, ctx) => {
		bindCtx(ctx);
		for (const task of tasks.values()) {
			if (task.status === "running") {
				// 无 session 的 running 残项(测试注入/异常)也收口为 killed,不留幽灵。
				// abort 前子会话已写下的文本不作废(建设中流为空时由 finally 补)。
				terminateTask(task, "killed", "session shutdown");
			}
		}
		stopStatusTick();
		refreshStatusline();
	});

	// ---------- 通知注入点(状态投影的三处触发 + deliveredAt/consumedAt 闭环) ----------

	// idle 投递的两道闸: agent_settled(aborted) 或 run 末轮
	// stopReason="error" 之后,会话进入的 idle 不再被后台通知自动唤起——用户主动中止后
	// 不自动续跑(与 aborted settle 分支同一政策),error 轮后不去对坏 provider 再起一轮
	// 无人请求的运行。通知静默落 nextTurn,随下次用户交互送达。reconstruct 时随新会话重置。
	let lastSettleAborted = false;
	let lastSettleRunEndReason: string | undefined;

	/** 从会话 timeline 取末条 assistant 的 stopReason —— 扩展层 agent_settled 事件
	 *  只带 aborted 布尔(agent-session 只 emit {type, aborted}),run 的终局原因只能自查
	 *  (core 的 _runEndSignal 同源读法,零 core 改动)。ctx 不可达(无 ctx 的宿主/测试)时
	 *  返回 undefined = 按正常处理。 */
	const lastAssistantStopReason = (ctx: ExtensionContext | undefined): string | undefined => {
		const branch = ctx?.sessionManager?.getBranch?.();
		if (!branch) return undefined;
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i] as { type?: string; message?: { role?: string; stopReason?: string } };
			if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
			return entry.message.stopReason;
		}
		return undefined;
	};

	/** A. busy 主路径: 每个 turn 边界查投影。steer 在 agent-loop :262 同轮 drain、下一模型
	 *  调用前注入(模型在 tool loop 里也能收到通知);
	 *  turn_end 钩子在 emit 内同步派发(agent-session _emitExtensionEvent),send 之后
	 *  loop 立刻 poll —— 无跨轮重复投递窗口。error/aborted 轮不投: 该路径 L220 直接
	 *  return、消息滞留队列跨 run,且 dying run 无消费价值(verification-v2 先例)。 */
	pi.on("turn_end", (e, ctx) => {
		bindCtx(ctx);
		const lastTurn = e.message as { stopReason?: string };
		if (lastTurn.stopReason === "error" || lastTurn.stopReason === "aborted") return;
		deliverNotifications({ deliverAs: "steer" });
		refreshStatusline();
	});

	/** C. run 边界死区补投: 任务在 run 末次 steering drain(agent-loop :262)之后、
	 *  agent_settled 之前完成时,两个注入点都不命中;此处重查投影收口。
	 *  aborted(用户 Esc)/ error 轮→ nextTurn 静默停放,随用户下次
	 *  交互送达,不唤醒、不重发起(nextTurn 消息作为 starting messages 的一部分 drain,
	 *  agent-loop :116-119 逐条 emit message_start/end → 扩展层可见,deliveredAt 自然闭环)。
	 *  旧 steer+triggerTurn:false 在会话静止时走 _appendCustomMessage(直入 transcript、
	 *  message_end 不达扩展层)→ 只能 markDeliveredOnSend 盲盖 deliveredAt,而 pi.sendMessage
	 *  是 fire-and-forget(异步 rejection 只经 runner.emitError 逃离,扩展永远看不到)→
	 *  盖章后发送异步失败即通知永久丢失;nextTurn 通道把确认权还给 message_end,
	 *  失败/丢失由下一注入点自愈重投。 */
	pi.on("agent_settled", (e, ctx) => {
		bindCtx(ctx);
		lastSettleAborted = e.aborted;
		lastSettleRunEndReason = e.aborted ? "aborted" : lastAssistantStopReason(ctx);
		if (e.aborted || lastSettleRunEndReason === "error") {
			deliverNotifications({ deliverAs: "nextTurn" });
		} else {
			deliverNotifications({ deliverAs: "followUp", triggerTurn: true });
		}
		refreshStatusline();
	});

	/** deliveredAt 闭环: 注入的 custom 消息 message_end(真正进入会话上下文)才置位。
	 *  队列被 Esc 清掉/注入失败 → 不会走到这里 → 下一注入点重投;这是自愈的判定源头。 */
	pi.on("message_end", (e, ctx) => {
		bindCtx(ctx);
		const message = e.message as {
			role?: string;
			customType?: string;
			details?: { taskIds?: string[] };
		};
		if (message.role !== "custom" || message.customType !== "taskNotification") return;
		for (const id of message.details?.taskIds ?? []) {
			const task = tasks.get(id);
			if (task) markDelivered(task);
		}
		refreshStatusline();
	});

	/** consumedAt 通道之二: 模型 Read 任务 output 文件 = 取走了全文,通知不再投。
	 *  (通道之一: MessageAgent finished 分支。)
	 *  失败 Read(isError)不算消费: 事件在内容层携带 isError,失败时模型一个
	 *  字符都没看到。
	 *  路径解析与内置 Read 同基准: tool_result 的 input 是模型原样
	 *  字符串,Read 按 live shell cwd(随 Bash cd 变化)+ ~ 展开解析,这里用同一基准归一,
	 *  否则 cd 后的相对路径写法 / ~ 前缀写法永远对不上 → 已读结果不被置 consumedAt
	 *  → 同一通知每个 turn 重投。
	 *  旧版对 Read 内容做 "(still running)" 占位扫描已删:"置终态即 finalize"
	 *  的不变量下,终态且 outputPath 未无效化 ⇒ 文件必为终稿(写盘失败时路径已置
	 *  undefined、匹配不中),内容扫描是零命中的全文本扫描,还会被 result 文本字面含
	 *  "(still running)" 的任务误阻断 markConsumed。先路径匹配再置位,零扫描。 */
	pi.on("tool_result", (e, ctx) => {
		bindCtx(ctx);
		if (e.toolName !== "Read" || e.isError) return;
		const filePath = (e.input as { file_path?: string } | undefined)?.file_path;
		if (!filePath) return;
		const shellCwd = (ctx as ExtensionContext | undefined)?.shellCwd;
		// 与内置 Read 同基准(@ 前缀 / file:// / Unicode 空格 / ~/),见 shared/read-probe.ts。
		const resolved = resolveReadProbePath(filePath, shellCwd ?? process.cwd());
		for (const task of tasks.values()) {
			if (task.outputPath && task.status !== "running" && path.resolve(task.outputPath) === resolved) {
				markConsumed(task, "Read");
			}
		}
		refreshStatusline();
	});

	// ---------- 状态恢复(session_start/session_tree → reconstructState) ----------

	/** 从 timeline 重建注册表终态(样板: task 插件 reconstructState)。
	 *  运行中任务保留(本 runner 仍有活的 runBackgroundTask 收尾链,真实终态以 finally 为准);
	 *  终态按 append-only **字段合并 fold**——subagentTaskOutcome 是全量快照、
	 *  subagentTaskDelta 是 deliveredAt/consumedAt 时间戳,展开时后者覆盖前者。
	 *  /reload 与 session_tree 会重跑 reconstruct(同 runner 再 park 一份 nextTurn)是
	 *  已知局限(nextTurn 队列对扩展不可观察,先收口文档)。
	 *  重建后按 evict 同策略裁回 MAX_REGISTRY_ENTRIES(重建绕上限会让
	 *  "注册表≤200"的 docs 承诺失效,也把第一个 Agent 调用变成隐式淘汰触发器)。 */
	/** <taskId>.output 无清理方 —— 注册表淘汰只删内存项、会话删除只删 session jsonl,
	 *  产物文件在共享会话目录无限累积。reconstruct(session_start/session_tree)时按 mtime
	 *  清扫超过保留期的输出文件(本会话注册表仍引用的路径不清——通知还要指)。残留指向
	 *  已清扫文件的极老通知退化为 MessageAgent 路径(recordTaskOutcome 的 entry 全量在)。
	 *  清扫是磁盘卫生不是正确性路径: 全吞,失败只影响下次再试。 */
	const sweepStaleOutputFiles = (ctx: ExtensionContext): void => {
		if (OUTPUT_FILE_TTL_DAYS === 0) return;
		const sessionFile = ctx.sessionManager?.getSessionFile?.();
		if (!sessionFile) return;
		const dir = path.dirname(sessionFile);
		const livePaths = new Set(
			Array.from(tasks.values())
				.map((t) => t.outputPath)
				.filter((p): p is string => typeof p === "string")
				.map((p) => path.resolve(p)),
		);
		const cutoff = Date.now() - OUTPUT_FILE_TTL_DAYS * 24 * 60 * 60 * 1000;
		let removed = 0;
		try {
			for (const entry of fs.readdirSync(dir)) {
				if (!entry.endsWith(".output")) continue;
				const candidate = path.join(dir, entry);
				if (livePaths.has(path.resolve(candidate))) continue;
				try {
					if (fs.statSync(candidate).mtimeMs > cutoff) continue;
					fs.rmSync(candidate, { force: true });
					removed++;
				} catch {
					// 单文件失败跳过(stat/rm 竞态、权限),不影响其余清扫。
				}
			}
		} catch {
			// 目录不可读/不存在: 本会话无产物要清。
		}
		if (removed > 0) {
			logExtensionTelemetry(
				`${LOG_PREFIX} swept ${removed} stale subagent output file(s) older than ${OUTPUT_FILE_TTL_DAYS}d in ${dir}`,
			);
		}
	};

	const reconstructState = (ctx: ExtensionContext) => {
		bindCtx(ctx);
		// 新会话/sreload 重置 idle 投递闸: 重入是显式用户动作,locked latch 不跨会话。
		lastSettleAborted = false;
		lastSettleRunEndReason = undefined;
		// 单开守卫同步重置: overlay 若以 done 之外的路径被关闭(app 级弹窗管理等),
		// openBackgroundTasksPanel 的 finally 不会执行,闩若不重置将永久锁死面板入口。
		backgroundPanelOpen = false;
		const running = Array.from(tasks.values()).filter((t) => t.status === "running");
		tasks.clear();
		for (const task of running) tasks.set(task.id, task);
		const terminalData = new Map<string, { target: TaskOutcomeSnapshot }>();
		const deltas = new Map<string, { deliveredAt?: number; consumedAt?: number }>();
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom") continue;
			if (entry.customType === "subagentTaskOutcome") {
				const data = entry.data as TaskOutcomeSnapshot | undefined;
				if (!data?.id || data.status === "running") continue;
				terminalData.set(data.id, { target: data });
			} else if (entry.customType === "subagentTaskDelta") {
				const data = entry.data as { id?: string; deliveredAt?: number; consumedAt?: number } | undefined;
				if (!data?.id) continue;
				deltas.set(data.id, { ...deltas.get(data.id), ...data });
			}
		}
		for (const { target } of terminalData.values()) {
			if (tasks.has(target.id)) continue; // 运行中任务的真实终态以 finally 收尾为准
			const delta = deltas.get(target.id);
			tasks.set(target.id, {
				...target,
				deliveredAt: delta?.deliveredAt ?? target.deliveredAt,
				consumedAt: delta?.consumedAt ?? target.consumedAt,
				session: undefined,
			});
		}
		evictTerminalTasks();
		sweepStaleOutputFiles(ctx);
		const pending = pendingNotify();
		if (pending.length > 0) {
			deliverNotifications({ deliverAs: "nextTurn" });
			logExtensionTelemetry(
				`${LOG_PREFIX} reconstructed ${tasks.size} task(s), ${pending.length} pending notification(s) queued for next turn`,
			);
		} else {
			logExtensionTelemetry(`${LOG_PREFIX} reconstructed ${tasks.size} task(s), no pending notifications`);
		}
		refreshStatusline();
	};
	pi.on("session_start", async (_e, ctx) => reconstructState(ctx));
	pi.on("session_tree", async (_e, ctx) => reconstructState(ctx));

	const runBackgroundTask = async (task: SubTask, prompt: string, ctx: ExtensionContext): Promise<void> => {
		const session = task.session;
		if (!session) return;
		// (verification 后台派发已不存在 —— 后台任务面只剩通用委派语义。)
		// 总时长兜底: 预先置 failed + errorMessage,abort 收尾后分类器不会覆盖(尊重外部先置状态)。
		// 置终态即同步 finalize: 终态可投但 .output 仍是启动占位符的窗口
		// (abort settle 是宏任务)期间,一个 Read 会既给模型占位内容又把任务标成已消费——
		// 登记与终稿写盘提前到置态同一同步段,窗口关闭(TaskStop/shutdown 钩子同理)。
		const runTimeout = setTimeout(() => {
			if (task.status === "running") {
				logExtensionTelemetry(`${LOG_PREFIX} background ${task.id} timed out, aborting`);
				// 登记终态与写盘前置(占位窗口关闭);中流 partial 此刻在 state.messages 里
				// 还未 commit(),finally 的 else 分支会在 abort commit 后重写文件+补登。
				terminateTask(
					task,
					"failed",
					`timed out after ${RUN_TIMEOUT_MS / 1000}s — narrow the task and re-dispatch, or raise LINGCODE_SUBAGENT_TIMEOUT_MS`,
				);
			}
		}, RUN_TIMEOUT_MS);
		// 硬超时前先要一份收尾报告(见 scheduleSoftDeadline)。
		const softTimeout = scheduleSoftDeadline(session, task.id);
		try {
			// expandPromptTemplates=false: 与同步路径一致。
			// 注意: 不接任何外部 signal —— 后台任务只受 TaskStop/超时/ shutdown 控制。
			await session.prompt(prompt, { expandPromptTemplates: false });
			if (task.status === "running") {
				// 未被外部终止 → 按子会话结束原因分类(与同步路径共用同一分类器)。
				const outcome = extractOutcome(session.messages);
				const kind = classifyOutcome(outcome.stopReason);
				task.status = kind;
				if (kind === "failed") task.errorMessage = outcome.errorMessage ?? "subagent ended with error";
				else if (kind === "completed") {
					let text = truncateText(outcome.finalText || "(no output)", RESULT_TEXT_CAP);
					// 命中轮数上限 → 报告可能半截,通知里前置警告(见 turnLimitWarning 注释)。
					if (session.getSessionStats().assistantMessages >= task.turnLimit) {
						text = `${turnLimitWarning(task.turnLimit)}\n\n${text}`;
					}
					task.result = text;
				}
			}
		} catch (err) {
			if (task.status === "running") {
				task.status = "failed";
				task.errorMessage = err instanceof Error ? err.message : String(err);
			}
		} finally {
			clearTimeout(runTimeout);
			if (softTimeout) clearTimeout(softTimeout);
			// 超时/被杀的 run 也把已产出的文本留下 —— 半截报告对调用方仍有信息量,
			// 而原先只回传一句 "Task failed: timed out" 等于把代理全部工作作废。
			// 中流 kill(): state.messages 只在 message_end 提交——前置 terminate 时刻
			// 采集为空,abort 把累计流文本作为 error 事件 commit 回来后,**这里才取得到**。
			// 返回值(E1 门控): 只有本次真的采到新 result(前置采集为空 + abort 已 commit)
			// 终稿重写/补登才有事实可写;无新采集时无条件重写是每任务一次全量 fs 写 +
			// 100KB 级 jsonl 重登的纯重复。
			const capturedNow = capturePartialOutput(task);
			task.session = undefined; // 释放子会话(transcript + 运行时),注册表只留终态摘要
			task.durationMs = Date.now() - task.startedAt;
			// 外层 try/catch 不是死防护(互锁): ctx.isIdle() 是 agent-session
			// 的 live getter,会话 dispose 后随 assertActive 抛——本函数经
			// `void runBackgroundTask(...)` 调用,异常会变 unhandledRejection 崩溃,这里必须
			// 留恰好这一层容错(assertActive 静默,其余走 deliverNotifications 内部的可见告警)。
			try {
				if (task.endedAt === undefined) {
					// 首次走到(正常完成/子会话内部错误)在此落盘。
					finalizeTask(task);
				} else if (capturedNow) {
					// 前置 finalize(timeout/TaskStop/shutdown)已登记过,且 abort commit 之后
					// 这里真的采到了新 partial —— 重写 .output 并补登一条 entry(reconstruct 的
					// latest-wins fold 保证重登正确),令产物文件/重建状态与注册表/通知预览
					// 一致,否则文件永停"Task failed: timed out"一行而预览承诺 partial 全文在
					// output_file 里。stale 会话下 entry 补登静默,fs 重写不受影响。
					// 无新采集(capturedNow=false)则前置落盘的文件/entry 已是最终内容,跳过
					// 纯重复 I/O(硬超时、无部分产出的常态路径)。
					writeTaskOutputFile(task);
					recordTaskOutcome(task);
				}
				logExtensionTelemetry(
					`${LOG_PREFIX} background ${task.id} ${task.status} after ${formatDurationSeconds(task.durationMs)}s`,
				);
				// B. idle 完成即时投递;busy 期间零动作 —— turn_end 钩子下一轮就投(steer,
				// 下一模型调用前注入),agent_settled 收 run 边界窗口。
				// 用 ctx.isIdle()而非本地影子旗标: 覆盖 _beginRun→agent_start
				// 的秒级窗口(压缩/前置钩子可达秒级),影子旗标在该窗口误判 idle 时会
				// followUp+steer 双注入同一通知。
				// 闸: 用户主动中止 / 末轮 error 之后不再自动唤起(aborted settle 分支
				// 同一政策),通知静默落 nextTurn 随下次交互送达。
				if (ctx.isIdle()) {
					if (lastSettleAborted || lastSettleRunEndReason === "error") {
						deliverNotifications({ deliverAs: "nextTurn" });
					} else {
						deliverNotifications({ deliverAs: "followUp", triggerTurn: true });
					}
				}
			} catch (err) {
				if (!isStaleSessionError(err)) {
					logExtensionTelemetry(
						`${LOG_PREFIX} background ${task.id} finalization error: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
			}
		}
	};

	pi.registerTool<typeof TASK_PARAMS, SubagentDetails>({
		// 由 Task 改名 Agent,避免与 V2 task 家族的 Task* 工具混淆.
		// pi registerTool 无 aliases,不能同时认两个名字;模型必须调 Agent.
		name: "Agent",
		label: "Subagent",
		description: buildTaskDescription(agentsAtLoad),
		// VERIFICATION_CONTRACT(验收契约)已随 verification 角色移除
		// (agent-session 的 core 硬编码段已一并移除)。
		promptGuidelines: [...DELEGATION_GUIDELINES],
		parameters: TASK_PARAMS,
		// model-only:可直调、不可被脚本调。子代理是后台长任务,脚本的预算管不住它;
		// 要让脚本"起一个再干别的"需要 background 化(独立立项),不是放宽这里的 exposure。
		exposure: "model-only",

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			bindCtx(ctx);
			const startedAt = Date.now();
			const taskId = `subagent-${uuidv7()}`;

			// 漂移报警: BUILTIN_TOOL_NAMES 是手维护常量(core 未导出内置工具全集,
			// 深度导入也被 package.json exports 挡掉);与运行期实际内置工具集对不上时只记日志。
			// EXCLUDED_BUILTIN_TOOL_NAMES 是故意不提供给 subagent 的工具(bash 可替代),
			// 不算漂移。
			if (!toolDriftChecked) {
				toolDriftChecked = true;
				const builtinNow = pi
					.getAllTools()
					.filter((t) => t.sourceInfo?.source === "builtin")
					.map((t) => t.name);
				const drift = builtinNow.filter(
					(name) => !BUILTIN_TOOL_NAMES.includes(name) && !EXCLUDED_BUILTIN_TOOL_NAMES.includes(name),
				);
				if (drift.length > 0) {
					logExtensionTelemetry(`${LOG_PREFIX} builtin tool drift: ${drift.join(",")} not in BUILTIN_TOOL_NAMES`);
				}
			}

			// 每次执行重新发现,支持会话中新增/修改 agent 定义文件。
			const agents = discoverAllAgents(ctx.cwd);
			const agentName = params.subagent_type ?? "general-purpose";
			const agent =
				agents.find((a) => a.name === agentName) ??
				agents.find((a) => a.name.toLowerCase() === agentName.toLowerCase());

			// 统一的早期错误返回(details 保留完整结构,便于 jsonl 取证)。
			const fail = (text: string) => ({
				content: [{ type: "text" as const, text }],
				details: emptyDetails({
					taskId,
					agent: agent?.name ?? agentName,
					agentSource: agent?.source ?? "",
					task: params.prompt,
				}),
				isError: true,
			});

			if (!agent) {
				const available = agents.map((a) => a.name).join(", ");
				return fail(`Unknown subagent_type "${agentName}". Available agents: ${available}`);
			}

			const trustError = await ensureProjectTrust(agent, ctx);
			if (trustError) return fail(trustError);

			// 模型: 入参 > agent 定义 > 继承主会话。
			const requestedModel = params.model ?? agent.model;
			const model = resolveModel(requestedModel, ctx);
			if (requestedModel && !model) {
				const available = ctx.modelRegistry
					.getAvailable()
					.map((m) => `${m.provider}/${m.id}`)
					.join(", ");
				return fail(`Unknown model "${requestedModel}". Available models: ${available || "none"}`);
			}

			// 并发软上限(见 MAX_CONCURRENT_TASKS 注释: 同一并行批次可能瞬时超限,可接受)。
			const runningTasks = Array.from(tasks.values()).filter((t) => t.status === "running");
			if (runningTasks.length >= MAX_CONCURRENT_TASKS) {
				return fail(
					`Too many subagent tasks are already running (${runningTasks.length}/${MAX_CONCURRENT_TASKS}, tunable via LINGCODE_SUBAGENT_MAX_CONCURRENT): ${runningTasks.map((t) => t.id).join(", ")}. Wait for a <task-notification>, stop one with TaskStop, or do this work yourself with your own tools.`,
				);
			}

			const details: SubagentDetails = {
				taskId,
				agent: agent.name,
				agentSource: agent.source,
				task: params.prompt,
				model: model ? `${model.provider}/${model.id}` : undefined,
				status: "running",
				items: [],
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					cost: 0,
					turns: 0,
				},
				durationMs: 0,
			};

			let session: AgentSession;
			// 父会话文件:有则子会话落盘并写 parentSession 头,pi-web 可据此把子 agent 当
			// 普通会话下钻浏览(深seek 式)。headless 短命会话或父会话为 inMemory(无文件)
			// 时 getSessionFile() 返回空 → 退回 inMemory 不落盘,零影响。
			const parentSessionFile = ctx.sessionManager?.getSessionFile?.();
			const canPersistChild = Boolean(parentSessionFile);
			// 深度计数只包住 createSubagentSession(扩展加载只可能发生在这个窗口);
			// 增减式引用计数,并行任务交错也不会楔死。
			enterChildCreation();
			try {
				session = await createSubagentSession({
					agent,
					model,
					thinkingLevel: ctx.thinkingLevel,
					// 子代理继承父会话的 live cwd(`session.withProject({cwd})` 只覆盖
					// project.cwd、originalCwd/projectRoot 不变);这里用会话/项目目录:该值同时决定子会话的
					// settings/资源发现与 session 落盘目录(身份语义)。要让 cwd 跟随实时 shell 需把"工作目录(live)"
					// 与"项目身份"拆成两个参数(子会话 sessionDir 显式传父的),暂缓。
					cwd: ctx.cwd,
					...(canPersistChild ? { parentSessionFile: parentSessionFile!, childSessionId: taskId } : {}),
				});
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				logExtensionTelemetry(`${LOG_PREFIX} failed to create session for ${agent.name}: ${message}`);
				return {
					content: [
						{
							type: "text",
							text: `Failed to create subagent session: ${message}. Retry once; if it fails again, do this work yourself with your own tools.`,
						},
					],
					details: { ...details, status: "error", errorMessage: message },
					isError: true,
				};
			} finally {
				exitChildCreation();
			}

			logExtensionTelemetry(
				`${LOG_PREFIX} launched ${agent.name} (${details.model ?? "inherit"}) task=${taskId} desc="${params.description}" background=${params.run_in_background === true} prompt=${params.prompt.length} chars`,
			);

			// 生效轮数上限与 createSubagentSession 内部同一公式,供收尾时反推是否命中。
			const turnLimit = agent.maxTurns ?? DEFAULT_MAX_TURNS;
			// 产物文件: 与子会话 jsonl 同目录(session.ts 里 taskId 即 childSessionId)。
			// 无父会话落盘(inMemory)时无文件 → 通知/回执退化为 MessageAgent 回读文案。
			const outputPath = canPersistChild
				? path.join(path.dirname(parentSessionFile!), `${taskId}.output`)
				: undefined;
			const task: SubTask = {
				id: taskId,
				session,
				status: "running",
				description: params.description,
				agentName: agent.name,
				startedAt,
				turnLimit,
				outputPath,
			};
			tasks.set(taskId, task);
			// 注册表上限: 分层淘汰已投+已消费者优先,运行中永不淘汰。
			evictTerminalTasks();
			// launch 即上 footer 状态行(⏺ 行式单行)。
			refreshStatusline();

			if (params.run_in_background) {
				// headless(-p/json)模式下会话结束是必然事件,shutdown 会杀掉运行中后台任务、
				// 结果必然丢失——直接拒绝并引导同步调用(与后台委派场景对齐)。
				// SDK 宿主自行管理会话生命周期时,可用 env 显式放开。
				if (
					(ctx.mode === "print" || ctx.mode === "json") &&
					!process.env.LINGCODE_SUBAGENT_ALLOW_BACKGROUND_HEADLESS
				) {
					tasks.delete(taskId);
					refreshStatusline();
					void session.abort();
					return fail(
						`run_in_background is not supported in non-interactive (${ctx.mode}) mode: background tasks are stopped when the session ends and their results would be lost. Call the Agent tool synchronously instead (omit run_in_background).`,
					);
				}
				// 后台模式: 立即返回,不接工具 signal(防主会话 ESC 误杀),由 runBackgroundTask 收尾并通知。
				// 产物文件启动即落占位: 回执/通知里的路径在任务完成前 Read 到 "(still running)",
				// 终态时刻被终稿覆盖 —— 模型据此自带"未完成"信号,无需任何轮询。
				// (此刻 task 就是刚建的 running 无 result 状态,直接写本体即可。)
				if (task.outputPath) writeTaskOutputFile(task);
				void runBackgroundTask(task, params.prompt, ctx);
				return {
					content: [
						{
							type: "text",
							text: task.outputPath
								? `Background task ${taskId} launched (agent: ${agent.name}). Full output will be written to ${task.outputPath} when it finishes; a <task-notification> is injected into your next turn automatically. When it arrives, Read the output_file for the full report. Interim status: SubagentList. Mid-run instructions: MessageAgent{task_id: "${taskId}"}.`
								: `Background task ${taskId} launched (agent: ${agent.name}). This session does not persist an output file; a <task-notification> is injected into your next turn automatically — when it arrives, call MessageAgent{task_id: "${taskId}"} for the full result. Interim status: SubagentList.`,
						},
					],
					details,
				};
			}

			// 进度: 只经 subscribe 取事件 → onUpdate 流式上报(不 bindExtensions/不接 UI)。
			let lastText = "";
			const emitUpdate = () => {
				if (!onUpdate) return;
				onUpdate({
					content: [{ type: "text", text: lastText || "(subagent running...)" }],
					details: { ...details, items: [...details.items] },
				});
			};
			const unsubscribe = session.subscribe((evt: AgentSessionEvent) => {
				if (evt.type === "message_end" && evt.message.role === "assistant") {
					for (const part of evt.message.content) {
						if (part.type === "text" && part.text.trim()) {
							details.items.push({ type: "text", text: part.text });
							lastText = part.text;
						} else if (part.type === "toolCall") {
							details.items.push({
								type: "toolCall",
								name: part.name,
								args: part.arguments,
							});
						}
					}
					emitUpdate();
				}
			});

			// 同步模式: 接工具 signal,主会话 ESC 一起停。后台模式不接。
			const abortListener = () => {
				void session.abort();
			};
			if (signal) {
				if (signal.aborted) abortListener();
				else signal.addEventListener("abort", abortListener, { once: true });
			}

			let promptError: unknown;
			let timedOut = false;
			// 总时长兜底: headless 没有 ESC,卡住的子代理只能靠这里终止。补表也算在同一时限内。
			const runTimeout = setTimeout(() => {
				timedOut = true;
				logExtensionTelemetry(`${LOG_PREFIX} ${taskId} timed out after ${RUN_TIMEOUT_MS / 1000}s, aborting`);
				void session.abort();
			}, RUN_TIMEOUT_MS);
			// 硬超时前先要一份收尾报告(见 scheduleSoftDeadline)。
			const softTimeout = scheduleSoftDeadline(session, taskId);
			try {
				// expandPromptTemplates=false: prompt 来自主模型而非用户输入,不触发 /命令与技能展开。
				// (verification 的同会话补表(refill)已随 v1 验证栈移除。)
				await session.prompt(params.prompt, { expandPromptTemplates: false });
			} catch (err) {
				promptError = err;
			} finally {
				clearTimeout(runTimeout);
				if (softTimeout) clearTimeout(softTimeout);
				unsubscribe();
				signal?.removeEventListener("abort", abortListener);
			}

			details.durationMs = Date.now() - startedAt;
			const outcome = extractOutcome(session.messages);
			const reportText = outcome.finalText;
			// usage/tokens 单源: 统一取 getSessionStats()(连压缩掉的历史也计入),
			// 不在事件里手工累计第二份。
			const stats = session.getSessionStats();
			details.usage = {
				input: stats.tokens.input,
				output: stats.tokens.output,
				cacheRead: stats.tokens.cacheRead,
				cacheWrite: stats.tokens.cacheWrite,
				cost: stats.cost,
				turns: stats.assistantMessages,
			};
			const durationS = formatDurationSeconds(details.durationMs);
			const kind: TerminalKind = timedOut
				? "failed"
				: classifyOutcome(signal?.aborted ? "aborted" : outcome.stopReason, promptError);
			task.status = kind;
			task.durationMs = details.durationMs;

			if (kind === "failed") {
				const message = timedOut
					? `timed out after ${RUN_TIMEOUT_MS / 1000}s — narrow the task and re-dispatch, or raise LINGCODE_SUBAGENT_TIMEOUT_MS`
					: (outcome.errorMessage ??
						(promptError instanceof Error ? promptError.message : String(promptError ?? "error")));
				details.status = "error";
				details.stopReason = outcome.stopReason ?? "error";
				details.errorMessage = message;
				task.errorMessage = message;
				task.session = undefined;
				// 半截产出照样回传。原先只回一句 "failed: timed out",子代理已经跑完的
				// 检查、已经写下的结论全部作废,调用方只能整轮重派(再烧一个完整预算)。
				const partial = reportText.trim() ? truncateText(reportText, RESULT_TEXT_CAP) : "";
				task.result = partial || undefined;
				// 同步路径: 结果直接进入本工具的 toolResult(上下文已含全文) → 通知投影摘除。
				finalizeTask(task, { consumed: true });
				logExtensionTelemetry(
					`${LOG_PREFIX} ${taskId} error after ${durationS}s: ${message}${partial ? ` (partial report kept, ${partial.length} chars)` : ""}`,
				);
				return {
					content: [
						{
							type: "text",
							text: partial
								? `Subagent "${agent.name}" failed: ${message}\n\nThe run was cut short, but this is what it had produced — treat it as incomplete evidence, not a verdict:\n\n${partial}`
								: `Subagent "${agent.name}" failed: ${message}`,
						},
					],
					details,
					isError: true,
				};
			}

			if (kind === "killed") {
				details.status = "aborted";
				details.stopReason = "aborted";
				task.session = undefined;
				// 同 failed —— 被中止前写出来的东西不作废(后台路径的 finally 同语义)。
				const partial = reportText.trim() ? truncateText(reportText, RESULT_TEXT_CAP) : "";
				task.result = partial || undefined;
				finalizeTask(task, { consumed: true });
				logExtensionTelemetry(
					`${LOG_PREFIX} ${taskId} aborted after ${durationS}s${partial ? ` (partial report kept, ${partial.length} chars)` : ""}`,
				);
				return {
					content: [{ type: "text", text: `Subagent "${agent.name}" was aborted.` }],
					details,
					isError: true,
				};
			}

			details.status = "completed";
			// (verdict 机器信号解析 + acceptance guard + 命令对账 + 快照 taint —— 即
			// verification run 的全套运行保障 —— 已随 v1 验证栈移除;通用委派任务只有 result 文本。)
			// 命中轮数上限时 stopReason 是正常 "stop",与自然结束无法区分,只能反推。
			const hitTurnLimit = stats.assistantMessages >= turnLimit;
			details.hitTurnLimit = hitTurnLimit;
			const finalText = truncateText(reportText || "(no output)", RESULT_TEXT_CAP);
			if (hitTurnLimit) task.result = `${turnLimitWarning(turnLimit)}\n\n${finalText}`;
			else task.result = finalText;
			task.session = undefined;
			finalizeTask(task, { consumed: true });
			const footerParts = [
				`agentId: ${taskId}`,
				`agent: ${agent.name}`,
				`task: ${params.description}`,
				`turns: ${stats.assistantMessages}`,
				`tokens: ${stats.tokens.total}`,
				`tool_uses: ${stats.toolCalls}`,
				`duration: ${durationS}s`,
			];
			if (hitTurnLimit) footerParts.push("hit_turn_limit: true");
			if (task.outputPath) footerParts.push(`output_file: ${task.outputPath}`);
			logExtensionTelemetry(
				`${LOG_PREFIX} ${taskId} completed in ${durationS}s turns=${stats.assistantMessages} tokens=${stats.tokens.total}${hitTurnLimit ? " hit_turn_limit" : ""}`,
			);
			return {
				content: [
					{
						type: "text",
						text: `${finalText}\n\n---\n${footerParts.join(" · ")}`,
					},
				],
				details,
			};
		},

		renderCall(args, theme, _context) {
			return renderTaskCall(args, theme);
		},

		renderResult(result, { expanded }, theme, _context) {
			return renderTaskResult(result, expanded, theme);
		},
	});

	// ---------- MessageAgent: 向运行中的后台任务插话 ----------

	pi.registerTool({
		name: "MessageAgent",
		label: "Message subagent",
		description: [
			"Send a message to a subagent task started with the Agent tool.",
			"If the task is still running, the message is injected before its next model call — it does NOT interrupt a tool that is already executing.",
			"If the task has already finished, this returns its final result instead of sending anything (the same result is also in its output_file, at the path given by the Agent tool result and in the <task-notification>).",
			"The task_id is provided in the Agent tool's result and in <task-notification> messages.",
		].join(" "),
		parameters: Type.Object({
			task_id: Type.String({
				description: "The task id returned by the Agent tool (e.g. subagent-...).",
			}),
			message: Type.String({
				description: "The instruction, correction, or clarification to send to the subagent.",
			}),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			bindCtx(ctx);
			const task = tasks.get(params.task_id);
			if (!task) {
				const known = Array.from(tasks.keys()).join(", ");
				return {
					content: [
						{
							type: "text",
							text: `Unknown task_id "${params.task_id}". Known tasks: ${known || "(none)"}`,
						},
					],
					details: undefined,
					isError: true,
				};
			}
			if (task.status === "running") {
				if (!task.session) {
					return {
						content: [
							{
								type: "text",
								text: `Task ${task.id} is marked running but has no live session.`,
							},
						],
						details: undefined,
						isError: true,
					};
				}
				// AgentSession.steer: 入 steeringQueue,子代理下一轮模型调用前消费(不打断进行中工具)。
				await task.session.steer(params.message);
				logExtensionTelemetry(`${LOG_PREFIX} steered ${task.id} with ${params.message.length} chars`);
				return {
					content: [
						{
							type: "text",
							text: `Message queued for task ${task.id}. It takes effect before the subagent's next model call; a tool already running will finish first.`,
						},
					],
					details: undefined,
				};
			}
			// finished 分支即结果消费: 置 consumedAt(delta),通知投影摘除(不再推二次)。
			markConsumed(task, "MessageAgent");
			return {
				content: [
					{
						type: "text",
						text: `Task ${task.id} has already finished (status: ${task.status}); nothing was sent. Its final result:\n${taskOutcomeText(task)}`,
					},
				],
				details: undefined,
			};
		},
	});

	// ---------- SubagentList / TaskStop: 后台任务的台账与急停 ----------

	/** 文本预览: 截断到 n 字符,避免清单被长结果撑爆。 */
	const preview = (text: string, n: number): string => (text.length > n ? `${text.slice(0, n)}…` : text);

	pi.registerTool({
		name: "SubagentList",
		label: "Subagent tasks",
		description: [
			"List all subagent tasks started via the Agent tool (running and finished), with id, status, description and duration.",
			"Use it to find a task_id for MessageAgent or TaskStop, or to check what background work is in flight.",
			"Do not use it to poll a running task — a <task-notification> arrives on its own when the task finishes.",
			"This is not the V2 TaskList tool (that lists checklist items from TaskCreate).",
		].join(" "),
		parameters: Type.Object({}),

		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			bindCtx(ctx);
			const rows = Array.from(tasks.values()).sort((a, b) => b.startedAt - a.startedAt);
			if (rows.length === 0) {
				return {
					content: [
						{
							type: "text",
							text: "No subagent tasks have been started in this session.",
						},
					],
					details: undefined,
				};
			}
			// 只展示最近 50 条,防长会话里清单撑爆主上下文。
			const LIST_LIMIT = 50;
			const lines = rows.slice(0, LIST_LIMIT).map((t) => {
				const duration =
					t.status === "running"
						? `running for ${Math.max(1, Math.round((Date.now() - t.startedAt) / 1000))}s`
						: `${formatDurationSeconds(t.durationMs)}s`;
				const extra =
					t.status === "failed"
						? ` — ${t.errorMessage ?? "error"}`
						: t.status === "completed" && t.result
							? ` — result preview: ${preview(t.result, 100)}`
							: "";
				const output = t.outputPath ? ` output_file: ${t.outputPath}` : "";
				return `- ${t.id} [${t.status}] (${t.agentName}) "${preview(t.description, 60)}" ${duration}${extra}${output}`;
			});
			if (rows.length > LIST_LIMIT) lines.push(`... and ${rows.length - LIST_LIMIT} older task(s) not shown.`);
			return {
				content: [
					{
						type: "text",
						text: `${rows.length} subagent task(s):\n${lines.join("\n")}`,
					},
				],
				details: undefined,
			};
		},
	});

	pi.registerTool({
		name: "TaskStop",
		label: "Stop subagent task",
		description: [
			'Stop a running background subagent task by its task_id. The subagent is aborted; its <task-notification> will report status "killed".',
			"Stopping an already-finished task does nothing and returns its outcome.",
			"Use when a background task is going in the wrong direction, is no longer needed, or must be re-dispatched differently.",
		].join(" "),
		parameters: Type.Object({
			task_id: Type.String({
				description: "The task id (from the Agent tool result, SubagentList, or a <task-notification>).",
			}),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			bindCtx(ctx);
			const task = tasks.get(params.task_id);
			if (!task) {
				const known = Array.from(tasks.keys()).join(", ");
				return {
					content: [
						{
							type: "text",
							text: `Unknown task_id "${params.task_id}". Known tasks: ${known || "(none)"}`,
						},
					],
					details: undefined,
					isError: true,
				};
			}
			if (task.status === "running") {
				// 外部先置 killed: 后台收尾的分类器尊重先置状态,不会被覆盖成别的终态。
				// 置终态即同步 finalize(的占位窗口): abort settle 是宏任务,若登记
				// 等到 finally,.output 在窗口期仍是占位符——一个 Read 会把模型引向占位内容
				// 还把任务标成已消费。finally 侧幂等跳过重复登记。
				terminateTask(task, "killed", "stopped via TaskStop");
				logExtensionTelemetry(`${LOG_PREFIX} stopped ${task.id} via TaskStop`);
				return {
					content: [
						{
							type: "text",
							text: `Task ${task.id} stopped. Its <task-notification> will report status "killed".`,
						},
					],
					details: undefined,
				};
			}
			return {
				content: [
					{
						type: "text",
						text: `Task ${task.id} has already finished (status: ${task.status}); nothing to stop. Outcome: ${preview(taskOutcomeText(task), 200)}`,
					},
				],
				details: undefined,
			};
		},
	});

	// ---------- taskNotification 消息渲染降噪 ----------
	// 每个 text part 一行摘要;expanded(ctrl+O)回退全文;解析失败(非通知
	// 结构)返 undefined 交回默认渲染。模型可见的消息内容不动。
	pi.registerMessageRenderer("taskNotification", (message, options, theme) =>
		renderTaskNotificationMessage(message, options, theme),
	);

	// ---------- 后台任务面板(/agents + alt+a) ----------
	// 单开守卫:快捷键与命令共用 openPanel,重复触发直接忽略(不做重生刷新)。
	let backgroundPanelOpen = false;
	const panelHandlers: BackgroundPanelHandlers = {
		snapshot: () => buildBackgroundPanelRows(tasks.values()),
		// 返回是否真的停止了(registry 侧已终态/快照漂移时 false,面板据此出 hint)。
		// 复用 TaskStop 的终止序列(置终态/半截采集/abort/finalize 收口);终态登记与
		// 产物文件照常。通知投影**照旧**由既有注入点收口(turn_end steer /
		// agent_settled / isIdle 完成即投)——不在此加发:面板可在 idle 下连按 x,
		// 若每次显式 park 一份,未 message_end 确认的任务批次会在下一次 run 的
		// nextTurn 队列里 O(N) 重复叠加(deliveredAt 只在 message_end 置位,不盲盖)。
		stopTask: (taskId) => {
			const task = tasks.get(taskId);
			if (!task || task.status !== "running") return false;
			terminateTask(task, "killed", "stopped via TaskStop");
			logExtensionTelemetry(`${LOG_PREFIX} stopped ${task.id} via background panel`);
			return true;
		},
	};
	const openBackgroundTasksPanel = async (ctx: ExtensionContext): Promise<void> => {
		if (backgroundPanelOpen || !ctx.hasUI || ctx.mode !== "tui") return;
		backgroundPanelOpen = true;
		try {
			await openBackgroundPanel(ctx, panelHandlers);
		} finally {
			backgroundPanelOpen = false;
		}
	};
	pi.registerCommand("agents", {
		description: "Show background subagent tasks (↑/↓ select, x stop, k message, enter output, esc close)",
		handler: async (_args, ctx) => {
			await openBackgroundTasksPanel(ctx);
		},
	});
	pi.registerShortcut("alt+a", {
		description: "Show background subagent tasks",
		handler: (ctx) => openBackgroundTasksPanel(ctx),
	});
}
