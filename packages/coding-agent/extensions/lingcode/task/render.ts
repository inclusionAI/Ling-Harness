/**
 * task/render.ts — V2 task 插件 4 工具的 TUI 渲染（零噪音工具行）。
 *
 * 默认渲染是“粗体工具名 + 参数 JSON 整段 dump + 结果文本前 10 行预览”，噪音极大且
 * 任务清单无处可见。本文件把 4 个工具行压到单行 ~20 字符级；transcript 需要工具行
 * 存在，目标是紧凑而不是完全隐形。模型可见的 content[0].text 一律不动。
 *
 * 渐进展开：collapse 单行，expanded（ctrl+O）回退全文，信息量与默认渲染等价，
 * 只是不再把 JSON dump 当默认面目。
 */

import { Text } from "@earendil-works/pi-tui";
import type { TaskRecord, TaskStatus } from "./tasks-store.ts";

/** 最小主题结构（方法简写按双变匹配真实 theme，不引入 core 未导出的类型）。 */
interface ThemeLike {
	fg(color: string, text: string): string;
	bold(text: string): string;
}

/** 渲染入参（call 侧，schema Static 的结构子集）。 */
export interface TaskCreateArgs {
	subject: string;
	description: string;
	activeForm?: string;
	metadata?: Record<string, unknown>;
}

export interface TaskGetArgs {
	taskId: string;
}

export interface TaskUpdateArgs {
	taskId: string;
	status?: TaskStatus;
	subject?: string;
	description?: string;
	activeForm?: string;
	owner?: string;
	addBlocks?: string[];
	addBlockedBy?: string[];
	metadata?: Record<string, unknown>;
}

/** 4 个工具 execute 返 details 的宽松定形（jsonl 取证兼容，字段缺失即降级）。 */
export interface TaskToolDetails {
	taskId?: string;
	notFound?: boolean;
	error?: string;
	deleted?: boolean;
	noop?: boolean;
	status?: string;
	statusChange?: { from: string; to: string };
	updatedFields?: string[];
	empty?: boolean;
	task?: TaskRecord;
	tasks?: TaskRecord[];
}

/** 渲染入参（result 侧，AgentToolResult 的结构子集）。 */
export interface TaskToolResultRender {
	content: Array<{ type: string; text?: string }>;
	details?: TaskToolDetails;
	isError?: boolean;
}

/** 普通截断（主题无关，call 行 ~60 字符上限）。 */
function clip(text: string, n: number): string {
	return text.length > n ? `${text.slice(0, n)}…` : text;
}

/** 从详情或结果文本取首行（错误路径的兜底展示）。 */
function firstLine(result: TaskToolResultRender): string {
	const text = result.content.find((c) => c.type === "text")?.text ?? "";
	return text.split("\n")[0] ?? "";
}

// ── renderCall ─────────────────────────────────────────────────────────

/** TaskCreate → `☐ <subject>`（id 在 execute 前未知，仅示意 subject）。 */
export function renderTaskCreateCall(args: TaskCreateArgs, theme: ThemeLike): Text {
	return new Text(`${theme.fg("muted", "☐")} ${clip(args.subject, 60)}`, 0, 0);
}

/** TaskGet → `get #<taskId>`。 */
export function renderTaskGetCall(args: TaskGetArgs, theme: ThemeLike): Text {
	return new Text(`${theme.fg("muted", "get")} ${theme.fg("dim", `#${args.taskId}`)}`, 0, 0);
}

/** TaskUpdate → `#<taskId> → <status>`；无 status 时列变更字段。 */
export function renderTaskUpdateCall(args: TaskUpdateArgs, theme: ThemeLike): Text {
	const id = theme.fg("dim", `#${args.taskId}`);
	if (args.status !== undefined) {
		return new Text(`${id} ${theme.fg("muted", `→ ${args.status}`)}`, 0, 0);
	}
	const fields = [
		args.subject && "subject",
		args.description && "description",
		args.activeForm && "activeForm",
		args.owner && "owner",
		args.metadata && "metadata",
		args.addBlocks?.length && "blocks",
		args.addBlockedBy?.length && "blockedBy",
	].filter((f): f is string => Boolean(f));
	return new Text(`${id} ${theme.fg("muted", `update ${fields.join(",") || "(no-op)"}`)}`, 0, 0);
}

/** TaskList → `list`。 */
export function renderTaskListCall(theme: ThemeLike): Text {
	return new Text(theme.fg("muted", "list"), 0, 0);
}

// ── renderResult ───────────────────────────────────────────────────────

const success = (theme: ThemeLike, text: string): string => theme.fg("success", text);
const errorLine = (theme: ThemeLike, text: string): string => theme.fg("error", text);

/** TaskCreate 结果 → `✓ Task #<id> created`；展开回退全文。 */
export function renderTaskCreateResult(
	result: TaskToolResultRender,
	options: { expanded: boolean },
	theme: ThemeLike,
): Text {
	const details = result.details;
	if (result.isError || details?.error) {
		return new Text(errorLine(theme, firstLine(result)), 0, 0);
	}
	if (!options.expanded) {
		return new Text(`${success(theme, "✓")} Task ${theme.bold(`#${details?.taskId ?? "?"}`)} created`, 0, 0);
	}
	return new Text(expandAll(result, theme), 0, 0);
}

/** TaskGet 结果 → `✓ #<id> <status>: <subject>`；展开回退全文。 */
export function renderTaskGetResult(
	result: TaskToolResultRender,
	options: { expanded: boolean },
	theme: ThemeLike,
): Text {
	const details = result.details;
	if (result.isError || details?.notFound) {
		return new Text(errorLine(theme, `Task ${details?.taskId ? `#${details.taskId} ` : ""}not found`), 0, 0);
	}
	const task = details?.task;
	if (!options.expanded && task) {
		return new Text(
			`${success(theme, "✓")} ${theme.bold(`#${task.id}`)} ${theme.fg("dim", task.status)}: ${clip(task.subject, 60)}`,
			0,
			0,
		);
	}
	return new Text(expandAll(result, theme), 0, 0);
}

/**
 * TaskUpdate 结果 → `✓ Task #<id>: <from> → <to>` / `✓ Task #<id> deleted` /
 * `— Task #<id> already <status>` / `✓ Task #<id> updated: <fields>`。
 */
export function renderTaskUpdateResult(
	result: TaskToolResultRender,
	options: { expanded: boolean },
	theme: ThemeLike,
): Text {
	const details = result.details;
	if (result.isError || details?.error || details?.notFound) {
		return new Text(errorLine(theme, firstLine(result) || `Task ${details?.taskId ?? "?"} not found`), 0, 0);
	}
	const id = theme.bold(`#${details?.taskId ?? "?"}`);
	if (!options.expanded && details) {
		if (details.deleted) {
			return new Text(`${success(theme, "✓")} Task ${id} deleted`, 0, 0);
		}
		if (details.noop && details.status !== undefined) {
			return new Text(
				`${theme.fg("muted", "—")} Task ${id} already ${theme.fg("dim", details.status)} (no change)`,
				0,
				0,
			);
		}
		if (details.statusChange) {
			const { from, to } = details.statusChange;
			return new Text(
				`${success(theme, "✓")} Task ${id}: ${theme.fg("dim", from)} ${theme.fg("muted", "→")} ${theme.fg("accent", to)}`,
				0,
				0,
			);
		}
		if (details.updatedFields?.length) {
			return new Text(
				`${success(theme, "✓")} Task ${id} updated: ${theme.fg("dim", details.updatedFields.join(", "))}`,
				0,
				0,
			);
		}
	}
	return new Text(expandAll(result, theme), 0, 0);
}

/** TaskList 结果 → `✓ <n> tasks`；展开逐行 `#<id> [<status>] <subject>`。 */
export function renderTaskListResult(
	result: TaskToolResultRender,
	options: { expanded: boolean },
	theme: ThemeLike,
): Text {
	const details = result.details;
	const tasks = details?.tasks;
	if (result.isError || details?.error) {
		return new Text(errorLine(theme, firstLine(result)), 0, 0);
	}
	if (!options.expanded) {
		const n = tasks?.length ?? (details?.empty ? 0 : -1);
		if (n >= 0) {
			const label = n === 1 ? "task" : "tasks";
			const hint = n > 1 ? theme.fg("muted", " (ctrl+O to expand)") : "";
			return new Text(`${success(theme, "✓")} ${n} ${label}${hint}`, 0, 0);
		}
	}
	return new Text(expandAll(result, theme), 0, 0);
}

/** expanded 回退：结果文本按 toolOutput 色整段输出（与默认渲染等价）。 */
function expandAll(result: TaskToolResultRender, theme: ThemeLike): string {
	return theme.fg("toolOutput", result.content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n"));
}
