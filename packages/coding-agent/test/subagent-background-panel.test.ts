// 后台任务面板单测(background-panel.ts):行投影(newest first/turns/unread)、
// 组件键位(x 停止/k 提示/enter 输出路径/esc 关闭/↑↓ 选择)、overlay 打开形态。
// 组件处理原始键序列(经 pi-tui parseKey 与真实终端输入一致),不进真实 TUI。

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
	BACKGROUND_PANEL_MAX_ROWS,
	BackgroundPanelComponent,
	type BackgroundPanelHandlers,
	buildBackgroundPanelRows,
	openBackgroundPanel,
} from "../extensions/lingcode/subagent/background-panel.ts";
import type { SubTask } from "../extensions/lingcode/subagent/tasks.ts";

/** 恒等 theme(断言不关心 ANSI,只关心文字内容)。 */
const theme = {
	fg: (_c: string, t: string) => t,
	bold: (t: string) => t,
};

/** 原始键序列(与 parseKey 的真实终端输入一致)。 */
const KEYS = {
	up: "\x1b[A",
	down: "\x1b[B",
	enter: "\r",
	escape: "\x1b",
	x: "x",
	k: "k",
} as const;

const subTask = (over: Partial<SubTask> & { id: string }): SubTask => ({
	status: "running",
	description: "fix the login bug",
	agentName: "Explore",
	startedAt: 1000,
	turnLimit: 200,
	...over,
});

describe("buildBackgroundPanelRows", () => {
	it("newest first 排序;running 行带运行秒数与 turns,终态带耗时与 unread", () => {
		const now = 43_000;
		const rows = buildBackgroundPanelRows(
			[
				subTask({
					id: "older",
					endedAt: 12_000,
					status: "completed",
					durationMs: 11_000,
					deliveredAt: 12_500,
				}),
				subTask({
					id: "newer",
					startedAt: 2000,
					session: { getSessionStats: () => ({ assistantMessages: 12 }) } as never,
				}),
			],
			now,
		);
		expect(rows.map((r) => r.id)).toEqual(["newer", "older"]);
		const runningRow = rows[0]!;
		expect(runningRow.kind).toBe("running");
		expect(runningRow.runningSeconds).toBe(41); // now 43s - startedAt 2000ms
		expect(runningRow.turns).toBe(12);
		expect(runningRow.turnLimit).toBe(200);
		const doneRow = rows[1]!;
		expect(doneRow.kind).toBe("completed");
		expect(doneRow.durationSeconds).toBe(11);
		expect(doneRow.unread).toBe(false); // deliveredAt 已置 → 非 unread
	});

	it("unread 只对未投未消费成立;failed 携带 errorMessage", () => {
		const rows = buildBackgroundPanelRows(
			[
				subTask({ id: "delivered", status: "completed", deliveredAt: 9, durationMs: 1000 }),
				subTask({ id: "consumed", status: "completed", consumedAt: 9, durationMs: 1000 }),
				subTask({ id: "pending", status: "completed", endedAt: 9, durationMs: 1000 }),
				subTask({
					id: "failed",
					status: "failed",
					errorMessage: "timed out after 1800s",
					endedAt: 9,
					durationMs: 1000,
				}),
			],
			10_000,
		);
		const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
		expect(byId.delivered.unread).toBe(false);
		expect(byId.consumed.unread).toBe(false);
		expect(byId.pending.unread).toBe(true);
		expect(byId.failed.unread).toBe(true);
		expect(byId.failed.errorMessage).toBe("timed out after 1800s");
	});
});

describe("BackgroundPanelComponent", () => {
	const makeComponent = (
		rows = buildBackgroundPanelRows(
			[
				subTask({ id: "t1", status: "running" }),
				subTask({ id: "t2", status: "completed", endedAt: 9, durationMs: 170_000, deliveredAt: 9 }),
			],
			10_000,
		),
	) => {
		const onStop = vi.fn(() => true);
		const onClose = vi.fn();
		const component = new BackgroundPanelComponent({
			rows,
			theme: theme as never,
			onStop,
			onClose,
		});
		return { component, onStop, onClose };
	};

	it("渲染含标题/行/键位提示;selected 行带 ▶", () => {
		const { component } = makeComponent();
		const out = component.render(160).join("\n");
		expect(out).toContain("Background subagent tasks");
		expect(out).toContain("▶ Explore · fix the login bug · running 9s");
		expect(out).toContain("Explore · fix the login bug · ✓ done 3m");
		expect(out).toContain("x stop");
	});

	it("↓ 移动选择;x 对 running 行触发 onStop 并本地翻 killed", () => {
		const { component, onStop } = makeComponent();
		component.handleInput(KEYS.down);
		const moved = component.render(160).join("\n");
		expect(moved).toContain("▶ Explore · fix the login bug · ✓ done 3m");

		component.handleInput(KEYS.up);
		component.handleInput(KEYS.x);
		expect(onStop).toHaveBeenCalledWith("t1");
		const stopped = component.render(160).join("\n");
		expect(stopped).toContain("✗ killed 9s");
		expect(stopped).not.toContain("running 9s");
	});

	it("x 对已 finished 行不触发 onStop", () => {
		const { component, onStop } = makeComponent();
		component.handleInput(KEYS.down);
		component.handleInput(KEYS.x);
		expect(onStop).not.toHaveBeenCalled();
	});

	it("k → MessageAgent 提示;running 行与 finished 行文案不同", () => {
		const running = makeComponent();
		running.component.handleInput(KEYS.k);
		expect(running.component.render(160).join("\n")).toContain(
			'MessageAgent{task_id: "t1", message: "<instruction>"}',
		);

		const finished = makeComponent();
		finished.component.handleInput(KEYS.down);
		finished.component.handleInput(KEYS.k);
		expect(finished.component.render(160).join("\n")).toContain('call MessageAgent{task_id: "t2"}');
	});

	it("enter → 输出路径提示:有路径显示路径,无路径指引 MessageAgent", () => {
		const withPath = makeComponent(
			buildBackgroundPanelRows(
				[subTask({ id: "t", status: "completed", endedAt: 9, durationMs: 1000, outputPath: "/tmp/s/t.output" })],
				10_000,
			),
		);
		withPath.component.handleInput(KEYS.enter);
		expect(withPath.component.render(160).join("\n")).toContain("Output file: /tmp/s/t.output");

		const noPath = makeComponent(
			buildBackgroundPanelRows([subTask({ id: "t2", status: "completed", endedAt: 9, durationMs: 1000 })]),
		);
		noPath.component.handleInput(KEYS.enter);
		expect(noPath.component.render(160).join("\n")).toContain('MessageAgent{task_id: "t2"}');
	});

	it("esc → onClose", () => {
		const { component, onClose } = makeComponent();
		component.handleInput(KEYS.escape);
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("x 在 onStop 返回 false(注册表已终态的快照漂移)→ 行不翻 killed,出 stale hint", () => {
		const rows = buildBackgroundPanelRows([subTask({ id: "t1", status: "running" })], 10_000);
		const component = new BackgroundPanelComponent({
			rows,
			theme: theme as never,
			onStop: vi.fn(() => false),
			onClose: () => {},
		});
		component.handleInput(KEYS.x);
		const out = component.render(160).join("\n");
		expect(out).toContain("running 9s");
		expect(out).not.toContain("✗ killed");
		expect(out).toContain("panel snapshot stale");
	});

	it("超过 BACKGROUND_PANEL_MAX_ROWS 截断 + 尾部 more 行,游标到不了截断行", async () => {
		const many = buildBackgroundPanelRows(
			Array.from({ length: BACKGROUND_PANEL_MAX_ROWS + 10 }, (_, i) =>
				subTask({ id: `t${i + 1}`, status: "completed", endedAt: 9, durationMs: 1000, deliveredAt: 9 }),
			),
			10_000,
		);
		const component = new BackgroundPanelComponent({
			rows: many,
			theme: theme as never,
			onStop: vi.fn(() => true),
			onClose: () => {},
		});
		const out = component.render(160).join("\n");
		expect(out).toContain("+10 older task(s) not shown");
		// 游步到尽头也只能到截断行数。
		for (let i = 0; i < BACKGROUND_PANEL_MAX_ROWS + 10; i++) component.handleInput(KEYS.down);
		const out2 = component.render(200).map((l) => l.trim());
		expect(out2.filter((l) => l.startsWith("▶")).length).toBe(1);
	});
});

// ---------- index.ts 接线:/agents 命令 → 真实 stopTask 语义 ----------

function makeFakePi() {
	const handlers: Record<string, Array<(e: any, ctx?: any) => any>> = {};
	const commands: Record<string, any> = {};
	const shortcuts: Record<string, any> = {};
	const sent: Array<{ msg: any; opts: any }> = [];
	const appended: Array<{ customType: string; data: any }> = [];
	const pi: any = {
		on: (evt: string, h: any) => {
			if (!handlers[evt]) handlers[evt] = [];
			handlers[evt].push(h);
		},
		getAllTools: () => [{ name: "Agent" }],
		registerTool: () => {},
		sendMessage: (msg: any, opts: any) => {
			sent.push({ msg, opts });
		},
		appendEntry: (customType: string, data: any) => {
			appended.push({ customType, data });
		},
		registerMessageRenderer: () => {},
		registerCommand: (name: string, options: any) => {
			commands[name] = options;
		},
		registerShortcut: (shortcut: string, options: any) => {
			shortcuts[shortcut] = options;
		},
	};
	return { pi: pi as unknown as ExtensionAPI, handlers, commands, shortcuts, sent, appended };
}

describe("index.ts 接线 — 面板 x 走真实 terminate 语义", () => {
	it("stopTask: 终止注册表任务 + outcome entry;不做立即 nextTurn park(重复投递窗口)", async () => {
		vi.resetModules();
		(globalThis as any)[Symbol.for("lingcode.subagent.depth")] = 0;
		vi.stubEnv("HOME", "/tmp/subagent-panel-test-home");
		vi.stubEnv("LINGCODE_CODING_AGENT_DIR", "/tmp/subagent-panel-test-home/.lingcode");
		const env = makeFakePi();
		const mod = await import("../extensions/lingcode/subagent/index.ts");
		mod.default(env.pi);
		const registry = (mod as unknown as { __registryForTests: { tasks?: Map<string, any> } }).__registryForTests;
		registry.tasks?.set("subagent-run1", {
			id: "subagent-run1",
			status: "running",
			description: "the drifting task",
			agentName: "Explore",
			startedAt: 1,
			turnLimit: 10,
		});

		let panelComponent: { handleInput(data: string): void } | undefined;
		const custom = vi.fn((factory: any) => {
			panelComponent = factory(undefined, theme, undefined, () => {});
			return Promise.resolve();
		});
		const setStatus = vi.fn();
		const ctx = {
			mode: "tui",
			hasUI: true,
			ui: { custom, setStatus },
		} as unknown as ExtensionContext;

		await env.commands.agents.handler("", ctx);
		expect(custom).toHaveBeenCalledTimes(1);
		expect(panelComponent).toBeDefined();

		panelComponent!.handleInput("x");
		const task = registry.tasks!.get("subagent-run1");
		expect(task.status).toBe("killed");
		expect(task.errorMessage).toContain("stopped via TaskStop");
		expect(task.endedAt).toBeDefined();
		expect(env.appended.some((a) => a.customType === "subagentTaskOutcome")).toBe(true);
		// 关键回归断言:x 停止不做立即 nextTurn park —— 投影照旧由
		// turn_end / agent_settled / isIdle 既有注入点收口。
		expect(env.sent.length).toBe(0);
		vi.unstubAllEnvs();
	});
});

describe("openBackgroundPanel", () => {
	it("走 ctx.ui.custom(overlay:true);esc → done → promise resolve", async () => {
		const components: Array<{ handleInput(data: string): void }> = [];
		const custom = vi.fn((factory: unknown, _options?: unknown) =>
			Promise.resolve(
				(
					factory as (
						tui: unknown,
						th: unknown,
						kb: unknown,
						done: () => void,
					) => { handleInput(data: string): void }
				)(undefined, theme, undefined, () => {}),
			).then((component) => {
				components.push(component);
				return undefined;
			}),
		);
		const ctx = {
			ui: { custom },
			mode: "tui",
			hasUI: true,
		} as unknown as ExtensionContext;

		const handlers: BackgroundPanelHandlers = {
			snapshot: () => buildBackgroundPanelRows([subTask({ id: "t1" })], 10_000),
			stopTask: () => false,
		};
		void openBackgroundPanel(ctx, handlers);
		expect(custom).toHaveBeenCalledTimes(1);
		const opts = custom.mock.calls[0]![1] as { overlay?: boolean };
		expect(opts?.overlay).toBe(true);
		// custom 的 .then 链走微任务;await 一个宏让组件入列。
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		expect(components).toHaveLength(1);
		// 组件键位端到端(esc 路径已在组件测试覆盖,此处验证工厂产出物可用)。
		expect(typeof components[0]!.handleInput).toBe("function");
	});
});
