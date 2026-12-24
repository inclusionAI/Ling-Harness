// task 插件面板单测(panel.ts + index.ts 接线):
// 折叠 = standalone 头部计数文案;展开 = 行级投影(样式语义/
// flash 置顶排序/自适应行数/聚合尾);刷新点、alt+t 与 /tasks 切换
// spinner 联动(activeForm ?? subject,恰一个 in_progress 才联动)。

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	COMPLETED_FLASH_MS,
	TASK_PANEL_WIDGET_KEY,
	taskPanelComponent,
	taskPanelHeaderLine,
	taskPanelRowLimit,
	taskPanelRowProjection,
} from "../extensions/lingcode/task/panel.ts";
import type { TaskRecord } from "../extensions/lingcode/task/tasks-store.ts";

/** 标记式 theme(断言可直接打 <b>/<s> 标记)。 */
const theme = {
	fg: (_c: string, t: string) => t,
	bold: (t: string) => `<b>${t}</b>`,
	strikethrough: (t: string) => `<s>${t}</s>`,
};

/** 恒等 theme(渲染断言不关心标记)。 */
const plain = { fg: (_c: string, t: string) => t, bold: (t: string) => t, strikethrough: (t: string) => t };

function makeFakePi() {
	const handlers: Record<string, Array<(e: any, ctx?: any) => any>> = {};
	const tools: Record<string, any> = {};
	const shortcuts: Record<string, any> = {};
	const commands: Record<string, any> = {};
	const appendEntries: Array<{ customType: string; data: unknown }> = [];
	const pi: any = {
		on: (evt: string, h: any) => {
			handlers[evt] ||= [];
			handlers[evt].push(h);
		},
		registerTool: (def: any) => {
			tools[def.name] = def;
		},
		registerShortcut: (shortcut: string, options: any) => {
			shortcuts[shortcut] = options;
		},
		registerCommand: (name: string, options: any) => {
			commands[name] = options;
		},
		appendEntry: (customType: string, data: unknown) => {
			appendEntries.push({ customType, data });
			return `${customType}-1`;
		},
		sendSystemMessage: () => {},
		sessionManager: { getBranch: () => [] },
	};
	return { pi: pi as unknown as ExtensionAPI, handlers, tools, shortcuts, commands, appendEntries };
}

/** 带 UI spy 的假 ctx。 */
const makeCtx = () => {
	const setWidget = vi.fn();
	const setWorkingMessage = vi.fn();
	return {
		ctx: { ui: { setWidget, setWorkingMessage } } as unknown as ExtensionContext,
		setWidget,
		setWorkingMessage,
	};
};

// The inline `await import()` of the task extension / store below is deliberate:
// these modules hold per-session module state, and the tests need a fresh
// instance per case. `vi.resetModules()` only affects imports made after it, so
// hoisting them to top-level imports would silently share state across tests.
async function loadExt() {
	vi.resetModules();
	const { pi, handlers, tools, shortcuts, commands, appendEntries } = makeFakePi();
	const mod = await import("../extensions/lingcode/task/index.ts");
	mod.default(pi);
	return { pi, handlers, tools, shortcuts, commands, appendEntries };
}

const createTask = async (tools: Record<string, any>, subject: string, activeForm?: string): Promise<string> => {
	const r = await tools.TaskCreate.execute("c", { subject, description: "d", activeForm });
	return (r.details as { taskId: string }).taskId;
};

const updateTask = async (tools: Record<string, any>, taskId: string, status: string) => {
	await tools.TaskUpdate.execute("u", { taskId, status });
};

const task = (over: Partial<TaskRecord> & { id: string }): TaskRecord => ({
	subject: `Subject ${over.id}`,
	description: "d",
	status: "pending" as const,
	blocks: [],
	blockedBy: [],
	...over,
});

describe("taskPanelHeaderLine — 头部文案", () => {
	it("0 任务 → undefined(调用方隐藏 widget)", () => {
		expect(taskPanelHeaderLine([], plain)).toBeUndefined();
	});

	it("全 pending → `2 tasks (0 done, 2 open)`(0 时 in progress 段整段消失)", () => {
		const line = taskPanelHeaderLine([task({ id: "1" }), task({ id: "2" })], theme);
		expect(line).toBe("<b>2</b> tasks (<b>0</b> done, <b>2</b> open)");
	});

	it("混合状态计数正确", () => {
		const line = taskPanelHeaderLine(
			[task({ id: "1", status: "completed" }), task({ id: "2", status: "in_progress" }), task({ id: "3" })],
			plain,
		);
		expect(line).toBe("3 tasks (1 done, 1 in progress, 1 open)");
	});
});

describe("taskPanelRowProjection — 行级投影", () => {
	it("排序:flash 完成置顶 → in_progress → 未阻塞 pending → 被阻塞 pending → 旧完成", () => {
		const now = Date.now();
		const tasks = [
			task({ id: "1", status: "completed" }), // 旧完成(无 completedAt)
			task({ id: "2", status: "completed", completedAt: now - 1000 }), // flash
			task({ id: "3", status: "in_progress" }),
			task({ id: "4" }), // 未阻塞 pending
			task({ id: "5", blockedBy: ["3"] }), // 被阻塞 pending
		];
		const { rows } = taskPanelRowProjection(tasks, plain, { now, terminalRows: 80 });
		expect(rows.map((r) => r.replace(/[^◻◼✔]/g, ""))).toEqual(["✔", "◼", "◻", "◻", "✔"]);
		// 图标对应顺序(身份 theme 下行内含 Subject N 可辨)。
		expect(rows.join("\n")).toContain("Subject 2");
		// flash 的 2 在首行。
		expect(rows[0]).toContain("Subject 2");
		// 被阻塞的 5 dim(身份 theme 无法辨色,但排序在被阻塞区:第 4 行)。
		expect(rows[3]).toContain("Subject 5");
	});

	it("行样式:in_progress 粗体 / completed 删除线 / 阻塞 dim(fg 通道)", () => {
		const now = Date.now();
		const tasks = [
			task({ id: "1", status: "in_progress" }),
			task({ id: "2", status: "completed", completedAt: now }),
			task({ id: "3", blockedBy: ["1"] }),
		];
		const { rows } = taskPanelRowProjection(tasks, theme, { now, terminalRows: 80 });
		// flash 完成置顶 → Subject 2(完成,30s 内)在首行,断言按内容定位。
		const bySubject = (n: string) => rows.find((r) => r.includes(n))!;
		expect(bySubject("Subject 1")).toBe("◼ <b>Subject 1</b>");
		// completed:删除线上身。
		expect(bySubject("Subject 2")).toContain("<s>");
		// identity fg 下 dim 无标记;pending 无样式。
		expect(bySubject("Subject 3")).toBe("◻ Subject 3");
	});

	it("flash 超过 30s 归入旧完成区(排序尾部)", () => {
		const now = Date.now();
		const tasks = [
			task({ id: "1", status: "completed", completedAt: now - COMPLETED_FLASH_MS - 1 }),
			task({ id: "2", status: "in_progress" }),
		];
		const { rows } = taskPanelRowProjection(tasks, plain, { now, terminalRows: 80 });
		expect(rows[0]).toContain("Subject 2");
		expect(rows[1]).toContain("Subject 1");
	});

	it("自适应行数:80 行终端 5 行截断 + 尾部聚合(仅非零段)", () => {
		const tasks = Array.from({ length: 9 }, (_, i) => task({ id: String(i + 1) }));
		const { rows, tail } = taskPanelRowProjection(tasks, plain, { now: Date.now(), terminalRows: 80 });
		expect(rows).toHaveLength(5);
		expect(tail).toBe("… +4 pending");
		// 带 in_progress 的尾部聚合分段。
		const mixed = [
			...Array.from({ length: 4 }, (_, i) => task({ id: String(i + 1), status: "pending" as const })),
			task({ id: "5", status: "in_progress" as const }),
			task({ id: "6", status: "completed" as const }),
		];
		const mixedOut = taskPanelRowProjection(mixed, plain, { now: Date.now(), terminalRows: 80 });
		// ordered = in_progress 1 行 + pending 1..4 = 前 5 行;hidden = completed → 尾聚 1。		// ordered = [in_progress 5] + pending 1..4 = 5 行,hidden = [completed 6] → tail `… +1 completed`。
		expect(mixedOut.rows).toHaveLength(5);
		expect(mixedOut.tail).toBe("… +1 completed");
	});

	it("taskPanelRowLimit 行数自适应(≤10 → 0;11~14 → 3;≥19 → 5)", () => {
		expect(taskPanelRowLimit(10)).toBe(0);
		expect(taskPanelRowLimit(11)).toBe(3);
		expect(taskPanelRowLimit(18)).toBe(4);
		expect(taskPanelRowLimit(40)).toBe(5);
	});

	it("≤10 行终端只显聚合尾(无行)", () => {
		const tasks = Array.from({ length: 3 }, (_, i) => task({ id: String(i + 1) }));
		const { rows, tail } = taskPanelRowProjection(tasks, plain, { now: Date.now(), terminalRows: 8 });
		expect(rows).toEqual([]);
		expect(tail).toBe("… +3 pending");
	});
});

describe("taskPanelComponent — 唯一形态(头部 + 行)", () => {
	it("渲染 = 头部 + 逐行任务(收起由 index 卸 widget,组件无折叠分支)", () => {
		const tasks = [task({ id: "1", status: "in_progress" }), task({ id: "2" })];
		const out = taskPanelComponent(tasks, plain, { now: Date.now(), terminalRows: 80 });
		const lines = out.render(120).join("\n");
		expect(lines).toContain("2 tasks (0 done, 1 in progress, 1 open)");
		expect(lines).toContain("Subject 1");
		expect(lines).toContain("Subject 2");
	});
});

describe("task 插件 TUI 接线(index.ts)", () => {
	beforeEach(() => {
		vi.resetModules();
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("4 工具挂 renderCall/renderResult", async () => {
		const { tools } = await loadExt();
		for (const name of ["TaskCreate", "TaskGet", "TaskUpdate", "TaskList"]) {
			expect(typeof tools[name].renderCall).toBe("function");
			expect(typeof tools[name].renderResult).toBe("function");
		}
	});

	it("task_result(4 工具名)→ setWidget 重挂;0 任务 setWidget(key, undefined)", async () => {
		const { handlers, tools } = await loadExt();
		const { ctx, setWidget } = makeCtx();
		await tools.TaskList.execute("l", {});
		for (const h of handlers.tool_result) h({ toolName: "TaskList" }, ctx);
		expect(setWidget).toHaveBeenCalledWith(TASK_PANEL_WIDGET_KEY, undefined);

		await createTask(tools, "One");
		for (const h of handlers.tool_result) h({ toolName: "TaskCreate" }, ctx);
		expect(setWidget).toHaveBeenCalledTimes(2);
		const [key, content] = setWidget.mock.calls[1]!;
		expect(key).toBe(TASK_PANEL_WIDGET_KEY);
		expect(typeof content).toBe("function"); // widget factory
		const component = content(undefined, plain);
		const lines = (component as { render(width: number): string[] }).render(100).join("\n");
		expect(lines).toContain("1 tasks (0");
	});

	it("默认展开:清单 = 头部 + 行;alt+t 隐藏;任务活动自动回展", async () => {
		const { handlers, tools, shortcuts, commands } = await loadExt();
		expect(shortcuts["alt+t"]).toBeDefined();
		expect(commands.tasks).toBeDefined();
		const { ctx, setWidget } = makeCtx();
		await createTask(tools, "One");
		for (const h of handlers.tool_result) h({ toolName: "TaskCreate" }, ctx);
		const renderOf = (call: unknown[]) => {
			const factory = call[1] as (tui: unknown, th: unknown) => { render(width: number): string[] };
			return factory(undefined, plain).render(100).join("\n");
		};
		// 默认展开:头部 + 1 行任务。
		const last = setWidget.mock.calls.at(-1)!;
		expect(last[0]).toBe(TASK_PANEL_WIDGET_KEY);
		const lines = renderOf(last).trim().split("\n");
		expect(lines).toHaveLength(2);
		// One 为 pending:in_progress=0 → 条件段消失。
		expect(lines[0]).toContain("1 tasks (0 done, 1 open)");
		expect(lines[1]).toContain("One");

		// alt+t 收起 = 完全隐藏(非汇总行)。
		await shortcuts["alt+t"].handler(ctx);
		expect(setWidget).toHaveBeenLastCalledWith(TASK_PANEL_WIDGET_KEY, undefined);

		// TaskCreate/Update 触发自动回展。
		await tools.TaskUpdate.execute("u", { taskId: "1", status: "in_progress" });
		for (const h of handlers.tool_result) h({ toolName: "TaskUpdate" }, ctx);
		const reexpanded = setWidget.mock.calls.at(-1)!;
		expect(typeof reexpanded[1]).toBe("function");
		expect(renderOf(reexpanded).trim().split("\n")).toHaveLength(2);

		// /tasks 再收起。
		await commands.tasks.handler("", ctx);
		expect(setWidget).toHaveBeenCalledWith(TASK_PANEL_WIDGET_KEY, undefined);
	});

	it("spinner:恰一个 in_progress → setWorkingMessage(activeForm ?? subject);变多 → 恢复默认;agent_settled 恢复默认", async () => {
		const { handlers, tools } = await loadExt();
		const { ctx, setWorkingMessage } = makeCtx();

		// 第一步:恰一个 in_progress(无 activeForm)→ spinner = subject。
		await createTask(tools, "First");
		await createTask(tools, "Second");
		await updateTask(tools, "1", "in_progress");
		for (const h of handlers.tool_result) h({ toolName: "TaskUpdate" }, ctx);
		expect(setWorkingMessage).toHaveBeenCalledTimes(1);
		expect(setWorkingMessage).toHaveBeenCalledWith("First");

		// 第二个任务也置 in_progress → 2 个 → 变更检测触发恢复默认。
		await tools.TaskUpdate.execute("u2", {
			taskId: "2",
			status: "in_progress",
			activeForm: "Doing things",
		});
		for (const h of handlers.tool_result) h({ toolName: "TaskUpdate" }, ctx);
		expect(setWorkingMessage).toHaveBeenLastCalledWith();

		// 收尾任务 2 → 只剩任务 1 → spinner 回 "First"。
		await updateTask(tools, "2", "completed");
		setWorkingMessage.mockClear();
		for (const h of handlers.tool_result) h({ toolName: "TaskUpdate" }, ctx);
		expect(setWorkingMessage).toHaveBeenCalledTimes(1);
		expect(setWorkingMessage).toHaveBeenCalledWith("First");

		// agent_settled → 统一恢复默认。
		setWorkingMessage.mockClear();
		for (const h of handlers.agent_settled) h({ aborted: false }, ctx);
		expect(setWorkingMessage).toHaveBeenCalledTimes(1);
		expect(setWorkingMessage).toHaveBeenCalledWith();
	});

	it("replay 不设 completedAt:回放的 completed 不进 30s flash(排序在 in_progress 之后)", async () => {
		const mod = await import("../extensions/lingcode/task/panel.ts");
		const { taskPanelRowProjection } = mod;
		// 回放路径(replayUpdate)不写 completedAt → flash 组为空。
		const replayed = [
			task({ id: "1", status: "completed" as const }),
			task({ id: "2", status: "in_progress" as const }),
		];
		const { rows } = taskPanelRowProjection(replayed, plain, { now: Date.now(), terminalRows: 80 });
		expect(rows[0]).toContain("Subject 2");
		expect(rows[1]).toContain("Subject 1");
	});

	it("reconstructState(session_start 回放)尾部刷新 widget 与 spinner", async () => {
		const { handlers } = await loadExt();
		const { ctx, setWidget, setWorkingMessage } = makeCtx();
		const branch = [
			{
				type: "message",
				message: {
					role: "toolResult",
					toolName: "TaskCreate",
					details: {
						taskId: "1",
						input: { subject: "Replayed", description: "d", status: "pending", blocks: [], blockedBy: [] },
					},
				},
			},
			{
				type: "message",
				message: {
					role: "toolResult",
					toolName: "TaskUpdate",
					details: { taskId: "1", input: { status: "in_progress", activeForm: "Replaying" } },
				},
			},
		];
		for (const h of handlers.session_start) h({}, { sessionManager: { getBranch: () => branch }, ui: ctx.ui });
		expect(setWidget).toHaveBeenCalled();
		expect(setWidget).toHaveBeenCalledWith(TASK_PANEL_WIDGET_KEY, expect.any(Function));
		expect(setWorkingMessage).toHaveBeenCalledWith("Replaying");
	});
});

describe("subject 截断(row 宽预算, 码点)", () => {
	it("taskPanelRow maxWidth → subject 收在 … 上, 行可见宽度 ≤ 预算", async () => {
		const mod = await import("../extensions/lingcode/task/panel.ts");
		const long = task({ id: "1", subject: "修复 🔥 通信方式并输出非常长非常长的最终结果清单" });
		const row = mod.taskPanelRow(long, false, plain, 30);
		expect(visibleWidth(row)).toBeLessThanOrEqual(30);
		expect(row.trim().slice(1)).toContain("…");
		// emoji 代理对不被拆开(无孤立代理码元)
		const lone = [...row].some((ch) => {
			const c = ch.codePointAt(0) as number;
			return c >= 0xd800 && c <= 0xdfff;
		});
		expect(lone).toBe(false);
	});

	it("taskPanelRowProjection 传 terminalColumns → 行限宽(窄终端)", async () => {
		const mod = await import("../extensions/lingcode/task/panel.ts");
		const tasks = [task({ id: "1", subject: "很长".repeat(30) })];
		const { rows } = mod.taskPanelRowProjection(tasks, plain, {
			now: Date.now(),
			terminalRows: 80,
			terminalColumns: 40,
		});
		expect(rows).toHaveLength(1);
		expect(visibleWidth(rows[0])).toBeLessThanOrEqual(38); // 40-2
	});

	it("未知 emoji 截断兜底(窄边界落在码点中段也能收敛)", async () => {
		const mod = await import("../extensions/lingcode/task/panel.ts");
		const emoji = task({ id: "1", subject: `1234567890abcd🔥修复通信方式并输出非常长的最终结果清单` });
		const row = mod.taskPanelRow(emoji, true, plain, 25);
		expect(visibleWidth(row)).toBeLessThanOrEqual(25);
	});

	it("ZWJ 序列整簇取舍(不切断 family emoji)", async () => {
		const mod = await import("../extensions/lingcode/task/panel.ts");
		const family = "👨‍👩‍👧‍👦"; // 宽 2, 由 7 个码点 + 3 个 ZWJ 组成
		const subject = `${"a".repeat(22)}${family}bc`;
		const row = mod.taskPanelRow(task({ id: "1", subject }), false, plain, 27);
		expect(visibleWidth(row)).toBeLessThanOrEqual(27);
		// 边界正好落在 family 后: 整簇保留(码点级截断会把它切成两半)
		expect(row).toContain(family);
		expect(row.trim().endsWith("…")).toBe(true);
	});

	it("组件按 render(width) 当前列宽投影(resize 后重截断, 不沿用 setWidget 快照)", async () => {
		const mod = await import("../extensions/lingcode/task/panel.ts");
		const tasks = [task({ id: "1", subject: "很长".repeat(30) })];
		const comp = mod.taskPanelComponent(tasks, plain, { now: Date.now(), terminalRows: 80 });
		// 40 列窄窗: 头部 + 1 行, 行收在 … 上(旧实现按 80 列截断, Text 会词换行成多行)
		const narrow = comp.render(40).filter((line) => line.trim().length > 0);
		expect(narrow).toHaveLength(2);
		expect(narrow.some((line) => line.includes("…"))).toBe(true);
	});
});

/** 驱动 tool_result(4 个任务工具 handler 逐个触发)。 */
function fireToolResult(handlers: Record<string, Array<(e: any, ctx?: any) => any>>, toolName: string, ctx: any) {
	for (const h of handlers.tool_result) h({ toolName }, ctx);
}

describe("生命周期: 5s 全完成清轮窗 + taskRoundReset(index.ts 接线)", () => {
	beforeEach(() => vi.resetModules());
	afterEach(() => vi.restoreAllMocks());

	it("全完成 → 5s 到期复核 resetTaskList + entry; 新轮 ID 从 1(HWM 归零)", async () => {
		vi.useFakeTimers();
		try {
			const { handlers, tools, appendEntries } = await loadExt();
			const { ctx, setWidget } = makeCtx();
			const store = await import("../extensions/lingcode/task/tasks-store.ts");
			const id1 = await createTask(tools, "One");
			await updateTask(tools, id1, "completed");
			fireToolResult(handlers, "TaskUpdate", ctx);
			await vi.advanceTimersByTimeAsync(4999);
			expect(appendEntries).toHaveLength(0);
			expect(store.listTasks()).toHaveLength(1); // 未到期保留
			await vi.advanceTimersByTimeAsync(1);
			expect(appendEntries.map((e) => e.customType)).toEqual(["taskRoundReset"]);
			expect(store.listTasks()).toEqual([]);
			const last = setWidget.mock.calls.at(-1)!;
			expect(last[1]).toBeUndefined(); // 0 任务 → 卸下 widget(收起)
			// 新轮 ID 从 1(HWM 清轮归零)
			fireToolResult(handlers, "TaskCreate", ctx);
			const id = await createTask(tools, "新轮");
			fireToolResult(handlers, "TaskCreate", ctx);
			expect(id).toBe("1");
		} finally {
			vi.useRealTimers();
		}
	});

	it("5s 窗口内开新任务 → 到期复核不 reset", async () => {
		vi.useFakeTimers();
		try {
			const { handlers, tools, appendEntries } = await loadExt();
			const { ctx } = makeCtx();
			const store = await import("../extensions/lingcode/task/tasks-store.ts");
			const id1 = await createTask(tools, "One");
			await updateTask(tools, id1, "completed");
			fireToolResult(handlers, "TaskUpdate", ctx);
			await createTask(tools, "Two"); // 窗口内新单
			fireToolResult(handlers, "TaskCreate", ctx);
			await vi.advanceTimersByTimeAsync(5000);
			expect(appendEntries).toHaveLength(0);
			expect(store.listTasks()).toHaveLength(2); // 未清
		} finally {
			vi.useRealTimers();
		}
	});

	it("alt+t 收起状态下照常清轮(生命周期与 panelExpanded 解耦)", async () => {
		vi.useFakeTimers();
		try {
			const { handlers, tools, shortcuts, appendEntries } = await loadExt();
			const { ctx } = makeCtx();
			const store = await import("../extensions/lingcode/task/tasks-store.ts");
			const id1 = await createTask(tools, "One");
			await updateTask(tools, id1, "completed");
			fireToolResult(handlers, "TaskUpdate", ctx);
			await shortcuts["alt+t"].handler(ctx); // 用户收起面板
			await vi.advanceTimersByTimeAsync(5000);
			expect(appendEntries.map((e) => e.customType)).toEqual(["taskRoundReset"]);
			expect(store.listTasks()).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("session_shutdown → 取消未到期 timer(不误写下个会话)", async () => {
		vi.useFakeTimers();
		try {
			const { handlers, tools, appendEntries } = await loadExt();
			const { ctx } = makeCtx();
			const store = await import("../extensions/lingcode/task/tasks-store.ts");
			const id1 = await createTask(tools, "One");
			await updateTask(tools, id1, "completed");
			fireToolResult(handlers, "TaskUpdate", ctx);
			for (const h of handlers.session_shutdown) h({}, ctx);
			await vi.advanceTimersByTimeAsync(10000);
			expect(appendEntries).toHaveLength(0);
			expect(store.listTasks()).toHaveLength(1); // 未清
		} finally {
			vi.useRealTimers();
		}
	});

	it("树内分支切换(session_tree) → 旧分支 timer 作废, 新分支窗从切换时刻重排", async () => {
		vi.useFakeTimers();
		try {
			const { handlers, tools, appendEntries } = await loadExt();
			const { ctx } = makeCtx();
			const store = await import("../extensions/lingcode/task/tasks-store.ts");
			// A 分支全完成 → 武装 timer
			const id1 = await createTask(tools, "A1");
			await updateTask(tools, id1, "completed");
			fireToolResult(handlers, "TaskUpdate", ctx);
			await vi.advanceTimersByTimeAsync(4000); // 窗已走 4s
			expect(appendEntries).toHaveLength(0);
			// 树切到兄弟分支 B(同样全完成): reconstructState 重建 store 并重排 timer
			const branch = [
				{
					type: "message",
					message: {
						role: "toolResult",
						toolName: "TaskCreate",
						details: {
							taskId: "1",
							input: { subject: "B1", description: "d", status: "pending", blocks: [], blockedBy: [] },
						},
					},
				},
				{
					type: "message",
					message: {
						role: "toolResult",
						toolName: "TaskUpdate",
						details: { taskId: "1", input: { status: "completed" } },
					},
				},
			] as never[];
			for (const h of handlers.session_tree) h({}, { sessionManager: { getBranch: () => branch }, ui: ctx.ui });
			expect(store.listTasks()).toHaveLength(1); // B 的轮在
			// 旧钟残余 1s 已作废: 到点不清 B
			await vi.advanceTimersByTimeAsync(4999);
			expect(appendEntries).toHaveLength(0);
			expect(store.listTasks()).toHaveLength(1);
			// 满 5s(从切换时刻起算)才清, 且 entry 落在 B
			await vi.advanceTimersByTimeAsync(1);
			expect(appendEntries.map((e) => e.customType)).toEqual(["taskRoundReset"]);
			expect(store.listTasks()).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});

	// 恢复态语义(TaskList/HWM 归零)由 task.test.ts 覆盖;这里是面板接线 ——
	// 断言 setWidget 收到的 widget 快照就是新轮(panel 文件本该测的东西)。
	it("回放消费 taskRoundReset entry → widget 快照为新轮(旧轮不出现)", async () => {
		const base = { blocks: [], blockedBy: [] };
		const createEntry = (taskId: string, subject: string) => ({
			type: "message",
			message: {
				role: "toolResult",
				toolName: "TaskCreate",
				details: { taskId, input: { subject, description: "d", status: "pending", ...base } },
			},
		});
		const branch = [
			createEntry("1", "旧轮"),
			{
				type: "message",
				message: {
					role: "toolResult",
					toolName: "TaskUpdate",
					details: { taskId: "1", input: { status: "completed" } },
				},
			},
			{ type: "custom", customType: "taskRoundReset", data: {} },
			createEntry("1", "新轮"),
		] as never[];
		const { handlers } = await loadExt();
		const { ctx, setWidget } = makeCtx();
		for (const h of handlers.session_start) h({}, { sessionManager: { getBranch: () => branch }, ui: ctx.ui });
		// 面板快照在 session_start 收口(reconstructState → refreshTaskWidget)
		const factory = setWidget.mock.calls.at(-1)?.[1] as
			| ((tui: unknown, thm: unknown) => { render(width: number): string[] })
			| undefined;
		expect(typeof factory).toBe("function");
		const rendered = factory!({}, plain).render(120).join("\n");
		expect(rendered).toContain("新轮");
		expect(rendered).not.toContain("旧轮");
	});
});
