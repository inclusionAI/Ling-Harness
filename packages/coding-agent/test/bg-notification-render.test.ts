// bg-shell 通知渲染单测(notification-render.ts):
// details 投影、done 单行摘要、批量多任务折叠、nudge 单行清单(新旧 pending 形态)、
// expanded 回退全文、结构异常/老消息返 undefined(默认渲染接管)。
// 字段口径与投递方(deliverNotifications / settled nudge)同源: 真实投递链的
// details 形状断言在 bg-shell.test.ts, 这里只测渲染层的纯函数行为。
import { describe, expect, it } from "vitest";
import {
	type BgDoneTaskDetail,
	bgDoneSummaryLine,
	bgPendingSummaryLine,
	parseBgDoneTasks,
	parseBgPendingRefs,
	renderBgShellNotification,
	summarizeElapsedMs,
} from "../extensions/lingcode/bg-shell/notification-render.ts";

/** 恒等 theme(断言不关心 ANSI,只关心文字内容)。 */
const theme = { fg: (_c: string, t: string) => t };

/** 投递方 details.tasks 条目的测试形态(over 覆盖差异位)。 */
const doneTask = (over: Partial<BgDoneTaskDetail> = {}): BgDoneTaskDetail => ({
	taskId: "bg-0196abcd",
	exitCode: 0,
	outPath: "/tmp/.lingcode/bg/bg-0196abcd.log",
	elapsedMs: 125_000,
	timedOut: false,
	command: "npm run build",
	logBytes: 2457,
	...over,
});

describe("summarizeElapsedMs", () => {
	it("秒/分/时三档口径", () => {
		expect(summarizeElapsedMs(42_000)).toBe("42s");
		expect(summarizeElapsedMs(125_000)).toBe("2m");
		expect(summarizeElapsedMs(3_600_000)).toBe("1h");
		expect(summarizeElapsedMs(4_000_000)).toBe("1.1h");
		expect(summarizeElapsedMs(72_000_000)).toBe("20h");
	});

	it("非法值 → 空串", () => {
		expect(summarizeElapsedMs(undefined)).toBe("");
		expect(summarizeElapsedMs(Number.NaN)).toBe("");
		expect(summarizeElapsedMs(-1)).toBe("");
	});
});

describe("parseBgDoneTasks", () => {
	it("details.tasks → 有效条目", () => {
		const tasks = parseBgDoneTasks({
			customType: "bashBgDone",
			content: "x",
			details: { tasks: [doneTask()] },
		});
		expect(tasks).toHaveLength(1);
		expect(tasks![0].taskId).toBe("bg-0196abcd");
	});

	it("details 缺席/非数组/全无效 → undefined(老消息交回默认渲染)", () => {
		expect(parseBgDoneTasks({ customType: "bashBgDone", content: "x" })).toBeUndefined();
		expect(parseBgDoneTasks({ customType: "bashBgDone", content: "x", details: { tasks: "no" } })).toBeUndefined();
		expect(
			parseBgDoneTasks({ customType: "bashBgDone", content: "x", details: { tasks: [{ exitCode: 0 }] } }),
		).toBeUndefined();
	});

	it("无效条目被过滤,不影响有效者", () => {
		const tasks = parseBgDoneTasks({
			customType: "bashBgDone",
			content: "x",
			details: { tasks: [{ taskId: "" }, doneTask(), null] },
		});
		expect(tasks).toHaveLength(1);
	});
});

describe("bgDoneSummaryLine", () => {
	it("成功 → ✓ · exit 0 · 时长 · 体积 — $ 命令", () => {
		expect(bgDoneSummaryLine(doneTask(), theme)).toBe("✓ bg-0196abcd · exit 0 · 2m · 2.4KB — $ npm run build");
	});

	it("失败 → ✗ · exit 非 0(体积缺省省段)", () => {
		expect(bgDoneSummaryLine(doneTask({ exitCode: 127, logBytes: undefined }), theme)).toBe(
			"✗ bg-0196abcd · exit 127 · 2m — $ npm run build",
		);
	});

	it("timeout → ✗ · timeout(树杀呈现 SIGKILL/137, 不能误读为命令失败)", () => {
		expect(bgDoneSummaryLine(doneTask({ exitCode: 137, timedOut: true }), theme)).toBe(
			"✗ bg-0196abcd · timeout · 2m · 2.4KB — $ npm run build",
		);
	});

	it("配料缺省 → 省略对应段", () => {
		expect(
			bgDoneSummaryLine(doneTask({ elapsedMs: undefined, command: undefined, logBytes: undefined }), theme),
		).toBe("✓ bg-0196abcd · exit 0");
	});

	it("exitCode null → ?(理论不到达, 投递方恒有码)", () => {
		expect(bgDoneSummaryLine(doneTask({ exitCode: null }), theme)).toContain("exit ?");
	});
});

describe("parseBgPendingRefs / bgPendingSummaryLine", () => {
	it("对象形态(新)与 string 形态(旧)都认", () => {
		const refs = parseBgPendingRefs({
			customType: "bashBgPendingNudge",
			content: "x",
			details: { pending: [{ taskId: "bg-a", command: "sleep 8" }, "bg-b"] },
		});
		expect(refs).toHaveLength(2);
	});

	it("pending 缺席/全无效 → undefined", () => {
		expect(parseBgPendingRefs({ customType: "bashBgPendingNudge", content: "x", details: {} })).toBeUndefined();
		expect(
			parseBgPendingRefs({ customType: "bashBgPendingNudge", content: "x", details: { pending: [{}] } }),
		).toBeUndefined();
	});

	it("单任务 → 单数文案", () => {
		expect(bgPendingSummaryLine([{ taskId: "bg-a" }], theme)).toBe("… 1 background task still running: bg-a");
	});

	it("多任务 → 复数 + 全列(≤3)", () => {
		expect(bgPendingSummaryLine([{ taskId: "bg-a" }, { taskId: "bg-b" }, { taskId: "bg-c" }], theme)).toBe(
			"… 3 background tasks still running: bg-a, bg-b, bg-c",
		);
	});

	it("超 3 → +K more", () => {
		expect(
			bgPendingSummaryLine(
				[{ taskId: "bg-a" }, { taskId: "bg-b" }, { taskId: "bg-c" }, { taskId: "bg-d" }, "bg-e"],
				theme,
			),
		).toBe("… 5 background tasks still running: bg-a, bg-b, bg-c (+2 more)");
	});
});

describe("renderBgShellNotification", () => {
	const doneMessage = (tasks: BgDoneTaskDetail[]) => ({
		customType: "bashBgDone",
		content: tasks.map((t) => ({ type: "text", text: `${t.taskId}: exit ${t.exitCode}` })),
		details: { tasks },
	});

	it("collapsed 多任务 → 每任务一行(批量合并不丢条目)", () => {
		const component = renderBgShellNotification(
			doneMessage([doneTask(), doneTask({ taskId: "bg-second", exitCode: 1 })]),
			{ expanded: false },
			theme,
		);
		expect(component).toBeDefined();
		const lines = component!.render(240).join("\n");
		expect(lines).toContain("✓ bg-0196abcd · exit 0 · 2m · 2.4KB — $ npm run build");
		expect(lines).toContain("✗ bg-second · exit 1 · 2m · 2.4KB — $ npm run build");
	});

	it("expanded → 全文回退", () => {
		const component = renderBgShellNotification(
			{
				customType: "bashBgDone",
				content: [
					{ type: "text", text: "Background task completed:" },
					{ type: "text", text: "full body" },
				],
			},
			{ expanded: true },
			theme,
		);
		expect(component).toBeDefined();
		const text = component!.render(240).join("\n");
		expect(text).toContain("Background task completed:");
		expect(text).toContain("full body");
	});

	it("content 为纯字符串 + collapsed → details 仍可折叠;expanded → 原文", () => {
		const message = { customType: "bashBgPendingNudge", content: "guidance text", details: { pending: ["bg-a"] } };
		expect(renderBgShellNotification(message, { expanded: false }, theme)!.render(240).join("\n").trimEnd()).toBe(
			"… 1 background task still running: bg-a",
		);
		expect(
			renderBgShellNotification({ ...message }, { expanded: true }, theme)!
				.render(240)
				.join("\n"),
		).toContain("guidance text");
	});

	it("details 缺席(老消息)→ undefined(默认渲染接管)", () => {
		const component = renderBgShellNotification(
			{ customType: "bashBgDone", content: [{ type: "text", text: "old shape" }] },
			{ expanded: false },
			theme,
		);
		expect(component).toBeUndefined();
	});

	it("nudge collapsed → 单行清单", () => {
		const component = renderBgShellNotification(
			{
				customType: "bashBgPendingNudge",
				content: [{ type: "text", text: "1 background task(s) are still running:" }],
				details: { pending: [{ taskId: "bg-a", command: "sleep 8" }] },
			},
			{ expanded: false },
			theme,
		);
		expect(component).toBeDefined();
		expect(component!.render(240).join("\n").trimEnd()).toBe("… 1 background task still running: bg-a");
	});

	it("nudge 旧 string[] 形态兼容 → 同样单行", () => {
		const component = renderBgShellNotification(
			{
				customType: "bashBgPendingNudge",
				content: [{ type: "text", text: "…" }],
				details: { pending: ["bg-a", "bg-b"] },
			},
			{ expanded: false },
			theme,
		);
		expect(component!.render(240).join("\n").trimEnd()).toBe("… 2 background tasks still running: bg-a, bg-b");
	});

	it("未知 customType → undefined", () => {
		const component = renderBgShellNotification(
			{ customType: "somethingElse", content: "x", details: { tasks: [doneTask()] } },
			{ expanded: false },
			theme,
		);
		expect(component).toBeUndefined();
	});

	it("expanded 但无文本 → undefined", () => {
		const component = renderBgShellNotification(
			{ customType: "bashBgDone", content: [{ type: "image" }] },
			{ expanded: true },
			theme,
		);
		expect(component).toBeUndefined();
	});
});
