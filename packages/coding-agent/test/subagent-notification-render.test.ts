// taskNotification 消息渲染单测(notification-render.ts):
// XML part 解析、单行摘要、批量多 part 折叠、expanded 回退全文、
// 非通知结构返 undefined(默认渲染接管)。
import { describe, expect, it, vi } from "vitest";
import {
	parseTaskNotificationPart,
	renderTaskNotificationMessage,
	summarizeResult,
	taskNotificationSummaryLine,
} from "../extensions/lingcode/subagent/notification-render.ts";
import { buildTaskNotification, type SubTask } from "../extensions/lingcode/subagent/tasks.ts";

/** 恒等 theme(断言不关心 ANSI,只关心文字内容)。 */
const theme = { fg: (_c: string, t: string) => t };

const notificationOf = (over: Partial<SubTask> = {}): string =>
	buildTaskNotification({
		id: "subagent-0192abc",
		description: "fix the login bug",
		agentName: "Explore",
		startedAt: 1,
		turnLimit: 200,
		status: "completed",
		durationMs: 125000,
		result: "Final report:\nlogin fixed in auth.ts line 42",
		endedAt: 126001,
		...over,
	});

describe("parseTaskNotificationPart", () => {
	it("完整通知 → 字段全覆盖(含 multiline result)", () => {
		const part = parseTaskNotificationPart(notificationOf());
		expect(part).toBeDefined();
		expect(part!.taskId).toBe("subagent-0192abc");
		expect(part!.status).toBe("completed");
		expect(part!.agent).toBe("Explore");
		expect(part!.description).toBe("fix the login bug");
		expect(part!.durationSeconds).toBe(125);
		expect(part!.result).toBe("Final report:\nlogin fixed in auth.ts line 42");
		expect(part!.hasOutputFile).toBe(false);
	});

	it("带 output_file → hasOutputFile = true", () => {
		const part = parseTaskNotificationPart(notificationOf({ outputPath: "/tmp/s/subagent-0192abc.output" }));
		expect(part!.hasOutputFile).toBe(true);
	});

	it("非通知文本 → undefined", () => {
		expect(parseTaskNotificationPart("just some text")).toBeUndefined();
		expect(parseTaskNotificationPart("<task-notification>\n<agent>x</agent>\n</task-notification>")).toBeUndefined();
	});
});

describe("summarizeResult", () => {
	it("多行压成单行", () => {
		expect(summarizeResult("a\nb  c\n\nd")).toBe("a b c d");
	});

	it("超 80 字符 → 截断 + …", () => {
		const long = "x".repeat(100);
		const summary = summarizeResult(long);
		expect(summary).toBe(`${"x".repeat(80)}…`);
		expect(summary.length).toBe(81);
	});
});

describe("taskNotificationSummaryLine", () => {
	it("completed → ✓ · agent · done 2m — result 摘要", () => {
		const line = taskNotificationSummaryLine(parseTaskNotificationPart(notificationOf())!, theme);
		expect(line).toBe("✓ subagent-0192abc · Explore · done 2m — Final report: login fixed in auth.ts line 42");
	});

	it("failed → ✗ failed 时长", () => {
		const line = taskNotificationSummaryLine(
			parseTaskNotificationPart(
				notificationOf({ status: "failed", durationMs: 30000, errorMessage: "boom", result: undefined }),
			)!,
			theme,
		);
		expect(line).toContain("✗ subagent-0192abc · Explore · failed 30s");
		expect(line).toContain("Task failed: boom");
	});

	it("killed → ✗ killed", () => {
		const line = taskNotificationSummaryLine(
			parseTaskNotificationPart(
				notificationOf({ status: "killed", durationMs: 5000, errorMessage: "stopped via TaskStop" }),
			)!,
			theme,
		);
		expect(line).toContain("✗ subagent-0192abc · Explore · killed 5s");
	});

	it("item 少于 60s → 秒口径", () => {
		const line = taskNotificationSummaryLine(
			parseTaskNotificationPart(notificationOf({ durationMs: 42000 }))!,
			theme,
		);
		expect(line).toContain("done 42s");
	});
});

describe("renderTaskNotificationMessage", () => {
	it("collapsed 多 part → Container 每行摘要(一行一任务,对齐批量合并)", () => {
		const message = {
			customType: "taskNotification",
			content: [
				{ type: "text", text: notificationOf() },
				{
					type: "text",
					text: notificationOf({ id: "subagent-second", status: "killed", durationMs: 5000 }),
				},
			],
			details: { taskIds: ["subagent-0192abc", "subagent-second"] },
		};
		const component = renderTaskNotificationMessage(message, { expanded: false }, theme);
		expect(component).toBeDefined();
		const lines = component!.render(240).join("\n");
		expect(lines).toContain("✓ subagent-0192abc · Explore · done 2m");
		expect(lines).toContain("✗ subagent-second · Explore · killed 5s");
	});

	it("expanded → 全文回退", () => {
		const text = notificationOf();
		const message = { customType: "taskNotification", content: [{ type: "text", text }] };
		const component = renderTaskNotificationMessage(message, { expanded: true }, theme);
		expect(component).toBeDefined();
		expect(component!.render(240).join("\n")).toContain("<task-notification>");
		expect(component!.render(240).join("\n")).toContain("fix the login bug");
	});

	it("content 为纯字符串 → 单 part 处理", () => {
		const message = { customType: "taskNotification", content: notificationOf() };
		const component = renderTaskNotificationMessage(message, { expanded: false }, theme);
		expect(component).toBeDefined();
		expect(component!.render(240).join("\n")).toContain("subagent-0192abc");
	});

	it("非通知结构 → undefined(默认渲染接管)", () => {
		const message = {
			customType: "taskNotification",
			content: [{ type: "text", text: "unrelated custom payload" }],
		};
		expect(renderTaskNotificationMessage(message, { expanded: false }, theme)).toBeUndefined();
	});
});

// ---------- index.ts 接线:registerMessageRenderer("taskNotification") ----------

describe("index.ts 接线 — 渲染器注册与调用形态", () => {
	it("装载注册 taskNotification 渲染器,回调签名与 ManagerRenderer 兼容", async () => {
		vi.resetModules();
		(globalThis as any)[Symbol.for("lingcode.subagent.depth")] = 0;
		vi.stubEnv("HOME", "/tmp/subagent-nr-test-home");
		vi.stubEnv("LINGCODE_CODING_AGENT_DIR", "/tmp/subagent-nr-test-home/.lingcode");
		const messageRenderers: Record<string, any> = {};
		const pi: any = {
			on: () => {},
			getAllTools: () => [{ name: "Agent" }],
			registerTool: () => {},
			sendMessage: () => {},
			appendEntry: () => {},
			registerCommand: () => {},
			registerShortcut: () => {},
			registerMessageRenderer: (customType: string, renderer: any) => {
				messageRenderers[customType] = renderer;
			},
		};
		const mod = await import("../extensions/lingcode/subagent/index.ts");
		mod.default(pi);
		expect(messageRenderers.taskNotification).toBeDefined();

		const message = {
			role: "custom",
			customType: "taskNotification",
			content: [{ type: "text", text: notificationOf() }],
			display: true,
			details: { taskIds: ["subagent-0192abc"] },
			timestamp: 0,
		};
		const component = messageRenderers.taskNotification(message, { expanded: false, outputPad: 1 }, theme);
		expect(component).toBeDefined();
		expect(component.render(240).join("\n")).toContain("✓ subagent-0192abc · Explore · done 2m");
		vi.unstubAllEnvs();
	});
});
