/**
 * notification-render.ts — taskNotification 消息渲染降噪。
 *
 * 批量合并投递的 CustomMessage 每个 text part 是一条完整
 * <task-notification> XML 块;默认 CustomMessage 渲染把整段文本
 * 原样 dump(紫色盒子 + 全文)。本渲染器把每个 part 折叠成单行摘要
 * `✓/✗ <task-id> · <agent> · <done|failed|killed> <duration> — <result 摘要~80 字>`,
 * 连续后台完成通知折叠为逐行摘要;expanded(ctrl+O)回退全文。
 * 模型可见的消息内容(XML 面)与通知投递机制不动,纯展示层。
 */

import { type Component, Container, Text } from "@earendil-works/pi-tui";

/** 最小主题结构(方法简写按双变匹配真实 theme,不引入 core 未导出的类型)。 */
interface ThemeLike {
	fg(color: string, text: string): string;
}

/** 渲染入参(CustomMessage 的结构子集;content 允许是纯字符串)。 */
export interface TaskNotificationMessageRender {
	customType?: string;
	content: string | Array<{ type: string; text?: string }>;
}

/** 单个 <task-notification> part 的解析投影。 */
export interface TaskNotificationPart {
	taskId: string;
	status: string;
	agent: string;
	description: string;
	durationSeconds: number;
	hasOutputFile: boolean;
	result: string;
}

/** 字段抽取:<name>value</name>(value 可跨行,惰性匹配)。 */
function field(text: string, name: string): string {
	const match = text.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
	return match ? match[1]!.trim() : "";
}

/** 解析一个 text part;非 task-notification 结构返回 undefined。 */
export function parseTaskNotificationPart(text: string): TaskNotificationPart | undefined {
	if (!text.includes("<task-notification>")) return undefined;
	const taskId = field(text, "task_id");
	if (!taskId) return undefined;
	return {
		taskId,
		status: field(text, "status"),
		agent: field(text, "agent"),
		description: field(text, "description"),
		durationSeconds: Number.parseFloat(field(text, "duration_seconds")) || 0,
		hasOutputFile: field(text, "output_file").length > 0,
		result: field(text, "result"),
	};
}

/** collapsed 汇总文案的 result 摘要:压成单行并截到 ~80 字符。 */
export function summarizeResult(result: string, cap = 80): string {
	const oneLine = result.replace(/\s+/g, " ").trim();
	return oneLine.length > cap ? `${oneLine.slice(0, cap)}…` : oneLine;
}

/** `done 2m` 式时长(completed → done;其余原样)。 */
function statusWithDuration(part: TaskNotificationPart): string {
	const label = part.status === "completed" ? "done" : part.status;
	const total = Math.round(part.durationSeconds);
	const duration = total < 60 ? `${total}s` : `${Math.round(total / 60)}m`;
	return `${label} ${duration}`;
}

/**
 * 单行摘要:`<icon> <task-id> · <agent> · <status> <duration> — <result 摘要>`。
 * completed → success ✓;failed → error ✗;killed → warning ✗(黄)。
 */
export function taskNotificationSummaryLine(part: TaskNotificationPart, theme: ThemeLike): string {
	const icon =
		part.status === "completed"
			? theme.fg("success", "✓")
			: part.status === "failed"
				? theme.fg("error", "✗")
				: theme.fg("warning", "✗");
	const agent = theme.fg("accent", part.agent || "subagent");
	const status = theme.fg("muted", statusWithDuration(part));
	const summary = summarizeResult(part.result);
	return `${icon} ${part.taskId} · ${agent} · ${status} — ${summary}`;
}

/**
 * taskNotification 消息渲染器(registerMessageRenderer 回调形态):
 * collapse 每个 part 一行摘要;expanded 回退全文;解析不出任何 part
 * 时返 undefined(交回默认渲染)。
 */
export function renderTaskNotificationMessage(
	message: TaskNotificationMessageRender,
	options: { expanded: boolean },
	theme: ThemeLike,
): Component | undefined {
	// content 允许是纯字符串(CustomMessage 的 string 形态):按单 part 处理。
	const textParts =
		typeof message.content === "string"
			? [{ text: message.content }]
			: message.content.filter((c) => c.type === "text");
	const parts = textParts
		.map((c) => parseTaskNotificationPart(c.text ?? ""))
		.filter((p): p is TaskNotificationPart => p !== undefined);
	if (parts.length === 0) return undefined;
	if (!options.expanded) {
		const container = new Container();
		for (const part of parts) {
			container.addChild(new Text(taskNotificationSummaryLine(part, theme), 0, 0));
		}
		return container;
	}
	const text =
		typeof message.content === "string"
			? message.content
			: message.content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");
	return new Text(theme.fg("toolOutput", text), 0, 0);
}
