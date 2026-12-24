import { stripVTControlCharacters } from "node:util";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ToolRenderContext } from "../src/core/extensions/types.ts";
import { codemodeRenderers } from "../src/extensions/codemode/renderer.ts";
import type { CodemodeToolDetails } from "../src/extensions/codemode/tool.ts";
import { createCodemodeToolDefinition } from "../src/extensions/codemode/tool.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";

function render(
	result: AgentToolResult<CodemodeToolDetails | undefined>,
	isError = false,
	expanded = true,
	width = 200,
): string {
	const context = {
		args: { code: "" },
		toolCallId: "call",
		invalidate: () => {},
		lastComponent: undefined,
		state: {},
		cwd: "/",
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded,
		isLatest: true,
		showImages: false,
		isError,
		durationMs: undefined,
	} satisfies ToolRenderContext;
	const component = codemodeRenderers.renderResult?.(
		result,
		{ expanded, isPartial: false },
		theme,
		context,
	) as Component;
	return stripVTControlCharacters(component.render(width).join("\n"))
		.split("\n")
		.map((line) => line.trimEnd())
		.join("\n")
		.trim();
}

describe("codemode renderer", () => {
	beforeAll(() => initTheme("dark"));
	afterEach(() => vi.useRealTimers());

	it("hides the script header and shows the output", () => {
		const text = render({
			content: [
				{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
				{ type: "text", text: "hello" },
			],
			details: { calls: [{ id: "call/1", name: "read", args: '{"path":"a"}', status: "ok", durationMs: 5 }] },
		});
		expect(text).toBe('✓ read {"path":"a"} 5ms\n\nhello');
	});

	it("shows results without a header, such as rejected options", () => {
		const text = render(
			{
				content: [{ type: "text", text: "The @options line must be followed by JavaScript source" }],
				details: undefined,
			},
			true,
		);
		expect(text).toBe("The @options line must be followed by JavaScript source");
	});

	it("limits collapsed output to wrapped lines, not logical lines", () => {
		const text = render(
			{
				content: [
					{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
					{ type: "text", text: "x".repeat(1000) },
				],
				details: { calls: [], fullOutputPath: "/tmp/out.txt" },
			},
			false,
			false,
			50,
		);
		const lines = text.split("\n");
		expect(lines).toHaveLength(7);
		expect(lines.slice(0, 5)).toEqual(Array(5).fill("x".repeat(50)));
		expect(lines[5]).toMatch(/^\.\.\. \(15 more lines,/);
		expect(lines[6]).toBe("Full output: /tmp/out.txt");
	});

	// #10708
	it("shows the elapsed time while the script runs and the total once it finished", () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const tui = { requestRender: () => {} } as unknown as TUI;
		const definition = createCodemodeToolDefinition();
		const component = new ToolExecutionComponent("codemode", "call", { code: "" }, {}, definition, tui, "/");
		const text = () => stripVTControlCharacters(component.render(120).join("\n"));
		component.markExecutionStarted();
		component.updateResult({ content: [], details: { calls: [] }, isError: false }, true);
		vi.advanceTimersByTime(3_000);
		expect(text()).toContain("Elapsed 3.0s");

		component.updateResult({ content: [], details: { calls: [] }, isError: false, durationMs: 5_100 }, false);
		expect(text()).toContain("Took 5.1s");
		expect(text()).not.toContain("Elapsed");
	});

	// 历史行深度折叠(ToolRenderContext.isLatest)。终态 + 非最新 + 折叠 →
	// 调用面清空、结果面单行摘要;最新行/运行中行/expanded 保留全量。
	const historyContext = (
		over: { isPartial?: boolean; expanded?: boolean; isLatest?: boolean; isError?: boolean } = {},
	) =>
		({
			args: { code: "text('hi')" },
			toolCallId: "call",
			invalidate: () => {},
			lastComponent: undefined,
			state: {},
			cwd: "/",
			executionStarted: true,
			argsComplete: true,
			isPartial: false,
			expanded: false,
			isLatest: false,
			showImages: false,
			isError: false,
			durationMs: 12_300,
			...over,
		}) satisfies ToolRenderContext;

	const resultWithCalls = (): AgentToolResult<CodemodeToolDetails | undefined> => ({
		content: [
			{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
			{ type: "text", text: "hi" },
		],
		details: {
			calls: [
				{ id: "call/1", name: "read", args: "{}", status: "ok" },
				{ id: "call/2", name: "read", args: "{}", status: "error" },
			],
		},
	});

	it("deep-collapses a final history row to a summary plus its short output and an empty call face", () => {
		const context = historyContext();
		const opts = { expanded: false, isPartial: false };
		const line = codemodeRenderers.renderResult!(resultWithCalls(), opts, theme, context) as Component;
		const callComp = codemodeRenderers.renderCall!({ code: "text('hi')" }, theme, context) as Component;
		const nonEmpty = stripVTControlCharacters(line.render(200).join("\n"))
			.split("\n")
			.map((line) => line.trimEnd())
			.filter((line) => line.length > 0);
		// 摘要行 + 输出(短到能整体放下, 因此没有额外提示)。
		expect(nonEmpty).toEqual(["codemode · 2 calls · 1 error · Took 12.3s", "hi"]);
		// 调用面(标题+脚本预览)整个清空: 空组件渲染零行。
		expect(callComp.render(200).filter((l) => l.trim().length > 0)).toHaveLength(0);
	});

	// 摘要之下留 3 行详情, 其余尾部由 "… (N more lines, ctrl+O to expand)" 收口。
	it("keeps a three-line output preview under the history summary", () => {
		const context = historyContext();
		const comp = codemodeRenderers.renderResult!(
			{
				content: [
					{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
					{ type: "text", text: "1\n2\n3\n4\n5" },
				],
				details: { calls: [{ id: "call/1", name: "read", args: "{}", status: "ok" }] },
			},
			{ expanded: false, isPartial: false },
			theme,
			context,
		) as Component;
		const nonEmpty = stripVTControlCharacters(comp.render(200).join("\n"))
			.split("\n")
			.map((line) => line.trimEnd())
			.filter((line) => line.length > 0);
		expect(nonEmpty[0]).toBe("codemode · 1 call · Took 12.3s");
		expect(nonEmpty.slice(1, 4)).toEqual(["1", "2", "3"]);
		expect(nonEmpty[4]).toMatch(/^\.\.\. \(2 more lines, .*to expand\)$/);
		expect(nonEmpty).toHaveLength(5);
	});

	it("marks script failures and truncated call records in the summary line", () => {
		const context = historyContext({ isError: true });
		const line = codemodeRenderers.renderResult!(
			{
				content: [{ type: "text", text: "boom" }],
				details: { calls: [{ id: "c/1", name: "read", args: "{}", status: "ok" }], callsTruncated: true },
			},
			{ expanded: false, isPartial: false },
			theme,
			context,
		) as Component;
		const text = stripVTControlCharacters(line.render(200).join("\n")).trim();
		expect(text).toContain("codemode · failed · 1+ call");
	});

	it("keeps the full render for latest rows, running rows, and expanded history rows", () => {
		// 最新行(折叠) → 照旧: 嵌套调用清单可见。
		expect(render(resultWithCalls(), false, false)).toContain("✓ read");
		// 运行中(非最新) → 照旧: 摘要不出现。
		const partialContext = historyContext({ isPartial: true });
		const partialComp = codemodeRenderers.renderResult!(
			{ content: [], details: { calls: [] } },
			{ expanded: false, isPartial: true },
			theme,
			partialContext,
		) as Component;
		expect(stripVTControlCharacters(partialComp.render(200).join("\n")).trim()).not.toContain("to expand");
		// expanded(非最新) → 全文回退。
		const expandedContext = historyContext({ expanded: true });
		const expandedComp = codemodeRenderers.renderResult!(
			resultWithCalls(),
			{ expanded: true, isPartial: false },
			theme,
			expandedContext,
		) as Component;
		expect(stripVTControlCharacters(expandedComp.render(200).join("\n")).trim()).toContain("✓ read");
	});

	it("keeps a short error-output preview on failed history rows", () => {
		const context = historyContext({ isError: true });
		const comp = codemodeRenderers.renderResult!(
			{
				content: [{ type: "text", text: "Error: boom\nat one()\nat two()\nat three()\nat four()" }],
				details: { calls: [] },
			},
			{ expanded: false, isPartial: false },
			theme,
			context,
		) as Component;
		const text = stripVTControlCharacters(comp.render(200).join("\n")).trim();
		const lines = text.split("\n").filter((line) => line.trim().length > 0);
		// 摘要行 + 3 行错误预览 + 截断提示(尾部仍走 ctrl+O)。
		expect(lines[0]).toContain("codemode · failed");
		expect(text).toContain("Error: boom");
		expect(text).not.toContain("at four()");
		expect(text).toContain("more lines");
	});

	it("failed history row without output stays a single line", () => {
		const context = historyContext({ isError: true });
		const comp = codemodeRenderers.renderResult!(
			{ content: [], details: { calls: [] } },
			{ expanded: false, isPartial: false },
			theme,
			context,
		) as Component;
		const text = stripVTControlCharacters(comp.render(200).join("\n")).trim();
		expect(text.split("\n")).toHaveLength(1);
		expect(text).toContain("codemode · failed");
	});
});
