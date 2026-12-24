/**
 * background-panel.ts — 后台任务面板。
 *
 * 面板为分组列表,键位取最小可用子集(选择/停止/查看/关闭),经组件级
 * handleInput 解析：/agents 命令 + alt+a 快捷键打开 overlay（ctx.ui.custom, overlay:true），
 * 行渲染 `agent名 · description 截断(~60) · 状态/时长`（running 42s /
 * done 2m / failed 红 / killed 黄）+ 终态未读标 unread + 未终止附
 * turns N/上限（替代子代理 todo 进度 n/m —— lingcode 子会话是
 * noExtensions,子代理没有 task 工具,无数据源）。
 *
 * 键位：↑/↓ 选择、x = TaskStop（复用注册表 terminate 语义,通知投影照旧
 * 推送）、k = 提示 MessageAgent 指令、enter = 展示 output_file 路径
 * （lingcode 无子会话下钻视图,降级为路径展示）、esc = close。
 * 打开时读注册表快照渲染（≤ MAX_REGISTRY_ENTRIES,重开即刷新,不做活 tick）。
 *
 * 键位解析走 pi-tui 的 parseKey（与 keybindings manager 同源）,不硬编码
 * 原始 escape 序列；本面板的键是组件级 handleInput,不进全局键位表。
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Component, parseKey, Text } from "@earendil-works/pi-tui";
import type { SubTask } from "./tasks.ts";

/** 面板行（打开时刻的注册表快照；id 即 TaskStop/MessageAgent 的 task_id）。 */
export interface BackgroundPanelRow {
	id: string;
	agentName: string;
	description: string;
	kind: "running" | "completed" | "failed" | "killed";
	/** running: 快照时刻已运行秒数。 */
	runningSeconds?: number;
	/** 终态: 耗时秒数。 */
	durationSeconds?: number;
	/** 终态且未投未消费（对应 footer 的 unread 计数）。 */
	unread: boolean;
	/** running: 子会话实时轮数（快照值,不做活 tick）。 */
	turns?: number;
	turnLimit: number;
	/** failed 的错误文案。 */
	errorMessage?: string;
	outputPath?: string;
}

/** 注册表 SubTask → 面板行（newest first）。now 注入便于单测。 */
export function buildBackgroundPanelRows(tasks: Iterable<SubTask>, now: number = Date.now()): BackgroundPanelRow[] {
	return Array.from(tasks)
		.sort((a, b) => b.startedAt - a.startedAt)
		.map((task) => {
			const running = task.status === "running";
			return {
				id: task.id,
				agentName: task.agentName,
				description: task.description,
				kind: task.status,
				runningSeconds: running ? Math.max(0, Math.floor((now - task.startedAt) / 1000)) : undefined,
				durationSeconds: running ? undefined : Math.max(0, (task.durationMs ?? 0) / 1000),
				unread: !running && task.deliveredAt === undefined && task.consumedAt === undefined,
				turns: running ? (task.session ? task.session.getSessionStats().assistantMessages : undefined) : undefined,
				turnLimit: task.turnLimit,
				errorMessage: task.errorMessage,
				outputPath: task.outputPath,
			};
		});
}

/** 面板动作注入点（index.ts 闭包提供注册表与终止语义）。 */
export interface BackgroundPanelHandlers {
	/** 打开时刻的行快照。 */
	snapshot(): BackgroundPanelRow[];
	/** 停止一个运行中任务（复用 TaskStop 的 terminate 语义）。 */
	/** 返回 false = 注册表侧已终态/快照漂移,未执行停止。 */
	stopTask(taskId: string): boolean;
}

/** 最小主题结构（方法简写按双变匹配真实 theme,不引入 core 未导出的类型）。 */
interface ThemeLike {
	fg(color: string, text: string): string;
	bold(text: string): string;
}

/** description 截断上限（对齐 SubagentList 的 60 字符预览口径）。 */
const DESCRIPTION_CAP = 60;

/** 面板显示行数上限（对齐 SubagentList 的 50 条清单口径；超出附 “+N more” 行）。 */
export const BACKGROUND_PANEL_MAX_ROWS = 50;

/** 秒 → `42s` / `2m`（面板行内时长口径）。 */
function formatSeconds(total: number): string {
	const s = Math.round(total);
	return s < 60 ? `${s}s` : `${Math.round(s / 60)}m`;
}

/** 行尾状态段:running/时长/turns/unread/error 按 kind 组装。 */
function rowStatusSegment(row: BackgroundPanelRow, theme: ThemeLike): string {
	switch (row.kind) {
		case "running":
			return `${theme.fg("warning", `running ${formatSeconds(row.runningSeconds ?? 0)}`)}${
				row.turns !== undefined ? theme.fg("dim", ` · turns ${row.turns}/${row.turnLimit}`) : ""
			}`;
		case "completed":
			return `${theme.fg("success", `✓ done ${formatSeconds(row.durationSeconds ?? 0)}`)}${
				row.unread ? ` ${theme.fg("warning", "unread")}` : ""
			}`;
		case "failed":
			return `${theme.fg("error", `✗ failed ${formatSeconds(row.durationSeconds ?? 0)}`)}${
				row.errorMessage ? ` — ${theme.fg("error", row.errorMessage)}` : ""
			}`;
		case "killed":
			return `${theme.fg("warning", `✗ killed ${formatSeconds(row.durationSeconds ?? 0)}`)}${
				row.unread ? ` ${theme.fg("warning", "unread")}` : ""
			}`;
	}
}

/**
 * 后台任务面板组件（overlay）。handleInput 自持键位（↑/↓/x/k/enter/esc）,
 * TUI 在 handleInput 后自动 requestImmediateRender,本组件每次 render 现建
 * 文本,无缓存失效问题。
 */
export class BackgroundPanelComponent implements Component {
	private rows: BackgroundPanelRow[];
	private hiddenCount: number;
	private theme: ThemeLike;
	private onStop: (taskId: string) => boolean;
	private onClose: () => void;
	private selected = 0;
	private hint: string | undefined;

	constructor(opts: {
		rows: BackgroundPanelRow[];
		theme: ThemeLike;
		onStop: (taskId: string) => boolean;
		onClose: () => void;
	}) {
		// 行数截断:注册表可达 MAX_REGISTRY_ENTRIES=200 且允许暂态超限,无 cap 的
		// overlay 行列会高过屏幕遮住键位提示,游标也无法触达屏外行。只影响渲染
		// 与键位游步,快照本身与重开刷新语义不变。
		this.rows =
			opts.rows.length > BACKGROUND_PANEL_MAX_ROWS ? opts.rows.slice(0, BACKGROUND_PANEL_MAX_ROWS) : opts.rows;
		this.hiddenCount = Math.max(0, opts.rows.length - BACKGROUND_PANEL_MAX_ROWS);
		this.theme = opts.theme;
		this.onStop = opts.onStop;
		this.onClose = opts.onClose;
	}

	handleInput(data: string): void {
		switch (parseKey(data)) {
			case "up":
				if (this.selected > 0) this.selected--;
				return;
			case "down":
				if (this.selected < this.rows.length - 1) this.selected++;
				return;
			case "x":
				this.stopSelected();
				return;
			case "k":
				this.showMessageHint();
				return;
			case "enter":
				this.showOutputHint();
				return;
			case "escape":
				this.onClose();
				return;
			default:
				return;
		}
	}

	invalidate(): void {
		// render 现建文本,无缓存。
	}

	render(width: number): string[] {
		const lines: string[] = [this.theme.bold("Background subagent tasks")];
		if (this.rows.length === 0) {
			lines.push(this.theme.fg("muted", "(no subagent tasks in this session)"));
		} else {
			this.rows.forEach((row, i) => {
				lines.push(this.renderRow(row, i === this.selected));
			});
		}
		if (this.hiddenCount > 0) {
			lines.push(
				this.theme.fg("muted", `… +${this.hiddenCount} older task(s) not shown (reopen /agents to refresh)`),
			);
		}
		lines.push(this.theme.fg("muted", "↑/↓ select · x stop · k message · enter output · esc close"));
		if (this.hint) lines.push(this.theme.fg("accent", this.hint));
		return new Text(lines.join("\n"), 1, 0).render(width);
	}

	private renderRow(row: BackgroundPanelRow, selected: boolean): string {
		const selector = selected ? this.theme.fg("accent", "▶") : " ";
		const agent = this.theme.fg("accent", row.agentName);
		const description =
			row.description.length > DESCRIPTION_CAP ? `${row.description.slice(0, DESCRIPTION_CAP)}…` : row.description;
		return `${selector} ${agent} · ${description} · ${rowStatusSegment(row, this.theme)}`;
	}

	private stopSelected(): void {
		const row = this.rows[this.selected];
		if (!row) return;
		if (row.kind !== "running") {
			this.hint = `Task ${row.id} has already finished (${row.kind}); nothing to stop.`;
			return;
		}
		const stopped = this.onStop(row.id);
		if (!stopped) {
			// 快照漂移:注册表侧已先行终态(面板打开期间后台收尾/外部 TaskStop)。
			this.hint = `Task ${row.id} has already finished in the registry (panel snapshot stale); reopen /agents to refresh.`;
			return;
		}
		// 本地立即翻成 killed(注册表权威状态以 terminate 为准;重开面板即刷新)。
		row.kind = "killed";
		row.durationSeconds = row.runningSeconds;
		row.runningSeconds = undefined;
		row.turns = undefined;
		// killed 的通知此刻欠投(注册表 !deliveredAt)——与 footer 的 unread 口径对齐。
		row.unread = true;
		this.hint = `Task ${row.id} stopped; its <task-notification> will report status "killed".`;
	}

	private showMessageHint(): void {
		const row = this.rows[this.selected];
		if (!row) return;
		this.hint =
			row.kind === "running"
				? `Message this task: MessageAgent{task_id: "${row.id}", message: "<instruction>"} — takes effect before its next model call`
				: `Task ${row.id} has finished; call MessageAgent{task_id: "${row.id}"} to read back its final result`;
	}

	private showOutputHint(): void {
		const row = this.rows[this.selected];
		if (!row) return;
		this.hint =
			row.kind === "running"
				? `Task ${row.id} is still running; full output will be written to ${
						row.outputPath ?? "(no output file — call MessageAgent for the result)"
					} when it finishes`
				: row.outputPath
					? `Output file: ${row.outputPath}`
					: `No output file for ${row.id}; call MessageAgent{task_id: "${row.id}"} for the full result`;
	}
}

/**
 * 打开后台任务面板（overlay）。print/json/rpc 模式下 ctx.ui.custom 是
 * no-op(resolves undefined),无需 mode 守卫。
 */
export function openBackgroundPanel(ctx: ExtensionContext, handlers: BackgroundPanelHandlers): Promise<void> {
	return ctx.ui.custom<void>(
		(_tui, theme, _keybindings, done) =>
			new BackgroundPanelComponent({
				rows: handlers.snapshot(),
				theme,
				onStop: handlers.stopTask,
				onClose: () => done(undefined),
			}),
		{ overlay: true },
	);
}
