/** TUI 展示辅助(沿用 examples/extensions/subagent 的展示结构): details 结构、usage/toolCall 格式化、渲染实现。
 *
 * details 的 verdict/blockers/claims/coverage/audit/
 * interpretationRisks/verdictNote 字段已删 —— 它们只由旧验证管线产出;
 * 通用委派任务不产生验证信号。 */

import * as os from "node:os";
import { Container, Spacer, Text } from "@earendil-works/pi-tui";
import { COLLAPSED_ITEM_COUNT } from "./constants.ts";

export type DisplayItem =
	| { type: "text"; text: string }
	| { type: "toolCall"; name: string; args: Record<string, any> };

export interface SubagentDetails {
	taskId: string;
	agent: string;
	agentSource: string;
	task: string;
	model?: string;
	status: "running" | "completed" | "error" | "aborted";
	stopReason?: string;
	errorMessage?: string;
	/** 子会话停在轮数上限上(报告可能半截),用 assistantMessages >= turnLimit 反推。 */
	hitTurnLimit?: boolean;
	items: DisplayItem[];
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		turns: number;
	};
	durationMs: number;
}

/** 早期错误返回用的空 details(保持 toolResult.details 结构完整,便于从 jsonl 取证)。 */
export function emptyDetails(overrides: Partial<SubagentDetails> = {}): SubagentDetails {
	return {
		taskId: "",
		agent: "",
		agentSource: "",
		task: "",
		status: "error",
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
		...overrides,
	};
}

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

function formatUsageStats(
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		turns?: number;
	},
	model?: string,
): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (model) parts.push(model);
	return parts.join(" ");
}

function formatToolCall(
	toolName: string,
	args: Record<string, unknown>,
	themeFg: (color: any, text: string) => string,
): string {
	const shortenPath = (p: string) => {
		const home = os.homedir();
		return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
	};
	switch (toolName) {
		case "Bash": {
			const command = (args.command as string) || "...";
			const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "Read": {
			const rawPath = (args.file_path || args.path || "...") as string;
			let text = themeFg("accent", shortenPath(rawPath));
			const offset = args.offset as number | undefined;
			const limit = args.limit as number | undefined;
			if (offset !== undefined || limit !== undefined) {
				const startLine = offset ?? 1;
				const endLine = limit !== undefined ? startLine + limit - 1 : "";
				text += themeFg("warning", `:${startLine}${endLine ? `-${endLine}` : ""}`);
			}
			return themeFg("muted", "read ") + text;
		}
		case "Write": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const lines = ((args.content || "") as string).split("\n").length;
			let text = themeFg("muted", "write ") + themeFg("accent", shortenPath(rawPath));
			if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
			return text;
		}
		case "Edit": {
			const rawPath = (args.file_path || args.path || "...") as string;
			return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
		}
		default: {
			const argsStr = JSON.stringify(args);
			const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
			return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
		}
	}
}

/** 最小主题结构(方法简写按双变匹配真实 theme, 不引入 core 未导出的类型)。 */
interface ThemeLike {
	fg(color: any, text: string): string;
	bold(text: string): string;
}

/** Agent 工具 renderCall 实现(index.ts 内联转发,保持 registerTool 的类型推断)。 */
export function renderTaskCall(
	args: {
		subagent_type?: string;
		description?: string;
		prompt?: string;
		model?: string;
	},
	theme: ThemeLike,
): Text {
	const agentName = args.subagent_type || "general-purpose";
	const preview = args.description || (args.prompt ? args.prompt.slice(0, 60) : "...");
	let text = theme.fg("toolTitle", theme.bold("Agent ")) + theme.fg("accent", agentName);
	if (args.model) text += theme.fg("dim", ` [${args.model}]`);
	text += `\n  ${theme.fg("dim", preview)}`;
	return new Text(text, 0, 0);
}

/** Agent 工具 renderResult 实现。 */
export function renderTaskResult(
	result: {
		content: Array<{ type: string; text?: string }>;
		details?: unknown;
	},
	expanded: boolean,
	theme: ThemeLike,
): Text | Container {
	const details = result.details as SubagentDetails | undefined;
	if (!details || details.items.length === 0) {
		const text = result.content[0];
		return new Text(text?.type === "text" ? (text.text ?? "(no output)") : "(no output)", 0, 0);
	}

	const icon =
		details.status === "completed"
			? theme.fg("success", "✓")
			: details.status === "running"
				? theme.fg("warning", "…")
				: theme.fg("error", "✗");
	const usageStr = formatUsageStats(details.usage, details.model);

	const renderItems = (items: DisplayItem[], limit?: number) => {
		const toShow = limit ? items.slice(-limit) : items;
		const skipped = limit && items.length > limit ? items.length - limit : 0;
		let text = "";
		if (skipped > 0) text += theme.fg("muted", `... ${skipped} earlier items\n`);
		for (const item of toShow) {
			if (item.type === "text") {
				const preview = expanded ? item.text : item.text.split("\n").slice(0, 3).join("\n");
				text += `${theme.fg("toolOutput", preview)}\n`;
			} else {
				text += `${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}\n`;
			}
		}
		return text.trimEnd();
	};

	if (expanded) {
		const container = new Container();
		let header = `${icon} ${theme.fg("toolTitle", theme.bold(details.agent))}${theme.fg("muted", ` (${details.agentSource})`)}`;
		if (details.status === "error" && details.errorMessage) {
			header += ` ${theme.fg("error", `[${details.errorMessage}]`)}`;
		}
		container.addChild(new Text(header, 0, 0));
		container.addChild(new Spacer(1));
		container.addChild(new Text(theme.fg("muted", "─── Trace ───"), 0, 0));
		container.addChild(new Text(renderItems(details.items), 0, 0));
		if (usageStr) {
			container.addChild(new Spacer(1));
			container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
		}
		return container;
	}

	let text = `${icon} ${theme.fg("toolTitle", theme.bold(details.agent))}${theme.fg("muted", ` (${details.agentSource})`)}`;
	text += `\n${renderItems(details.items, COLLAPSED_ITEM_COUNT)}`;
	if (details.items.length > COLLAPSED_ITEM_COUNT) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
	if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
	return new Text(text, 0, 0);
}
