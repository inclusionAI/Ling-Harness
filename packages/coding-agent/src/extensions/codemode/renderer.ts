/**
 * Presentation for the codemode tool.
 *
 * The call shows the script; the result lists the nested tool calls with their status as they
 * run, followed by the script output without the "Script completed" header, and the time the
 * script has been running (`Elapsed`) or took (`Took`), like bash rows. Nested calls are not
 * separate tool rows because they never reach the model as tool calls.
 *
 * Older rows (non-latest, collapsed, final) deep-collapse to a summary line plus a 3-line output
 * preview, so a transcript still shows what each script produced (see ToolRenderContext.isLatest).
 */

import { Container, Spacer, Text } from "@earendil-works/pi-tui";
import type { ToolDefinition } from "../../core/extensions/types.ts";
import { getTextOutput, replaceTabs, startToolTimer, str, toolTimerText } from "../../core/tools/render-utils.ts";
import { keyHint } from "../../modes/interactive/components/keybinding-hints.ts";
import { VisualLinePreview } from "../../modes/interactive/components/visual-truncate.ts";
import { highlightCode, type Theme } from "../../modes/interactive/theme/theme.ts";
import type { CodemodeNestedCall, CodemodeToolDetails } from "./tool.ts";

const CODE_PREVIEW_LINES = 10;
const CALL_PREVIEW_COUNT = 8;
const OUTPUT_PREVIEW_LINES = 5;
/** 历史行的输出预览行数: 摘要之下留 3 行详情, 其余尾部走 ctrl+O。 */
const HISTORY_PREVIEW_LINES = 3;
const COLLAPSED_ARGS_CHARS = 80;
const SCRIPT_HEADER = /^Script (completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/;

function expandHint(theme: Theme, hidden: number, noun: string): string {
	return `${theme.fg("muted", `... (${hidden} more ${noun},`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
}

function formatDuration(ms: number | undefined): string {
	return ms === undefined ? "" : ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/** 结果输出, 剥掉 "Script completed/Wall time .../Output:" 头(rejected input 没有头)。 */
function extractOutput(result: { content: Array<{ type: string; text?: string }> }, showImages: boolean): string {
	const [first, ...rest] = result.content;
	const hasHeader = first?.type === "text" && SCRIPT_HEADER.test(first.text ?? "");
	return getTextOutput({ content: hasHeader ? rest : result.content }, showImages).trim();
}

/**
 * History-row (non-latest, collapsed, final) summary: `codemode · failed · 256+ calls · 3 errors ·
 * Took 12.3s` — segments appear only when they carry information. The trailing
 * `… ctrl+O to expand` is appended only when no output preview follows it (see renderResult); the
 * newest row and running rows keep the full render (see ToolRenderContext.isLatest).
 */
function historySummaryLine(
	details: CodemodeToolDetails | undefined,
	isError: boolean,
	durationMs: number | undefined,
	theme: Theme,
	showExpandHint: boolean,
): string {
	const parts: string[] = [theme.fg("toolTitle", theme.bold("codemode"))];
	if (isError) parts.push(theme.fg("error", "failed"));
	const calls = details?.calls;
	if (calls !== undefined) {
		const suffix = details?.callsTruncated === true ? "+" : "";
		parts.push(theme.fg("muted", `${calls.length}${suffix} ${calls.length === 1 ? "call" : "calls"}`));
		const errors = calls.filter((call) => call.status === "error").length;
		if (errors > 0) parts.push(theme.fg("error", `${errors} ${errors === 1 ? "error" : "errors"}`));
	}
	const took = formatDuration(durationMs);
	if (took) parts.push(theme.fg("muted", `Took ${took}`));
	const summary = parts.join(" · ");
	if (!showExpandHint) return summary;
	return [summary, theme.fg("muted", "…"), keyHint("app.tools.expand", "to expand")].join(" ");
}

function statusIcon(call: CodemodeNestedCall, theme: Theme): string {
	switch (call.status) {
		case "running":
			return theme.fg("warning", "…");
		case "ok":
			return theme.fg("success", "✓");
		case "error":
			return theme.fg("error", "✗");
		case "cancelled":
			return theme.fg("muted", "⊘");
	}
}

function formatCall(call: CodemodeNestedCall, theme: Theme, expanded: boolean): string {
	const args =
		!expanded && call.args.length > COLLAPSED_ARGS_CHARS
			? `${call.args.slice(0, COLLAPSED_ARGS_CHARS - 3)}...`
			: call.args;
	const duration = formatDuration(call.durationMs);
	let line = `${statusIcon(call, theme)} ${theme.fg("toolTitle", call.name)}`;
	if (args) line += ` ${theme.fg("muted", args)}`;
	if (duration) line += ` ${theme.fg("dim", duration)}`;
	if (expanded && call.error) line += `\n    ${theme.fg("error", call.error.split("\n").join("\n    "))}`;
	return line;
}

export const codemodeRenderers: Pick<
	ToolDefinition<any, CodemodeToolDetails | undefined>,
	"renderCall" | "renderResult"
> = {
	renderCall(args, theme, context) {
		startToolTimer(context);
		// The code includes the `// @options:` line, so options show as part of the script.
		const code = str((args as { code?: unknown } | undefined)?.code);
		const title = theme.fg("toolTitle", theme.bold("codemode"));
		const component = (context.lastComponent as Container | undefined) ?? new Container();
		component.clear();
		// History row (non-latest, collapsed, final): the call face is dropped entirely — the one-line
		// summary comes from renderResult, which has details/durationMs. startToolTimer already ran,
		// so partial-runtime (isPartial-only) timer-text rendering still finds its state.
		if (!context.isLatest && !context.expanded && !context.isPartial) {
			return component;
		}
		if (code === null) {
			component.addChild(new Text(`${title} ${theme.fg("error", "[invalid arg]")}`, 0, 0));
			return component;
		}
		component.addChild(new Text(title, 0, 0));
		if (code) {
			const highlighted = highlightCode(replaceTabs(code.replace(/\r/g, "").trimEnd()), "javascript").join("\n");
			component.addChild(
				context.expanded
					? new Text(highlighted, 0, 0)
					: new VisualLinePreview({
							text: highlighted,
							maxVisualLines: CODE_PREVIEW_LINES,
							keep: "start",
							formatHint: (hidden) => expandHint(theme, hidden, "lines"),
						}),
			);
		}
		return component;
	},
	renderResult(result, options, theme, context) {
		const timerText = toolTimerText(context, options.isPartial);
		const component = (context.lastComponent as Container | undefined) ?? new Container();
		component.clear();
		// History row (non-latest, collapsed, final): summary line plus a 3-line output preview under
		// it, so a transcript still shows what the script produced while the call list and
		// the rest of the output stay behind ctrl+O. timerText is still computed above — it also stops
		// the partial-phase 1s interval, which nothing else would clear on this path.
		if (!context.isLatest && !options.expanded && !options.isPartial) {
			const output = extractOutput(result, context.showImages);
			// With a preview below, that block's own hint covers ctrl+O; without one the summary has
			// to advertise it, since expanding still reveals the call list.
			component.addChild(
				new Text(historySummaryLine(result.details, context.isError, context.durationMs, theme, !output), 0, 0),
			);
			if (output) {
				const color = context.isError ? "error" : "toolOutput";
				const styled = replaceTabs(output)
					.split("\n")
					.map((line) => theme.fg(color, line))
					.join("\n");
				component.addChild(new Spacer(1));
				component.addChild(
					new VisualLinePreview({
						text: styled,
						maxVisualLines: HISTORY_PREVIEW_LINES,
						keep: "start",
						formatHint: (hidden) => expandHint(theme, hidden, "lines"),
					}),
				);
			}
			return component;
		}
		const calls = result.details?.calls ?? [];
		if (calls.length > 0) {
			const shown = options.expanded ? calls : calls.slice(-CALL_PREVIEW_COUNT);
			const lines = shown.map((call) => formatCall(call, theme, options.expanded));
			if (shown.length < calls.length) {
				lines.unshift(
					`${theme.fg("muted", `... (${calls.length - shown.length} earlier calls,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`,
				);
			}
			component.addChild(new Spacer(1));
			component.addChild(new Text(lines.join("\n"), 0, 0));
		}

		// Header stripping lives in extractOutput (shared with the failed-history preview above).
		const output = options.isPartial ? "" : extractOutput(result, context.showImages);
		if (output) {
			const color = context.isError ? "error" : "toolOutput";
			const styled = replaceTabs(output)
				.split("\n")
				.map((line) => theme.fg(color, line))
				.join("\n");
			component.addChild(new Spacer(1));
			if (options.expanded) {
				component.addChild(new Text(styled, 0, 0));
			} else {
				// Limit wrapped lines, not logical ones: script output is often one long JSON line.
				component.addChild(
					new VisualLinePreview({
						text: styled,
						maxVisualLines: OUTPUT_PREVIEW_LINES,
						keep: "start",
						formatHint: (hidden) => expandHint(theme, hidden, "lines"),
					}),
				);
				// The collapsed preview hides the truncation notice at the end, so name the file here.
				const fullOutputPath = result.details?.fullOutputPath;
				if (fullOutputPath) component.addChild(new Text(theme.fg("muted", `Full output: ${fullOutputPath}`), 0, 0));
			}
		}
		if (timerText) {
			component.addChild(new Spacer(1));
			component.addChild(new Text(theme.fg("muted", timerText), 0, 0));
		}
		return component;
	},
};
