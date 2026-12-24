// LingCode Bash 后台执行 + 完成通知。
// 动机: 长时进程等待型任务(模型只能靠反复 sleep 轮询, 白白烧掉大量墙钟与 token)是纯工具能力缺口。
//
// 形态(bg-shell-bridge.ts 头注有完整理由): core 的 bash.ts 只在 `run_in_background: true`
// 时经桥调本扩展; 后台行为全部在本文件 —— detached spawn、registry、完成通知(状态投影)、
// BashBgStatus 状态/增量工具、agent_settled 收尾 nudge(防"print 模式 agent 收尾即进程退出"丢收割)。
// 前台路径 / cwd 持久化 / spill / 设置注入完全不经本扩展, 回归零 diff。
//
// 完成通知(状态投影式,与 subagent 同构): 通知是注册表状态的投影
// 「done && !deliveredAt && !consumedAt」,而不是完成时刻的一次性 followUp 入队 —— 旧形态
// (followUp+triggerTurn,仅在 agent 停止边界 drain)在主会话连续 tool loop 期间不可达,通知
// 积压到收尾才连发: 通知延迟可达分钟级、且全部落在模型已用
// BashBgStatus 消费结果之后,每条再触发一轮无意义模型请求。注入点三处: turn_end(steer,
// agent-loop 同轮 drain、下一模型调用前注入, busy 期间可达)、agent_settled(run 边界死区
// 补投;aborted/error 轮走 nextTurn 静默停放,不唤醒)、完成时刻且会话 idle 时
// (followUp+triggerTurn 起一轮)。deliveredAt 只在通知 message_end(真正进入会话上下文)时
// 置位 → 注入失败/Esc 清队列后由下一个注入点自愈重投(不盲盖)。consumedAt 由 BashBgStatus
// 读取终态任务置位(结果已随状态进上下文), 以及 BashBgStop 的停止请求置位(停止回执即结果,
// 不再补推);模型 Read 终态日志只置 outputReadAt ——
// 输出已看到, 但 exit code 只在通知里, 所以通知照投、仅省略尾部(见下)。
// 完成时刻的"是否空闲"用**本任务启动调用方 ctx** 的 live isIdle(随任务绑定;不设"最近一次
// ctx"这类全局值 —— 被会话归属守卫拒收的旁会话调用(子代理/多主会话 SDK 宿主)不得影响本
// 会话判定;探针缺席的宿主按 idle, 退回"完成即投递"旧行为)。尾部摘要在同步段读取: 每轮
// turn_end 不引入 fs 往返(缩短 Esc 中止窗口), 且"查投影→投递"之间没有 await 插入点 ——
// 时序安全性本身由 runner/agent-processEvents 逐 handler await 保证(emit 未返回前 loop
// 不会 poll steering), 这里的同步读是延迟选择, 不是时序前提。
//
// 取输出(Read 优先): 终态输出改为 Read 任务的
// output 文件(本仓 Read 已支持 >10MB 流式范围读, offset/limit 可取尾部)。本扩展据此把
// BashBgStatus 收缩为"状态 + 运行中增量 + 列表", 通知/工具结果都指向日志路径, 终态全量优先
// Read; Read 命中日志只置 outputReadAt(通知省略尾部), 不置 consumedAt —— 否则先 Read 的模型
// 会丢掉只在通知里出现的 exit code。只有看到尾部的 Read 才置位: Read 被行/字节上限截断、或
// limit 提前停时(details.truncation / details.moreLines)尾部没进上下文, 通知照带尾摘要。
//
// 与前台 Bash 不同的两处语义决定(实装核实):
//  1. timeout: 前台 timeout 只管前台等待, 后台执行不受它约束;
//     后台默认不限期(否则长时任务会被默认 600s 超时终止)。本实现: 显式传 timeout
//     才生效(超时 SIGKILL 树杀 → 通知 exit 137), 省略 = 不限期; 超大值 clamp 到 timer 上限
//     (对齐前台 MAX_TIMER_DELAY_MS 防溢出语义); 非法值(<=0/非有限)拒收 → 前台跑前台同款校验错误。
//  2. 降级: bash 的 `options.operations` 注入了自定义/远端 exec 后端(SSH 等本地后台无意义)或
//     bridge 未注册/拒收 → 前台照跑(后台任务被禁用时的降级语义)。后台字段静默无效, 不报错不阻塞。
//
// spawn 生命周期:子进程 stdout/stderr **直接写日志文件
// fd**(子进程直接写 fd, 不经 JS 中转),父进程只做 stat/读取/exit watch。不能用 JS pipe tee:
// 管道在父进程持有
// 可读端会把 event loop 挂住(print 模式退不出、8h 任务挂满 8h),父进程退出后子进程写管道即
// SIGPIPE 死(detach 假象)。子进程 child.unref():父进程随时退出, 任务照跑、日志照写 —— 这才
// 是真的 detach 语义(进程退出后,新进程仍可从日志文件 tail 输出)。
// 由此的边界:exit watch / 完成通知 / timeout / 256MB 体量止损只在**本进程存活期间**有效
// (session_shutdown 只取消 watch 不杀进程;进程退出后仅"进程活着+日志在长"成立)。
//
// 完成判据(修正):shell 退出 ≠ 产出结束 —— fd 直写下孙进程(`cmd &`)继承 log fd
// 继续写, 此前监控随 shell exit 全部解除, 通知谎报 done 而日志无界生长。POSIX detached 语义
// (组长 pgid = shell pid)提供判据与刀:kill(-pgid, 0) 探测组存活性(组内还有任何成员即成功),
// killProcessTree 的负 pid 组杀在组长死后依然可达。故:shell exit 时组仍有成员 → task 转
// lingering(不 finalize, 通知/timeout/体量照常武装, 巡检每 BG_SIZE_WATCH_MS 探组), 组空
// 才置 done;"显式 timeout / 256MB 超限"对组(含孙进程)照杀。孙进程自行 setsid(守护进程)
// 逃出组 —— 完成信号仍提前, 与改造前同界, 已知限制。win32 无负 pid 语义, 退化为旧行为。
//
// 日志回收:本目录核心写入方曾无任何 reaper(对照 core 的 quit-time sweep),
// 256MB/文件 × 跨会话/重启累积无界, 唯一外部回收是 OS 对 /tmp 的例行清理(通常 3 天)。
// 新会话启动时按 mtime TTL 清扫(默认 72h, 对齐 /tmp 水位), 活动任务日志跳过。
//
// 拒收机制(核实):主循环与嵌套 executeTool 的工具 ctx 都由 runner 的 ctxFactory 补齐
// (tool-definition-wrapper.ts `ctx ?? ctxFactory?.()`),**从不为 undefined**;ctx===undefined 只是
// 防御性兜底。子代理会话实际靠会话归属守卫(sessionId 不匹配)拒收;嵌套同会话调用被接受
// (起后台任务、通知回投主会话, 行为无害)。同进程多主 AgentSession(SDK 宿主形态)下 bridge
// 为进程级 last-wins:旧会话静默退前台 —— 已知限制, 头注声明于此。
//
// 其它已知限制(有意):通知尾部/增量按字节窗口截断, 边界切在多字节 UTF-8 字符上时该次摘要首/尾出一个 U+FFFD(纯
// 摘要无损数据, 全量有落盘路径);`&`/nohup warning 的正则可能对命令里出现字面 "nohup" 误
// 报(一次性纯提示)。
//
// LINGCODE_BG_SHELL=off 可整体关停(不注册任何东西, bash 后台字段退化为前台)。
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { mkdir, open, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	formatSize,
	getShellConfig,
	killProcessTree,
	logExtensionTelemetry,
	resolveExplicitTimeoutMs,
	resolveSignalExitCode,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveReadProbePath } from "../shared/read-probe.ts";
import { renderBgShellNotification } from "./notification-render.ts";

const LOG_PREFIX = "[bg-shell]";

/** 并发后台任务上限(防失控 runaway;超限返回提示文本, 不 spawn)。只数未完成项, 已完成条目不清名额。 */
const BG_TASK_LIMIT = 32;
/** 已完成任务在 registry 的保留条数上限(供 BashBgStatus 回看;超出先淘汰已投/已消费的最老者,
 *  欠送者永不淘汰, 见 evictCompleted;日志文件不动)。LINGCODE_BG_DONE_KEEP_LIMIT 仅测试注入。 */
function doneKeepLimit(): number {
	const raw = Number(process.env.LINGCODE_BG_DONE_KEEP_LIMIT);
	return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 64;
}
/** 完成通知合批上限(字符/任务数;先到先停,余量由下一个注入点接力)。投影式投递的批次是
 *  "注入点上全部欠送任务",没有上限时会拼出超出必要体积的单条消息。 */
const NOTIFY_BATCH_MAX_CHARS = 16 * 1024;
const NOTIFY_BATCH_MAX_TASKS = 32;
/** 通知里每任务输出尾部摘要上限(字节)。全量有落盘路径, BashBgStatus 按需拉更多。 */
const NOTIFY_TAIL_BYTES = 2048;
/** BashBgStatus 单次增量读上限(字节);超出提示"再次调用继续读"。 */
const STATUS_CHUNK_BYTES = 64 * 1024;
/** 单任务日志体量上限:超限树杀(后台任务无 timeout, 只能靠体量止损)。 */
const BG_MAX_LOG_BYTES = 256 * 1024 * 1024;
/** 后台任务体量巡检间隔(unref: 不持留 event loop;lingering 组探测同轮, 见 BgTask.shellExited)。 */
const BG_SIZE_WATCH_MS = 5000;

const NOTIFY_CUSTOM_TYPE = "bashBgDone";
const NUDGE_CUSTOM_TYPE = "bashBgPendingNudge";

interface BgTask {
	taskId: string;
	command: string;
	outPath: string;
	startedAt: number;
	/** session_shutdown / 组空 finalize 后置空;lingering(shell 退、组未空)期间保留:
	 *  组杀(killProcessTree 负 pid)与组探测都靠它的 pid(=组长 pgid)。 */
	proc: ChildProcess | undefined;
	/** 'exit' 事件记录的 shell 终态(lingering 结束时终态取自它;被我方树杀则覆盖为 SIGKILL)。 */
	shellExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
	/** shell 已退而产出组仍有成员。置位后不 finalize, 巡检探测组空才终。 */
	shellExited: boolean;
	/** 我方主动树杀(timeout/体量)标志:终态呈现 128+SIGKILL, 不用 shell 旧码。 */
	killedByUs: boolean;
	timeoutMs: number | undefined;
	timeoutHandle: NodeJS.Timeout | undefined;
	/** 体量巡检(fd 直写模式下没有流, 只能周期 stat;unref 不持留 event loop)。 */
	sizeMonitor: NodeJS.Timeout | undefined;
	killedForSize: boolean;
	timedOut: boolean;
	/** 模型经 BashBgStop 主动停:终态同样呈现 137, 但状态行标注"stopped"(区别于 timeout/体量)。 */
	stoppedByUser: boolean;
	spawnError: string | undefined;
	done: { exitCode: number; endedAt: number } | undefined;
	/** 状态投影标记(见头注): deliveredAt 只在通知 message_end 闭环(不盲盖,投递失败/队列被
	 *  Esc 清 → 下一注入点自愈重投);consumedAt 由 BashBgStatus 读取终态置位(结果已随状态进
	 *  上下文), 或由 BashBgStop 的停止请求置位(停止回执即结果);两者都不再补推通知。
	 *  outputReadAt 只表示模型已 Read 过终态日志 —— 通知仍要投递(退出码只在这里), 只是省略尾部;
	 *  与 consumedAt 分开是因为 Read 拿不到 exit code, 不能因此吞掉通知。 */
	deliveredAt: number | undefined;
	consumedAt: number | undefined;
	outputReadAt: number | undefined;
	/** BashBgStatus 已读游标(字节):实现"上次读取后新增"的增量语义(仅 running 期消费)。 */
	readOffset: number;
}

function commandHead(command: string, max = 80): string {
	const oneLine = command.replace(/\s+/g, " ").trim();
	return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

function elapsedSec(task: BgTask): string {
	return `${(((task.done ? task.done.endedAt : Date.now()) - task.startedAt) / 1000).toFixed(1)}s`;
}

/** 当前落盘字节数(fd 直写: 事实源是文件, 不是我们数出来的)。 */
async function logSize(task: BgTask): Promise<number> {
	return (await stat(task.outPath).catch(() => undefined))?.size ?? task.readOffset;
}

/** 读取 [start, start+maxBytes) 增量;返回 {text, read, size}。 */
async function readRange(
	path: string,
	start: number,
	maxBytes: number,
): Promise<{ text: string; read: number; size: number }> {
	const size = (await stat(path).catch(() => undefined))?.size ?? 0;
	if (start >= size) return { text: "", read: 0, size };
	const handle = await open(path, "r").catch(() => undefined);
	if (!handle) return { text: "", read: 0, size };
	try {
		const length = Math.min(maxBytes, size - start);
		const buffer = Buffer.alloc(length);
		const { bytesRead } = await handle.read(buffer, 0, length, start);
		return { text: buffer.subarray(0, bytesRead).toString("utf-8"), read: bytesRead, size };
	} catch {
		return { text: "", read: 0, size };
	} finally {
		await handle.close().catch(() => {});
	}
}

export default function bgShell(pi: ExtensionAPI) {
	if (process.env.LINGCODE_BG_SHELL === "off") {
		logExtensionTelemetry(`${LOG_PREFIX} disabled (LINGCODE_BG_SHELL=off)`);
		return;
	}

	const tasks = new Map<string, BgTask>();
	/** 已发过收尾 nudge 的 taskId(per-taskSet 一次性: 同一批 pending 不二次 nudge, 否则
	 * settled → nudge → 新 turn → settled → nudge 无限循环)。 */
	const nudgedTaskIds = new Set<string>();
	let ownSessionId: string | undefined;
	let warnedSelfBackground = false;
	let exitTelemetryKey: string | undefined;
	/** session_shutdown 后为 true:不再投递通知。dispose 不发 session_shutdown 的路径
	 * (agent-session.dispose 只 invalidate)由 deliverNotifications 的 try/catch 兜底, 见头注。 */
	let closed = false;

	// ---------- 输出落盘 ----------
	let logDir: string | undefined;
	/** bg 日志目录(默认 tmpdir/.lingcode/bg;LINGCODE_BG_LOG_DIR 仅测试注入, 隔离产物随用例清理)。 */
	function bgLogDir(): string {
		return process.env.LINGCODE_BG_LOG_DIR ?? join(tmpdir(), ".lingcode", "bg");
	}
	async function ensureLogDir(): Promise<string | undefined> {
		if (logDir === undefined) {
			// 成功才缓存 —— mkdir 失败(tmpdir 不可写等)返回 undefined → 拒收 → 前台
			// 降级, 且**不缓存坏目录**(原实现的 catch 赋值被下一行无条件覆写, 坏目录终身缓存,
			// 一次瞬态失败=本进程余生全部前台降级且零遥测)。下次任务重试 mkdir。
			try {
				const dir = bgLogDir();
				await mkdir(dir, { recursive: true });
				logDir = dir;
			} catch (err) {
				logExtensionTelemetry(
					`${LOG_PREFIX} log dir unavailable, will retry on next task: ${err instanceof Error ? err.message : String(err)}`,
				);
				return undefined;
			}
		}
		return logDir;
	}

	/** 陈旧日志回收(详由见头注):按 mtime TTL, 活动任务日志(含 lingering)跳过。 */
	async function sweepStaleLogs(): Promise<void> {
		const dir = logDir ?? bgLogDir();
		const raw = Number(process.env.LINGCODE_BG_LOG_RETENTION_HOURS);
		const ttlMs = (Number.isFinite(raw) && raw > 0 ? raw : 72) * 3_600_000;
		try {
			const names = await readdir(dir);
			const active = new Set([...tasks.values()].map((t) => t.outPath));
			const cutoff = Date.now() - ttlMs;
			for (const name of names) {
				const p = join(dir, name);
				if (active.has(p)) continue;
				const s = await stat(p).catch(() => undefined);
				if (s?.isFile() && s.mtimeMs < cutoff) await rm(p, { force: true }).catch(() => {});
			}
		} catch {
			// 目录尚未创建/不可读:安静跳过(首个任务会 mkdir)。
		}
	}

	// ---------- 完成通知(状态投影) ----------
	/** 交付标记: 幂等置位。deliveredAt 不在此处盲盖 —— 只在 message_end 闭环(见注入点)。 */
	function markConsumed(task: BgTask, via: string): void {
		if (task.consumedAt !== undefined) return;
		task.consumedAt = Date.now();
		logExtensionTelemetry(`${LOG_PREFIX} ${task.taskId} result consumed via ${via}`);
	}

	/** 输出已读标记: 只抑制通知尾部, 不抑制通知本身。Read 只拿得到输出、拿不到 exit code,
	 *  若在这里置 consumedAt, 模型在投递前先 Read 就会永久丢掉退出码。 */
	function markOutputRead(task: BgTask, via: string): void {
		if (task.outputReadAt !== undefined) return;
		task.outputReadAt = Date.now();
		logExtensionTelemetry(`${LOG_PREFIX} ${task.taskId} output read via ${via}`);
	}

	function taskResultLines(task: BgTask, logBytes: number | undefined): string[] {
		const lines: string[] = [];
		const state = task.done ? `exit ${task.done.exitCode}` : "running";
		const size = logBytes === undefined ? "" : `, log ${formatSize(logBytes)}`;
		lines.push(`${task.taskId}: ${state} after ${elapsedSec(task)}${size}  $ ${commandHead(task.command)}`);
		if (task.timedOut) lines.push("  killed by timeout (explicit timeout param)");
		if (task.killedForSize) lines.push(`  killed: log exceeded ${BG_MAX_LOG_BYTES >> 20}MB`);
		if (task.stoppedByUser) lines.push("  stopped via BashBgStop");
		if (task.spawnError) lines.push(`  spawn error: ${task.spawnError}`);
		return lines;
	}

	/** 单任务通知块(尾摘要 + 全量落盘指针)。模型已 Read 过该日志时省略尾部, 但保留状态行
	 *  (exit code 不写进日志, 只能由通知携带)。 */
	function taskNotifyBlock(task: BgTask, tail: string, logBytes: number | undefined): string {
		const lines = taskResultLines(task, logBytes);
		if (task.outputReadAt !== undefined) {
			lines.push("  output omitted (already read via Read)");
		} else {
			const trimmed = tail.trimEnd();
			if (trimmed) {
				for (const line of trimmed.split("\n")) lines.push(`  | ${line}`);
			}
		}
		lines.push(`  full log: ${task.outPath}`);
		return lines.join("\n");
	}

	function buildNotifyText(blocks: string[]): string {
		const header =
			blocks.length === 1 ? "Background task completed:" : `${blocks.length} background tasks completed:`;
		return [
			header,
			...blocks,
			"Continue your work. Read the full log when you need the complete output (use offset/limit for large files); BashBgStatus(task_id) returns status and any output written since your last check.",
		].join("\n");
	}

	/** 读尾部+大小(同步;通知路径专用, 见头注: 投递必须在 emit 的同步段内完成)。
	 *  通知与 BashBgStatus 拉取共用这一份实现 —— 失败契约(出错 → text "",size undefined)
	 *  是 taskNotifyBlock 省略 log 段的判据, 双实现漂移会静默改变通知形态。 */
	function readTailSync(path: string, maxBytes: number): { text: string; size: number | undefined } {
		try {
			const size = statSync(path).size;
			if (size === 0) return { text: "", size: 0 };
			const length = Math.min(maxBytes, size);
			const handle = openSync(path, "r");
			try {
				const buffer = Buffer.alloc(length);
				const bytesRead = readSync(handle, buffer, 0, length, size - length);
				return { text: buffer.subarray(0, bytesRead).toString("utf-8"), size };
			} finally {
				closeSync(handle);
			}
		} catch {
			return { text: "", size: undefined };
		}
	}

	/** 欠送集合(状态投影): 终态且未投递、未消费。注入点实时查询 —— 投递失败/队列被 Esc 清掉/
	 *  崩溃丢投时集合不变, 下一个注入点自愈重投;consumed(模型已取走结果)自然摘除。 */
	function pendingNotify(): BgTask[] {
		return [...tasks.values()]
			.filter((t) => t.done !== undefined && t.deliveredAt === undefined && t.consumedAt === undefined)
			.sort((a, b) => (a.done?.endedAt ?? a.startedAt) - (b.done?.endedAt ?? b.startedAt));
	}

	/** 合并投递: 批上限先到先停(首任务无条件入批, 保"链必然收敛"), 余量留给下一个注入点。
	 *  deliveredAt 一律以 message_end 闭环(不盲盖): pi.sendMessage 是 fire-and-forget
	 *  (异步 rejection 只经 runner.emitError 逃离, 扩展侧 try/catch 看不到), 投递失败/被清
	 *  → 不盖章 → 下一注入点重投。 */
	function deliverNotifications(opts: { deliverAs: "steer" | "followUp" | "nextTurn"; triggerTurn?: boolean }): void {
		if (closed) return;
		const pending = pendingNotify();
		if (pending.length === 0) return;
		const chosen: BgTask[] = [];
		const blocks: string[] = [];
		/** 折叠摘要的体量配料(notification-render.ts 读;键即 task.taskId)。 */
		const logSizes = new Map<string, number | undefined>();
		let budget = NOTIFY_BATCH_MAX_CHARS;
		for (const task of pending) {
			if (chosen.length >= NOTIFY_BATCH_MAX_TASKS) break;
			const { text: tail, size } = readTailSync(task.outPath, NOTIFY_TAIL_BYTES);
			const block = taskNotifyBlock(task, tail, size);
			if (blocks.length > 0 && block.length > budget) break;
			chosen.push(task);
			logSizes.set(task.taskId, size);
			blocks.push(block);
			budget -= block.length;
		}
		try {
			pi.sendMessage(
				{
					customType: NOTIFY_CUSTOM_TYPE,
					content: [{ type: "text", text: buildNotifyText(blocks) }],
					display: true,
					details: {
						// command/logBytes 是 TUI 折叠摘要的配料(notification-render.ts 读);
						// 模型读的是 content 文本, 不读 details。
						tasks: chosen.map((task) => ({
							taskId: task.taskId,
							exitCode: task.done?.exitCode ?? null,
							outPath: task.outPath,
							elapsedMs: (task.done?.endedAt ?? Date.now()) - task.startedAt,
							timedOut: task.timedOut,
							command: commandHead(task.command),
							logBytes: logSizes.get(task.taskId),
						})),
					},
				},
				opts,
			);
			logExtensionTelemetry(
				`${LOG_PREFIX} notify batch=${chosen.length} deliverAs=${opts.deliverAs} tasks=${chosen.map((t) => `${t.taskId}:${t.done?.exitCode}`).join(",")}`,
			);
		} catch (err) {
			// teardown 后 assertActive 同步 throw 等: 不盖章 → 下一个注入点重投(会话已死则自然停)。
			logExtensionTelemetry(`${LOG_PREFIX} notify dropped: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	/** 投递时的中断闸(与 subagent 同政策): 用户主动中止/run 末轮 error 之后, 完成通知静默
	 *  落 nextTurn 随下次交互送达, 不自动唤起会话。单一状态:aborted 也编码在 reason 里,
	 *  不另设布尔(两个字段各自置位/复位会漂移)。 */
	let lastSettleRunEndReason: string | undefined;
	function interruptedRun(): boolean {
		return lastSettleRunEndReason === "aborted" || lastSettleRunEndReason === "error";
	}

	/** run 终局原因自查(agent_settled 事件只带 aborted): 从会话 branch 取末条 assistant 的
	 *  stopReason, 与 subagent 同源读法;ctx/timeline 不可达(测试/SDK 宿主)时 undefined =
	 *  按正常处理。 */
	function lastAssistantStopReason(ctx: ExtensionContext | undefined): string | undefined {
		const branch = ctx?.sessionManager?.getBranch?.();
		if (!branch) return undefined;
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i] as { type?: string; message?: { role?: string; stopReason?: string } };
			if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
			return entry.message.stopReason;
		}
		return undefined;
	}

	/** live idle 判定(probe 随任务绑定, 见桥 handler): isIdle 是 agent-session 的 live getter,
	 *  dispose 后随 assertActive 抛 → 落档并按 busy 处理(宁等下一个注入点, 也不误起一轮)。
	 *  probe 缺席(宿主不提供该面)按 idle —— 退回"完成即投递"的旧行为。 */
	function sessionIdle(probe: (() => boolean) | undefined): boolean {
		if (probe === undefined) return true;
		try {
			return probe();
		} catch (err) {
			logExtensionTelemetry(
				`${LOG_PREFIX} idle probe failed (treating as busy): ${err instanceof Error ? err.message : String(err)}`,
			);
			return false;
		}
	}

	/** 完成时刻的投递形态: 正常 → 起一轮;中断/error 之后 → nextTurn 静默停放。 */
	function deliverOnIdle(): void {
		if (interruptedRun()) deliverNotifications({ deliverAs: "nextTurn" });
		else deliverNotifications({ deliverAs: "followUp", triggerTurn: true });
	}

	/** 完成条目淘汰: 欠送者(!delivered && !consumed)永不淘汰(否则最老的待投任务被裁掉、
	 *  通知静默丢失);先裁已投/已消费的最老者。欠送堆积是暂态, 允许 registry 暂超上限。 */
	function evictCompleted(): void {
		const done = [...tasks.values()].filter((t) => t.done !== undefined);
		let excess = done.length - doneKeepLimit();
		if (excess <= 0) return;
		const victims = done
			.filter((t) => t.deliveredAt !== undefined || t.consumedAt !== undefined)
			.sort((a, b) => a.startedAt - b.startedAt);
		for (const victim of victims) {
			if (excess <= 0) return;
			tasks.delete(victim.taskId);
			excess--;
		}
	}

	// ---------- spawn / watch ----------
	/** 产出组存活性:detached 组长 pid 即 pgid, kill(-pgid, 0) 在组内还有任何成员
	 *  (shell 或持 log fd 的孙进程)时成功。非 ESRCH 杂错(pgid 数被无关进程复用的极端 EPERM)
	 *  按"退干净"处理, 宁终态早到也不让任务永久挂起;win32 无负 pid 语义, 视作组空(退化旧行为)。 */
	function processGroupAlive(pgid: number): boolean {
		if (process.platform === "win32") return false;
		try {
			process.kill(-pgid, 0);
			return true;
		} catch {
			return false;
		}
	}

	/** 从 task 里取产出组 pgid:lingering 期 proc 保留(pid=组长 pgid 仍有效),
	 *  finalize/shutdown 置空后所有 kill 点自然停摆(与“监控只在本进程存活期”边界一致)。 */
	function taskPgid(task: BgTask): number | undefined {
		return task.proc?.pid;
	}

	function killForSize(task: BgTask): void {
		if (task.killedForSize) return;
		task.killedForSize = true;
		task.killedByUs = true;
		const pgid = taskPgid(task);
		if (pgid !== undefined) killProcessTree(pgid);
	}

	function clearTaskHandles(task: BgTask): void {
		if (task.timeoutHandle) {
			clearTimeout(task.timeoutHandle);
			task.timeoutHandle = undefined;
		}
		if (task.sizeMonitor) {
			clearInterval(task.sizeMonitor);
			task.sizeMonitor = undefined;
		}
	}

	async function startBackgroundTask(start: {
		command: string;
		cwd: string;
		env: NodeJS.ProcessEnv;
		timeout: number | undefined;
		shellPath: string | undefined;
		/** 本任务完成时刻的 idle 探针(会话 live getter, 由桥 handler 从**本任务调用方**的 ctx
		 *  提取;缺省 = 宿主不提供该面, 按 idle 处理)。 */
		idleProbe: (() => boolean) | undefined;
	}): Promise<{ content: Array<{ type: "text"; text: string }>; details?: unknown } | undefined> {
		// timeout 校验+钳制走前台同一实现(此前三处手抄,"与前台同款"只靠注释);
		// 非法值拒收 → 前台跑, 前台 resolveTimeoutMs 的校验错误原样呈现给模型。
		let timeoutMs: number | undefined;
		if (start.timeout !== undefined) {
			try {
				timeoutMs = resolveExplicitTimeoutMs(start.timeout);
			} catch {
				return undefined;
			}
		}
		const activeCount = [...tasks.values()].filter((t) => !t.done).length;
		if (activeCount >= BG_TASK_LIMIT) {
			return {
				content: [
					{
						type: "text",
						text: `Background task limit reached (${BG_TASK_LIMIT} concurrent). Wait for pending tasks to complete or check them with BashBgStatus before starting new ones.`,
					},
				],
				details: { limit: BG_TASK_LIMIT },
			};
		}
		const dir = await ensureLogDir();
		if (dir === undefined) return undefined;
		const taskId = `bg-${randomUUID().slice(0, 8)}`;
		const outPath = join(dir, `${taskId}.log`);

		// 前台同壳:settings 的 shellPath 随桥载荷下发, getShellConfig(start.shellPath)
		// 与前台 getShellConfig(options?.shellPath) 同参 —— 自定义 shell 的后台命令不再退默认壳;
		// 路径不存在时前台降级, 由前台给出一致报错。
		let shellConfig: ReturnType<typeof getShellConfig>;
		try {
			shellConfig = getShellConfig(start.shellPath);
		} catch {
			return undefined; // 前台降级: 前台路径会给出一致报错
		}
		// fd 直写:打开日志文件(失败同降级),子进程 stdio 直连该 fd。
		let logHandle: Awaited<ReturnType<typeof open>>;
		try {
			logHandle = await open(outPath, "w");
		} catch {
			return undefined;
		}
		const commandFromStdin = shellConfig.commandTransport === "stdin";
		let child: ChildProcess;
		try {
			child = spawn(shellConfig.shell, commandFromStdin ? shellConfig.args : [...shellConfig.args, start.command], {
				cwd: start.cwd,
				// detached(POSIX 新进程组): timeout/体量超限的树杀依赖进程组(killProcessTree 用
				// -pid 组杀)。**不 trackDetached** —— 那是"父进程收信号时一起杀"的清单, 后台
				// 任务语义相反。unref: 父进程(如 print 模式)可自由退出, 任务照跑。
				detached: process.platform !== "win32",
				env: start.env,
				// fd 直写(见头注):管道会让父进程 event loop 挂死、父退后子进程 SIGPIPE。
				stdio: [commandFromStdin ? "pipe" : "ignore", logHandle.fd, logHandle.fd],
				windowsHide: true,
			});
		} catch {
			// spawn 同步错误(如 cwd 已删): 让前台路径给出与现状一致的报错。
			await logHandle.close().catch(() => {});
			return undefined;
		}
		const task: BgTask = {
			taskId,
			command: start.command,
			outPath,
			startedAt: Date.now(),
			proc: child,
			shellExit: undefined,
			shellExited: false,
			killedByUs: false,
			timeoutMs,
			timeoutHandle: undefined,
			sizeMonitor: undefined,
			killedForSize: false,
			timedOut: false,
			stoppedByUser: false,
			spawnError: undefined,
			done: undefined,
			deliveredAt: undefined,
			consumedAt: undefined,
			outputReadAt: undefined,
			readOffset: 0,
		};
		tasks.set(taskId, task);

		const finalize = () => {
			if (task.proc === undefined) return; // watch 已被 session_shutdown / new 取消, 或已 finalize
			task.proc = undefined;
			clearTaskHandles(task);
			// 退出码语义对齐前台 resolveSignalExitCode:自家 timeout/体量树杀走
			// SIGKILL → 137;外源信号杀呈现真实信号值;shell 旧码在 lingering 被我们杀时让位。
			task.done = {
				exitCode: resolveSignalExitCode(
					task.killedByUs ? null : task.shellExit?.code,
					task.killedByUs ? "SIGKILL" : task.shellExit?.signal,
				),
				endedAt: Date.now(),
			};
			evictCompleted();
			// 完成通知(状态投影): 会话空闲则即刻投递(起一轮);busy 时零动作 —— turn_end 注入
			// 点下一轮投(steer, 下一模型调用前注入),agent_settled 收 run 边界死区。
			if (sessionIdle(start.idleProbe)) deliverOnIdle();
		};
		// exit watch:fd 直写下无流要排空, 'exit' 事件即 shell 终态(error 事件为异步 spawn 失败);
		// 但 shell 退出 ≠ 产出结束—— 组内孙进程仍持 log fd 写时转 lingering, 组空才 finalize。
		child.once("exit", (code, signal) => {
			task.shellExit = { code, signal };
			const pgid = child.pid;
			if (pgid !== undefined && !task.killedByUs && processGroupAlive(pgid)) {
				task.shellExited = true;
				return;
			}
			finalize();
		});
		child.once("error", (err: Error) => {
			if (task.done || task.shellExited) return;
			// 异步 spawn 失败:记 error 文案, 按进程未起成功收尾(exit 1)。
			task.spawnError = err.message;
			task.shellExit = { code: 1, signal: null };
			finalize();
		});

		if (commandFromStdin) {
			child.stdin?.on("error", () => {});
			child.stdin?.end(start.command);
		}
		// 不持留父进程 event loop(头注 spawn 生命周期)。
		child.unref();
		// fd 已被子进程接管 posix_spawn/新建进程时 dup, 父侧即可关。
		// 必须在挂好 exit/error 监听之后再 await: 极短命令可能在 close 期间退出,
		// 监听缺位会丢 'exit' 事件, 任务永远停在 running。
		await logHandle.close().catch(() => {});
		if (!task.done) {
			// 显式 timeout 才生效(见头注语义 1, 校验+钳制已前置);树杀对整个产出组(含孙进程)。
			if (timeoutMs !== undefined) {
				task.timeoutHandle = setTimeout(() => {
					if (task.done) return;
					task.timedOut = true;
					task.killedByUs = true;
					const pgid = taskPgid(task);
					if (pgid !== undefined) killProcessTree(pgid);
					// shell 在场则它的 'exit'(SIGKILL)会 finalize;lingering 时组内成员被杀,
					// 巡检探测到组空后 finalize, 终态经 killedByUs 呈现 137。
				}, timeoutMs);
				task.timeoutHandle.unref?.();
			}

			// 体量巡检:fd 直写没有流钩子, 周期 stat(unref;进程退出后自然消散);
			// 同轮承担 lingering 的组探测(shell 已退、组未空时等组)。
			task.sizeMonitor = setInterval(() => {
				if (task.done) {
					clearTaskHandles(task);
					return;
				}
				if (task.shellExited) {
					const pgid = taskPgid(task);
					if (pgid === undefined || !processGroupAlive(pgid)) {
						finalize(); // 产出组空:真终态(通知此刻对齐"输出真的停了")
						return;
					}
				}
				void stat(task.outPath)
					.then((s) => {
						if (s.size > BG_MAX_LOG_BYTES) killForSize(task);
					})
					.catch(() => {});
			}, BG_SIZE_WATCH_MS);
			task.sizeMonitor.unref?.();
		}

		const lines: string[] = [
			"Running in background. You will be notified when it completes — do not poll.",
			`taskId: ${taskId}`,
			`log: ${outPath}`,
		];
		if (child.pid) lines.push(`pid: ${child.pid}`);
		lines.push(
			"Interim output: call BashBgStatus with the task_id (returns only output written since your last check). When it completes, read the log for the full output.",
			"Note: if this lingcode process exits, the task keeps running and keeps writing the log, but no further notification will be delivered in this session.",
		);
		// 命令自带后台化(&/nohup): 提醒一次 —— 完成信号现在等整个产出组(后 '&' 的
		// 常见形态已能等到), 但自行 setsid/daemon 化的孙进程逃出组外, 通知仍会提前且杀不到。
		if (!warnedSelfBackground && /(\s|^)nohup\s|[^\S\n]&\s*$/.test(start.command)) {
			warnedSelfBackground = true;
			lines.push(
				"Note: this command appears to background itself ('&' or nohup). Prefer passing the long-running command directly — completion is signaled when the whole process group exits, and a daemon that starts its own session (setsid) escapes both the kill and the completion signal.",
			);
		}
		logExtensionTelemetry(
			`${LOG_PREFIX} start ${taskId} pid=${child.pid ?? "-"} timeout=${start.timeout ?? "-"} cmd=${commandHead(start.command, 200)}`,
		);
		return {
			content: [{ type: "text", text: lines.join("\n") }],
			details: { taskId, logPath: outPath, pid: child.pid ?? null },
		};
	}

	// ---------- 桥注册 ----------
	const bgShellBridge = {
		startBackground: async (start: {
			command: string;
			cwd: string;
			env: NodeJS.ProcessEnv;
			timeout: number | undefined;
			shellPath: string | undefined;
			ctx: { sessionManager: { getSessionId(): string } } | undefined;
		}) => {
			// 防御性兜底:产线主/嵌套路径的 ctx 都由 runner ctxFactory 补齐, 这里仅防
			// SDK 直连工具的自定义接线;ctx 缺席 → 拒收 → bash 前台降级(见头注拒收机制)。
			if (start.ctx === undefined) return undefined;
			const sessionId = start.ctx.sessionManager.getSessionId();
			// 子代理会话(noExtensions, 自建 runner):sessionId 不同 → 拒收 → 前台降级。
			if (ownSessionId !== undefined && sessionId !== ownSessionId) return undefined;
			// idle 探针随任务绑定(本任务调用方的 ctx), 不接受任何全局"最近值": 被上面守卫拒收的
			// 旁会话调用(子代理/多主会话 SDK 宿主)不得影响本会话判定。结构化读取, 不依赖 core 的
			// ExtensionContextLike 扩面(ctx 缺席/无该面 → undefined → 完成即投递的旧行为)。
			const ctxWithIdle = start.ctx as { isIdle?: () => boolean };
			return startBackgroundTask({
				...start,
				idleProbe: typeof ctxWithIdle.isIdle === "function" ? ctxWithIdle.isIdle.bind(start.ctx) : undefined,
			});
		},
	};
	if (typeof pi.registerBgShellBridge === "function") {
		// 实例化期匿名注册(session_start 未发过的会话仍可达);session_start 再以本会话 id 认领会话槽
		// (同进程多主 AgentSession 下 bash 按 ctx sessionId 取桥, 旧会话不被覆盖)。
		pi.registerBgShellBridge(bgShellBridge);
	}

	// ---------- BashBgStatus 状态/增量工具(终态全量走 Read; 运行中增量防模型退回 nohup+sleep) ----------
	const bgStatusSchema = Type.Object({
		task_id: Type.Optional(
			Type.String({
				description:
					"Return output and status for this background task (output since your last check). Omit to list all background tasks.",
			}),
		),
	});
	pi.registerTool({
		name: "BashBgStatus",
		label: "Background task status",
		description:
			"Check background tasks started with the Bash tool's run_in_background parameter.\n\n- Without arguments: list all background tasks for this session (pending and completed), with taskId, state, elapsed time, and log path.\n- With task_id: return status plus any output written since your last check (increments; call repeatedly for more). For full output, prefer reading the task's log file with Read (use offset/limit for large files); a finished task's tail is also returned here.\n\nUse this for status/incremental output instead of sleep-polling: you are notified automatically when a background task completes. (Not available when the bg-shell extension is disabled or the Bash tool set is restricted.)",
		promptSnippet: "Check background task output/state (Bash run_in_background)",
		parameters: bgStatusSchema,
		async execute(_toolCallId, params) {
			const textParts: string[] = [];
			let details: Record<string, unknown> | undefined;
			if (params.task_id === undefined) {
				const list = [...tasks.values()];
				const running = list.filter((t) => !t.done);
				const done = list.filter((t) => t.done);
				if (list.length === 0) {
					textParts.push(
						"No background tasks in this session. Start one with the Bash tool's run_in_background parameter.",
					);
				} else {
					textParts.push(
						`Background tasks: ${running.length} running, ${done.length} completed (most recent last)`,
					);
					for (const task of running) {
						textParts.push(
							`running ${task.taskId}  ${elapsedSec(task)}  ${await logSize(task)}B  $ ${commandHead(task.command)}`,
						);
					}
					for (const task of done) {
						const doneInfo = task.done;
						if (doneInfo === undefined) continue;
						textParts.push(
							`done    ${task.taskId}  exit ${doneInfo.exitCode}  ${elapsedSec(task)}  $ ${commandHead(task.command)}`,
							`        log: ${task.outPath}`,
						);
					}
					textParts.push(
						"Read a finished task's log for full output; use BashBgStatus with a task_id for status and output written since your last check.",
					);
				}
				details = { running: running.length, completed: done.length };
			} else {
				const task = tasks.get(params.task_id);
				if (task === undefined) {
					textParts.push(
						`Unknown task_id: ${params.task_id}. Known tasks: ${[...tasks.keys()].join(", ") || "(none)"}`,
					);
					details = { unknownTaskId: true };
				} else {
					const state = task.done
						? `completed, exit ${task.done.exitCode}, after ${elapsedSec(task)}`
						: `running, elapsed ${elapsedSec(task)}`;
					textParts.push(`${task.taskId}: ${state}`);
					if (task.shellExited && !task.done) {
						textParts.push("shell exited; background children still running (completion waits for them)");
					}
					if (task.timeoutMs) textParts.push(`timeout: ${task.timeoutMs}ms`);
					if (task.timedOut) textParts.push("killed by timeout");
					if (task.killedForSize) textParts.push(`killed: log exceeded ${BG_MAX_LOG_BYTES >> 20}MB`);
					if (task.stoppedByUser) textParts.push("stopped via BashBgStop");
					if (task.done) {
						// 结果已被取走(消费): 未投递的完成通知不再补推(通知是状态投影, 见头注)。
						markConsumed(task, "BashBgStatus");
						// 完成态:游标语义无消费者(done 是终态,之后没有"再读增量"的调用方),
						// 一次同步读同时给出尾窗口与字节数;原先每次 poll 都先跑一遍被丢弃的 64KB
						// readRange 再单独 stat,双读纯浪费(日志可达数百 MB)。
						const { text, size } = readTailSync(task.outPath, STATUS_CHUNK_BYTES);
						const tail = text.trimEnd();
						textParts.push(tail ? `output (tail):\n${tail}` : "no output");
						textParts.push(`full log: ${task.outPath}`);
						details = { taskId: task.taskId, state: "done", bytes: size ?? 0 };
					} else {
						const { text, read, size } = await readRange(task.outPath, task.readOffset, STATUS_CHUNK_BYTES);
						task.readOffset += read;
						if (read === 0) {
							textParts.push(size === task.readOffset ? "no new output since your last check" : "no output yet");
						} else {
							textParts.push(`new output (${read}B):\n${text.trimEnd()}`);
							if (task.readOffset < size) {
								textParts.push(`(${size - task.readOffset}B more available — call again)`);
							}
						}
						details = { taskId: task.taskId, state: "running", bytes: size };
					}
				}
			}
			return { content: [{ type: "text", text: textParts.join("\n") }], details };
		},
	});

	// ---------- BashBgStop: 后台 shell 任务的急停(与 subagent 的 TaskStop 分开) ----------
	pi.registerTool({
		name: "BashBgStop",
		label: "Stop background shell task",
		description:
			"Stop a background shell task started with the Bash tool's run_in_background parameter (use TaskStop for background subagent tasks). Sends SIGKILL to the task's whole process group; the task's status becomes exit 137 and no completion notification is sent. Stopping an already-finished task does nothing and returns its exit code. Find task ids with BashBgStatus.",
		promptSnippet: "Stop a background shell task (Bash run_in_background)",
		parameters: Type.Object({
			task_id: Type.String({ description: "The task id from the Bash tool result or BashBgStatus." }),
		}),
		async execute(
			_toolCallId: string,
			params: { task_id: string },
		): Promise<{
			content: Array<{ type: "text"; text: string }>;
			details: { taskId: string; state: string; pgid?: number } | undefined;
			isError?: boolean;
		}> {
			const task = tasks.get(params.task_id);
			if (task === undefined) {
				return {
					content: [
						{
							type: "text" as const,
							text: `Unknown task_id: ${params.task_id}. Known tasks: ${[...tasks.keys()].join(", ") || "(none)"}`,
						},
					],
					details: undefined,
					isError: true,
				};
			}
			if (task.done !== undefined) {
				return {
					content: [
						{
							type: "text" as const,
							text: `Task ${task.taskId} has already finished (exit ${task.done.exitCode}); nothing to stop.`,
						},
					],
					details: { taskId: task.taskId, state: "done" },
				};
			}
			const pgid = taskPgid(task);
			if (pgid === undefined) {
				return {
					content: [
						{
							type: "text" as const,
							text: `Task ${task.taskId} is no longer watched (session shut down); its process was detached and cannot be stopped from this session.`,
						},
					],
					details: undefined,
					isError: true,
				};
			}
			// 先抑制通知再发信号: exit 可能在下一 tick 就 finalize 并走完成投递(与 TaskStop
			// 的 markTaskNotified 同序)。
			markConsumed(task, "BashBgStop");
			task.stoppedByUser = true;
			task.killedByUs = true;
			killProcessTree(pgid);
			logExtensionTelemetry(`${LOG_PREFIX} stop requested ${task.taskId} pgid=${pgid}`);
			return {
				content: [
					{
						type: "text" as const,
						text: `Stop signal sent to ${task.taskId} (process group ${pgid}). Its status will become exit 137; no completion notification will be sent. Use BashBgStatus(${task.taskId}) to confirm the terminal state.`,
					},
				],
				details: { taskId: task.taskId, state: "stopping", pgid },
			};
		},
	});

	// ---------- TUI 渲染: 通知折叠(bashBgDone / bashBgPendingNudge) ----------
	// 纯展示层(通知文本与投递机制不动, 见 notification-render.ts): collapsed 默认
	// done 每任务单行摘要、nudge 单行清单, expanded(ctrl+O)回退全文;老消息 details
	// 结构异常 → 渲染器返 undefined 回落默认紫色盒子。host 无该面(旧版本/单测假
	// pi)时跳过注册, 通知照常投递走默认渲染 —— 与 registerBgShellBridge 的守卫同款。
	if (typeof pi.registerMessageRenderer === "function") {
		pi.registerMessageRenderer("bashBgDone", (message, options, theme) =>
			renderBgShellNotification(message, options, theme),
		);
		pi.registerMessageRenderer("bashBgPendingNudge", (message, options, theme) =>
			renderBgShellNotification(message, options, theme),
		);
	} else {
		logExtensionTelemetry(`${LOG_PREFIX} message renderer registration skipped (host lacks the API)`);
	}

	// ---------- 事件 ----------
	pi.on("session_start", (event, ctx) => {
		ownSessionId = ctx.sessionManager.getSessionId();
		// 会话槽认领:同 bridge、本会话键 —— 匿名注册退居兜底层。
		pi.registerBgShellBridge(bgShellBridge, { sessionId: ownSessionId });
		// 本扩展实例与 registry 同生命周期; "new" 会话提示归零(nudge 计数随任务清)。reload/resume
		// 会重建扩展实例(registry 自清)。
		if (event.reason === "new") {
			// 陈旧日志回收先行:active 集合要在 tasks.clear() 前构成, 保护本实例仍在
			// watch 的(含 lingering)任务日志不被清扫;fire-and-forget, 自带 try/catch。
			void sweepStaleLogs();
			for (const task of tasks.values()) {
				clearTaskHandles(task);
				task.proc = undefined; // 取消 watch, 不杀进程
			}
			tasks.clear();
			nudgedTaskIds.clear();
			// 中断闸随新会话归零(不继承上一会话的 abort/error 判定)。
			lastSettleRunEndReason = undefined;
		}
	});

	// detach 语义: 只取消 watch(timeout 计时、exit watch、size 巡检), 进程照跑、日志照写。
	// 模型可能故意留活口(如起一个 dev server 供后续步骤访问)。
	pi.on("session_shutdown", () => {
		closed = true;
		for (const task of tasks.values()) {
			clearTaskHandles(task);
			task.proc = undefined;
		}
	});

	// ---------- 通知注入点(状态投影三处触发 + deliveredAt 闭环) ----------
	// A. busy 主路径: 每个 turn 边界查投影, steer 由 agent-loop 同轮 drain、下一模型调用前注入
	// (旧 followUp 只在 agent 停止边界 drain, 主会话连续 tool loop 期间不可达 —— 见头注)。
	// error/aborted 轮不投: dying run 无消费价值, 消息滞留队列跨 run。
	pi.on("turn_end", (e) => {
		const lastTurn = e.message as { stopReason?: string };
		if (lastTurn.stopReason === "error" || lastTurn.stopReason === "aborted") return;
		deliverNotifications({ deliverAs: "steer" });
	});

	// deliveredAt 闭环: 注入的通知 message_end(真正进入会话上下文)才置位;队列被 Esc 清掉/
	// 注入失败 → 走不到这里 → 下一个注入点自愈重投(不盲盖)。
	pi.on("message_end", (e) => {
		const message = e.message as {
			role?: string;
			customType?: string;
			details?: { tasks?: Array<{ taskId?: string }> };
		};
		if (message.role !== "custom" || message.customType !== NOTIFY_CUSTOM_TYPE) return;
		// details.tasks 是唯一副本;平行数组的恒等一旦漂移, 会"送而不标"(每个注入点重投)。
		for (const entry of message.details?.tasks ?? []) {
			const task = entry.taskId === undefined ? undefined : tasks.get(entry.taskId);
			if (task !== undefined && task.deliveredAt === undefined) task.deliveredAt = Date.now();
		}
	});

	// Read 通道: 模型 Read 终态日志 = 输出已看到 → 通知仍投递(exit code 只在这里), 但省略尾部。
	// 与内置 Read 同基准解析路径(live shell cwd + ~ 展开;同款), 否则 cd 后的
	// 相对路径/~/ 写法永远对不上;失败 Read(isError)一个字符都没看到, 不算;只认终态任务。
	pi.on("tool_result", (e, ctx) => {
		if (e.toolName !== "Read" || e.isError) return;
		// 只认看到了尾部的 Read:被行/字节上限截断, 或 limit 提前停时, 尾部没有进入上下文,
		// 通知必须照带尾摘要(Read 在 details 里报 truncation/moreLines, 见 core/tools/read.ts)。
		const readDetails = e.details as { truncation?: unknown; moreLines?: true } | undefined;
		if (readDetails?.truncation !== undefined || readDetails?.moreLines === true) return;
		const filePath = (e.input as { file_path?: string }).file_path;
		if (!filePath) return;
		const shellCwd = (ctx as ExtensionContext | undefined)?.shellCwd;
		// 与内置 Read 同基准解析(shared/read-probe.ts)。
		const resolved = resolveReadProbePath(filePath, shellCwd ?? process.cwd());
		for (const task of tasks.values()) {
			if (task.done !== undefined && resolve(task.outPath) === resolved) markOutputRead(task, "Read");
		}
	});

	// 收尾检查(print 单 prompt 下 agent 收尾即进程退出, 收割丢在这个缝上):
	// settled 且仍有 pending → 注入一条 followUp 强制一个额外 turn; 模型仍收尾(同一批已
	// nudge 过)则不再拦(零影响纪律), 只发 telemetry 供归因。per-taskSet 一次性防死循环。
	pi.on("agent_settled", (event, ctx) => {
		lastSettleRunEndReason = event.aborted ? "aborted" : lastAssistantStopReason(ctx);
		// C. run 边界死区补投: 任务在 run 末次 steering drain 之后、settled 之前完成时 turn_end
		// 不命中, 此处重查投影收口(形态与完成时刻同源, 见 deliverOnIdle)。
		deliverOnIdle();

		if (event.aborted) return;
		const pending = [...tasks.values()].filter((t) => !t.done && t.proc !== undefined);
		if (pending.length === 0) return;
		const fresh = pending.filter((t) => !nudgedTaskIds.has(t.taskId));
		if (fresh.length === 0) {
			const key = pending
				.map((t) => t.taskId)
				.sort()
				.join(",");
			if (key !== exitTelemetryKey) {
				exitTelemetryKey = key;
				logExtensionTelemetry(`${LOG_PREFIX} main agent exited with ${pending.length} pending tasks`);
			}
			return;
		}
		for (const task of fresh) nudgedTaskIds.add(task.taskId);
		const lines: string[] = [
			`${pending.length} background task(s) are still running:`,
			...pending.map((t) => `  ${t.taskId}  ${elapsedSec(t)}  $ ${commandHead(t.command)}`),
			"You will be notified when each completes. If you intend to leave them running (for example a server that must stay up), finishing now is fine — but if your task depends on their results, wait for the notification or check outputs with BashBgStatus before claiming completion.",
		];
		try {
			pi.sendMessage(
				{
					customType: NUDGE_CUSTOM_TYPE,
					content: [{ type: "text", text: lines.join("\n") }],
					display: true,
					details: { pending: pending.map((t) => t.taskId) },
				},
				// settled 时 agent idle; triggerTurn 起新 run(followUp 语义在 streaming 时才有差别)。
				{ triggerTurn: true },
			);
			logExtensionTelemetry(
				`${LOG_PREFIX} settle nudge pending=${pending.length} tasks=${pending.map((t) => t.taskId).join(",")}`,
			);
		} catch (err) {
			// 与 deliverNotifications 同因(teardown 后 assertActive throw), 拉不回就落档。
			logExtensionTelemetry(
				`${LOG_PREFIX} settle nudge dropped (session closed): ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	});

	logExtensionTelemetry(
		`${LOG_PREFIX} loaded (notifyBatchMaxChars=${NOTIFY_BATCH_MAX_CHARS} tailBytes=${NOTIFY_TAIL_BYTES} maxLogB=${BG_MAX_LOG_BYTES >> 20}MB limit=${BG_TASK_LIMIT})`,
	);
}
