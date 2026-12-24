/**
 * task/panel.ts — 任务面板 widget。
 *
 * 任务的常规可见形态不是聚合计数——
 * - spinner 行 = 当前 in_progress 的 `activeForm…` + dim 的 `Next: <pending subject>`
 *   (由 setWorkingMessage 联动承担,此处不重复);
 * - ctrl+t 展开的列表 = 逐行 `✔/◼/◻ + subject`,粗体 in_progress、
 *   删除线+dim completed、阻塞 dim;排序 = 30s 内完成项置顶闪现(completedAt 为
 *   纯内存计时,replay 不设)→ in_progress → 未阻塞 pending →
 *   被阻塞 pending → 旧完成;行数随终端行数自适应(≤10 行终端只显聚合尾,
 *   否则 3~5 行),越界尾部 dim 聚合 `… +N in progress, N pending, N completed`;
 * - standalone 视图(展开常开语义:建/改任务自动展开并保持)带头部
 *   `N tasks (N done, [N in progress, ] N open)`
 *   (粗体数字、标签 dim、0 时 in progress 段消失)。
 *
 * lingcode 通道映射:aboveEditor widget 渲染 头部 + 行级列表 为唯一形态
 *(默认展开);收起 = index 侧直接卸下 widget(完全隐藏),组件
 *  内无折叠分支。图标:✔(success)/ ◼(accent)/ ◻(默认)。
 */

import { type Component, Container, sliceByColumn, Text, visibleWidth } from "@earendil-works/pi-tui";
import type { TaskRecord } from "./tasks-store.ts";

/** widget key。 */
export const TASK_PANEL_WIDGET_KEY = "lingcode-tasks";

/** 完成项置顶闪现时长(ms)。 */
export const COMPLETED_FLASH_MS = 30_000;

/** subject 截断的最小可读下限(窄终端时压线截断)。 */
const SUBJECT_MIN_WIDTH = 15;

/**
 * subject 截断: 行内容预算不足时收在 `…` 上。
 *
 * 用 pi-tui 的 sliceByColumn(列单位 + grapheme cluster 整簇取舍):
 * 手写的码点循环会把 ZWJ/肤色序列切成两半(留孤立 joiner), 且每码点
 * 全量重测前缀可见宽是 O(k²)(每个新前缀串还会灌进共享 widthCache,
 * 驱逐聊天渲染的缓存项)。
 *
 * 不用 truncateToWidth 的理由: 其截断结果内嵌 \x1b[0m reset
 * (utils.ts finalizeTruncatedResult), 会打断外层删除线/置灰样式;
 * sliceByColumn 只取列, 不注入 SGR。strict=true 让边界上的宽字符
 * 整簇舍弃而非溢出。
 *
 * store 已做 \n → 空格归一(见 tasks-store), 这里只处理超长; 早退
 * guard 必须留 —— 否则短 subject 会凭空多一个 "…", 恰好等于预算的
 * 会丢最后一列。
 */
function truncateSubject(subject: string, maxWidth: number): string {
	if (visibleWidth(subject) <= maxWidth) return subject;
	return `${sliceByColumn(subject, 0, maxWidth - 1, true)}…`;
}

/** 最小主题结构（方法简写按双变匹配真实 theme，不引入 core 未导出的类型）。 */
interface ThemeLike {
	fg(color: string, text: string): string;
	bold(text: string): string;
	strikethrough(text: string): string;
}

/** 面板头部行:`N tasks (N done, [N in progress, ] N open)`。
 *  in progress 段条件出现(0 时整段消失);标签 dim、
 *  数字粗体——分段包 dim,避免 dim 与 bold 闭合码(SGR 22)互相截断。 */
export function taskPanelHeaderLine(tasks: readonly TaskRecord[], theme: ThemeLike): string | undefined {
	const visible = tasks.filter((t) => t.status !== "deleted");
	if (visible.length === 0) return undefined;
	const done = visible.filter((t) => t.status === "completed").length;
	const inProgress = visible.filter((t) => t.status === "in_progress").length;
	const open = visible.length - done - inProgress;
	const label = (text: string) => theme.fg("dim", text);
	return (
		`${label(`${theme.bold(String(visible.length))} tasks (`)}` +
		`${label(`${theme.bold(String(done))} done, `)}` +
		(inProgress > 0 ? `${label(`${theme.bold(String(inProgress))} in progress, `)}` : "") +
		`${label(`${theme.bold(String(open))} open)`)}`
	);
}

/** 单行任务(展开列表用;样式语义:粗体 in_progress、删除线+dim
 *  completed、阻塞 dim)。`maxWidth` 为整行可见宽度上限(subject
 *  预算 = maxWidth - 2, 图标+空格在外 —— store 已归一 \n, 超长
 *  截断, 见 truncateSubject)。返回带 ANSI 的行文本。 */
export function taskPanelRow(task: TaskRecord, blocked: boolean, theme: ThemeLike, maxWidth?: number): string {
	const completed = task.status === "completed";
	const inProgress = task.status === "in_progress";
	const dim = completed || blocked;
	const iconColor = completed ? "success" : inProgress ? "accent" : "toolOutput";
	const icon = completed ? "✔" : inProgress ? "◼" : "◻";
	// 截断在样式之前(裸文本截断, 保证可见宽度可控且不破坏 SGR 对)
	const raw =
		maxWidth !== undefined ? truncateSubject(task.subject, Math.max(SUBJECT_MIN_WIDTH, maxWidth - 2)) : task.subject;
	let subject = raw;
	if (completed) subject = theme.strikethrough(subject);
	if (inProgress) subject = theme.bold(subject);
	if (dim) subject = theme.fg("dim", subject);
	return `${theme.fg(iconColor, icon)} ${subject}`;
}

/** 行数自适应:终端 ≤10 行 → 0(仅聚合尾);否则 clamp(3, rows-14, 5)。 */
export function taskPanelRowLimit(terminalRows: number): number {
	if (terminalRows <= 10) return 0;
	return Math.min(5, Math.max(3, terminalRows - 14));
}

interface PanelRowProjection {
	rows: string[];
	tail?: string;
}

/**
 * 展开列表投影(排序/截断/聚合尾):
 * 30s 完成闪现(completedAt 倒序)→ in_progress(id 升序)→ 未阻塞 pending →
 * 被阻塞 pending → 旧完成(id 升序);超过 limit 截断,
 * 尾部 `… +N in progress, N pending, N completed`(仅非零段,dim)。
 */
export function taskPanelRowProjection(
	tasks: readonly TaskRecord[],
	theme: ThemeLike,
	opts: { now?: number; terminalRows?: number; terminalColumns?: number } = {},
): PanelRowProjection {
	const now = opts.now ?? Date.now();
	const visible = tasks.filter((t) => t.status !== "deleted");
	const openIds = new Set(visible.filter((t) => t.status !== "completed").map((t) => t.id));
	const byId = (a: TaskRecord, b: TaskRecord) => Number.parseInt(a.id, 10) - Number.parseInt(b.id, 10);

	const flash = visible
		.filter(
			(t) => t.status === "completed" && t.completedAt !== undefined && now - t.completedAt < COMPLETED_FLASH_MS,
		)
		.sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0));
	const inProgress = visible.filter((t) => t.status === "in_progress").sort(byId);
	const pending = visible
		.filter((t) => t.status === "pending")
		.sort((a, b) => {
			const aBlocked = a.blockedBy.some((id) => openIds.has(id));
			const bBlocked = b.blockedBy.some((id) => openIds.has(id));
			if (aBlocked !== bBlocked) return aBlocked ? 1 : -1;
			return byId(a, b);
		});
	const oldCompleted = visible.filter((t) => t.status === "completed" && !flash.includes(t)).sort(byId);

	const ordered = [...flash, ...inProgress, ...pending, ...oldCompleted];
	const limit = taskPanelRowLimit(opts.terminalRows ?? 80);
	const shown = limit > 0 ? ordered.slice(0, limit) : [];
	const hidden = ordered.slice(shown.length);

	// 行宽预算: 终端列宽(未指定退 TUI 同款 stdout/COLUMNS/80)减 2 边距,
	// subject 预算再行内扣。组件路径在 render(width) 时刻传入真实视口宽。
	const rowWidth = (opts.terminalColumns ?? (process.stdout.columns || Number(process.env.COLUMNS) || 80)) - 2;
	const rows = shown.map((t) =>
		taskPanelRow(t, t.status !== "completed" && t.blockedBy.some((id) => openIds.has(id)), theme, rowWidth),
	);

	let tail: string | undefined;
	if (hidden.length > 0) {
		const parts: string[] = [];
		const hiddenInProgress = hidden.filter((t) => t.status === "in_progress").length;
		const hiddenPending = hidden.filter((t) => t.status === "pending").length;
		const hiddenCompleted = hidden.filter((t) => t.status === "completed").length;
		if (hiddenInProgress > 0) parts.push(`${hiddenInProgress} in progress`);
		if (hiddenPending > 0) parts.push(`${hiddenPending} pending`);
		if (hiddenCompleted > 0) parts.push(`${hiddenCompleted} completed`);
		tail = theme.fg("dim", `… +${parts.join(", ")}`);
	}
	return { rows, tail };
}

/** 头部 + 行级列表的容器(行宽 = 传入的视口宽)。 */
function buildTaskPanel(
	tasks: readonly TaskRecord[],
	theme: ThemeLike,
	opts: TaskPanelBuildOptions,
	width: number,
): Container {
	const container = new Container();
	const header = taskPanelHeaderLine(tasks, theme);
	if (header !== undefined) {
		// 不叠 dim 外层:theme.bold 的闭合码(SGR 22)会连带关掉 dim,产生半_dim 斑驳。
		container.addChild(new Text(header, 1, 0));
	}
	const { rows, tail } = taskPanelRowProjection(tasks, theme, { ...opts, terminalColumns: width });
	for (const row of rows) {
		container.addChild(new Text(row, 1, 0));
	}
	if (tail) {
		container.addChild(new Text(tail, 1, 0));
	}
	return container;
}

interface TaskPanelBuildOptions {
	now?: number;
	terminalRows?: number;
}

/**
 * 面板组件:头部 + 行级列表(自适应 limit 行 + 聚合尾)—— 唯一渲染形态
 * (展开/隐藏由 index 的 widget 挂/卸控制)。主题色与终端行数在 factory
 * 每次 setWidget 时刻取值。
 *
 * widget factory 只在 setWidget 时跑一次, resize 只触发重渲染: 行宽若在
 * 构造时定死, 200→90 缩窗后按旧宽截断的行会被 Text 词换行成多行(直到下一
 * 个任务事件)。故按 render(width) 传入的当前视口宽投影, 并按宽缓存。
 */
class TaskPanel implements Component {
	private readonly tasks: readonly TaskRecord[];
	private readonly theme: ThemeLike;
	private readonly opts: TaskPanelBuildOptions;
	private cachedWidth: number | undefined;
	private cachedLines: string[] | undefined;

	constructor(tasks: readonly TaskRecord[], theme: ThemeLike, opts: TaskPanelBuildOptions) {
		this.tasks = tasks;
		this.theme = theme;
		this.opts = opts;
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
		const lines = buildTaskPanel(this.tasks, this.theme, this.opts, width).render(width);
		this.cachedLines = lines;
		this.cachedWidth = width;
		return lines;
	}

	invalidate(): void {
		this.cachedLines = undefined;
		this.cachedWidth = undefined;
	}
}

export function taskPanelComponent(
	tasks: readonly TaskRecord[],
	theme: ThemeLike,
	opts: TaskPanelBuildOptions = {},
): Component {
	return new TaskPanel(tasks, theme, opts);
}
