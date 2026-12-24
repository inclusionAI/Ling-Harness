/**
 * notification-render.ts — bg-shell 通知消息 TUI 渲染降噪。
 *
 * bashBgDone(每任务是「状态行 + 尾部摘要 + full log 指针」, 尾摘要单个任务
 * 最大 NOTIFY_TAIL_BYTES, 批量合并上限 16KB)与 bashBgPendingNudge(运行中
 * 清单 + 整段 guidance)落 CustomMessage 后默认走紫色盒子全文 dump, 单条
 * 通知轻松一二十行。本渲染器 collapsed(TUI 默认)把 done 折成每任务单行
 * 摘要、nudge 折成单行清单, 对齐 subagent/notification-render.ts 的任务通知
 * 口径;expanded(ctrl+O)回退全文。数据源是投递方写入的 message details
 * (渲染专用, 模型读的是 content 文本) —— 老消息/结构异常返 undefined, 交回
 * 默认渲染, 不是硬失败。模型可见的消息内容与投递机制不动, 纯展示层。
 */

import { formatSize } from "@earendil-works/pi-coding-agent";
import { type Component, Container, Text } from "@earendil-works/pi-tui";

/** 最小主题结构(方法简写按双变匹配真实 theme, 与 subagent 渲染器同款)。 */
interface ThemeLike {
	fg(color: string, text: string): string;
}

/** bashBgDone 的 message.details.tasks 单条目(deliverNotifications 写入)。 */
export interface BgDoneTaskDetail {
	taskId: string;
	/** 旧消息回放可能缺席(parse 的守卫只校验 taskId), 摘要按 "exit ?" 呈现。 */
	exitCode?: number | null;
	outPath?: string;
	elapsedMs?: number;
	timedOut?: boolean;
	/** 命令头(投递方 commandHead 产物, 尾截断过)。 */
	command?: string;
	/** 投递时刻的落盘字节数; 缺省时摘要省略体积段。 */
	logBytes?: number;
}

/** bashBgPendingNudge 的 details.pending 元素: 投递方发 string[];对象形态仅作回放兼容。 */
export type BgPendingRef = { taskId: string } | string;

/** 渲染入参(CustomMessage 的结构子集;content 允许是纯字符串)。 */
export interface BgNotificationMessageRender {
	customType?: string;
	content: string | Array<{ type: string; text?: string }>;
	/** 注册面是 MessageRenderer<unknown>, details 不带静态结构, 在 parse 内收窄。 */
	details?: unknown;
}

/** 毫秒 → `42s` / `2m` / `1.5h`(对齐 subagent 摘要行的时长阅读口径)。 */
export function summarizeElapsedMs(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
	const total = ms / 1000;
	if (total < 60) return `${Math.round(total)}s`;
	if (total < 3600) return `${Math.round(total / 60)}m`;
	const hours = total / 3600;
	if (hours >= 10) return `${Math.round(hours)}h`;
	// 整小时不带小数位: 1h 而不是 1.0h。
	const tenths = hours.toFixed(1);
	return `${tenths.endsWith(".0") ? tenths.slice(0, -2) : tenths}h`;
}

/** details.tasks 投影;结构缺席/无有效条目(老消息或异常 details)→ undefined 交回默认渲染。 */
export function parseBgDoneTasks(message: BgNotificationMessageRender): BgDoneTaskDetail[] | undefined {
	const tasks = (message.details as { tasks?: unknown } | undefined)?.tasks;
	if (!Array.isArray(tasks)) return undefined;
	const valid = tasks.filter((t): t is BgDoneTaskDetail => {
		const entry = t as { taskId?: unknown } | null | undefined;
		return typeof entry?.taskId === "string" && entry.taskId !== "";
	});
	return valid.length > 0 ? valid : undefined;
}

/** details.pending 投影(string 兼容旧形态);无效/缺席 → undefined。 */
export function parseBgPendingRefs(message: BgNotificationMessageRender): BgPendingRef[] | undefined {
	const pending = (message.details as { pending?: unknown } | undefined)?.pending;
	if (!Array.isArray(pending)) return undefined;
	const valid = pending.filter((p): p is BgPendingRef => {
		if (typeof p === "string") return true;
		return typeof p === "object" && p !== null && typeof (p as { taskId?: unknown }).taskId === "string";
	});
	return valid.length > 0 ? valid : undefined;
}

/**
 * 单任务摘要行:`✓ bg-xxxx · exit 0 · 2m · 2.4KB — $ npm run build`。
 * timedOut → ✗(warning)+ timeout;非零 exit → ✗(error);full log 路径等
 * 细节留在 expanded/默认渲染, 长路径不值得占折叠行宽度。
 */
export function bgDoneSummaryLine(task: BgDoneTaskDetail, theme: ThemeLike): string {
	const timedOut = task.timedOut === true;
	const exitCode = task.exitCode ?? null;
	const ok = !timedOut && exitCode === 0;
	const icon = ok ? theme.fg("success", "✓") : theme.fg(timedOut ? "warning" : "error", "✗");
	const segments: string[] = [];
	if (timedOut) {
		segments.push(theme.fg("warning", "timeout"));
	} else {
		segments.push(theme.fg("muted", `exit ${exitCode === null ? "?" : exitCode}`));
	}
	const duration = summarizeElapsedMs(task.elapsedMs);
	if (duration) segments.push(theme.fg("muted", duration));
	if (typeof task.logBytes === "number" && Number.isFinite(task.logBytes)) {
		segments.push(theme.fg("muted", formatSize(task.logBytes)));
	}
	let line = `${icon} ${task.taskId} · ${segments.join(" · ")}`;
	if (task.command) line += ` — ${theme.fg("muted", `$ ${task.command}`)}`;
	return line;
}

/** nudge 折叠行的 id 预览上限, 超出 `+K more`(细节看 expanded/默认渲染)。 */
const PENDING_ID_PREVIEW = 3;

/** nudge 单行清单:`… 2 background tasks still running: bg-a, bg-b (+1 more)`。 */
export function bgPendingSummaryLine(refs: BgPendingRef[], theme: ThemeLike): string {
	const ids = refs.map((ref) => (typeof ref === "string" ? ref : ref.taskId));
	const shown = ids.slice(0, PENDING_ID_PREVIEW).join(", ");
	const more = ids.length > PENDING_ID_PREVIEW ? ` (+${ids.length - PENDING_ID_PREVIEW} more)` : "";
	const noun = ids.length === 1 ? "background task still running" : "background tasks still running";
	return `${theme.fg("warning", "…")} ${theme.fg("muted", `${ids.length} ${noun}:`)} ${shown}${more}`;
}

/** 消息全文(expanded 回退;content 允许纯字符串)。 */
function messageText(message: BgNotificationMessageRender): string {
	if (typeof message.content === "string") return message.content;
	return message.content
		.filter((c) => c.type === "text")
		.map((c) => c.text ?? "")
		.join("\n");
}

/**
 * bg-shell 通知消息渲染器(bashBgDone 与 bashBgPendingNudge 共用一个入口,
 * 分发靠 message.customType):collapsed 按 details 出单行摘要(done 每任务
 * 一行, nudge 单行);expanded 回退全文;结构解析不出 → undefined(默认
 * 渲染接管)。
 */
export function renderBgShellNotification(
	message: BgNotificationMessageRender,
	options: { expanded: boolean },
	theme: ThemeLike,
): Component | undefined {
	if (options.expanded) {
		const text = messageText(message);
		return text ? new Text(theme.fg("toolOutput", text), 0, 0) : undefined;
	}
	let lines: string[] | undefined;
	if (message.customType === "bashBgDone") {
		const tasks = parseBgDoneTasks(message);
		if (tasks !== undefined) lines = tasks.map((task) => bgDoneSummaryLine(task, theme));
	} else if (message.customType === "bashBgPendingNudge") {
		const refs = parseBgPendingRefs(message);
		if (refs !== undefined) lines = [bgPendingSummaryLine(refs, theme)];
	}
	if (lines === undefined || lines.length === 0) return undefined;
	const container = new Container();
	for (const line of lines) container.addChild(new Text(line, 0, 0));
	return container;
}
