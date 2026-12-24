// task 插件工具行渲染单测(task/render.ts):4 工具 call/result 紧凑投影,
// 替代默认的"粗体名 + 参数 JSON dump + 结果前 10 行预览"。
import { describe, expect, it } from "vitest";
import {
	renderTaskCreateCall,
	renderTaskCreateResult,
	renderTaskGetCall,
	renderTaskGetResult,
	renderTaskListCall,
	renderTaskListResult,
	renderTaskUpdateCall,
	renderTaskUpdateResult,
	type TaskToolDetails,
	type TaskToolResultRender,
} from "../extensions/lingcode/task/render.ts";

/** 恒等 theme(断言不关心 ANSI,只关心文字内容)。 */
const theme = {
	fg: (_color: string, text: string): string => text,
	bold: (text: string): string => text,
};

/** Text 组件 render → 纯文本(去 padding 后比对子串)。 */
const textOf = (component: { render(width: number): string[] }): string => component.render(240).join("\n");

const result = (text: string, details?: TaskToolDetails, isError = false): TaskToolResultRender => ({
	content: [{ type: "text", text }],
	details,
	isError,
});

describe("renderCall — 单行紧凑投影", () => {
	it("TaskCreate → ☐ subject", () => {
		const text = textOf(renderTaskCreateCall({ subject: "Run tests", description: "d" }, theme));
		expect(text.trim()).toBe("☐ Run tests");
	});

	it("TaskCreate subject 截断", () => {
		const long = "x".repeat(100);
		const text = textOf(renderTaskCreateCall({ subject: long, description: "d" }, theme));
		expect(text.trim()).toBe(`☐ ${"x".repeat(60)}…`);
	});

	it("TaskGet → get #3", () => {
		const text = textOf(renderTaskGetCall({ taskId: "3" }, theme));
		expect(text.trim()).toBe("get #3");
	});

	it("TaskUpdate 带 status → #1 → in_progress", () => {
		const text = textOf(renderTaskUpdateCall({ taskId: "1", status: "in_progress" }, theme));
		expect(text.trim()).toBe("#1 → in_progress");
	});

	it("TaskUpdate 无 status → #1 update 字段列表", () => {
		const text = textOf(renderTaskUpdateCall({ taskId: "1", subject: "s", activeForm: "a" }, theme));
		expect(text.trim()).toBe("#1 update subject,activeForm");
	});

	it("TaskList → list", () => {
		expect(textOf(renderTaskListCall(theme)).trim()).toBe("list");
	});
});

describe("renderTaskCreateResult", () => {
	it("collapsed → ✓ Task #1 created", () => {
		const text = textOf(
			renderTaskCreateResult(
				result("Task #1 created successfully: Run tests", { taskId: "1" }),
				{ expanded: false },
				theme,
			),
		);
		expect(text.trim()).toBe("✓ Task #1 created");
	});

	it("expanded → 回退全文", () => {
		const text = textOf(
			renderTaskCreateResult(
				result("Task #1 created successfully: Run tests", { taskId: "1" }),
				{ expanded: true },
				theme,
			),
		);
		expect(text).toContain("Task #1 created successfully: Run tests");
	});

	it("error → 首行错误文本", () => {
		const text = textOf(
			renderTaskCreateResult(result("boom\nsecond line", { error: "boom" }, true), { expanded: false }, theme),
		);
		expect(text.trim()).toBe("boom");
	});
});

describe("renderTaskGetResult", () => {
	it("collapsed → ✓ #1 pending: subject", () => {
		const text = textOf(
			renderTaskGetResult(
				result("Task #1: Sub\nStatus: pending\nDescription: D", {
					taskId: "1",
					task: {
						id: "1",
						subject: "Sub",
						description: "D",
						status: "pending",
						blocks: [],
						blockedBy: [],
					},
				}),
				{ expanded: false },
				theme,
			),
		);
		expect(text.trim()).toBe("✓ #1 pending: Sub");
	});

	it("notFound → Task #2 not found", () => {
		const text = textOf(
			renderTaskGetResult(result("Task not found", { taskId: "2", notFound: true }), { expanded: false }, theme),
		);
		expect(text.trim()).toBe("Task #2 not found");
	});
});

describe("renderTaskUpdateResult", () => {
	it("statusChange → ✓ Task #1: pending → in_progress", () => {
		const text = textOf(
			renderTaskUpdateResult(
				result("Updated task #1 status", {
					taskId: "1",
					statusChange: { from: "pending", to: "in_progress" },
				}),
				{ expanded: false },
				theme,
			),
		);
		expect(text.trim()).toBe("✓ Task #1: pending → in_progress");
	});

	it("deleted → ✓ Task #1 deleted", () => {
		const text = textOf(
			renderTaskUpdateResult(result("Task #1 deleted", { taskId: "1", deleted: true }), { expanded: false }, theme),
		);
		expect(text.trim()).toBe("✓ Task #1 deleted");
	});

	it("noop → — Task #1 already pending (no change)", () => {
		const text = textOf(
			renderTaskUpdateResult(
				result("Task #1 already pending — no fields changed", {
					taskId: "1",
					noop: true,
					status: "pending",
				}),
				{ expanded: false },
				theme,
			),
		);
		expect(text.trim()).toBe("— Task #1 already pending (no change)");
	});

	it("updatedFields → ✓ Task #1 updated: subject, owner", () => {
		const text = textOf(
			renderTaskUpdateResult(
				result("Updated task #1 subject, owner", {
					taskId: "1",
					updatedFields: ["subject", "owner"],
				}),
				{ expanded: false },
				theme,
			),
		);
		expect(text.trim()).toBe("✓ Task #1 updated: subject, owner");
	});

	it("error → 首行文本", () => {
		const text = textOf(
			renderTaskUpdateResult(
				result("Detected dependency cycle: #1 -> #2", { taskId: "1", error: "cycle" }, true),
				{ expanded: false },
				theme,
			),
		);
		expect(text.trim()).toBe("Detected dependency cycle: #1 -> #2");
	});
});

describe("renderTaskListResult", () => {
	const task = (id: string, status: "pending" | "in_progress" | "completed") => ({
		id,
		subject: `S${id}`,
		description: "d",
		status,
		blocks: [],
		blockedBy: [],
	});

	it("collapsed 多任务 → ✓ 3 tasks (ctrl+O to expand)", () => {
		const text = textOf(
			renderTaskListResult(
				result("#1 [pending] S1\n#2 [in_progress] S2", {
					empty: false,
					tasks: [task("1", "pending"), task("2", "in_progress"), task("3", "completed")],
				}),
				{ expanded: false },
				theme,
			),
		);
		expect(text.trim()).toBe("✓ 3 tasks (ctrl+O to expand)");
	});

	it("collapsed 单任务 → ✓ 1 task(无展开提示)", () => {
		const text = textOf(
			renderTaskListResult(
				result("#1 [pending] S1", { empty: false, tasks: [task("1", "pending")] }),
				{ expanded: false },
				theme,
			),
		);
		expect(text.trim()).toBe("✓ 1 task");
	});

	it("collapsed 空列表 → ✓ 0 tasks", () => {
		const text = textOf(
			renderTaskListResult(result("No tasks found", { empty: true, tasks: [] }), { expanded: false }, theme),
		);
		expect(text.trim()).toBe("✓ 0 tasks");
	});

	it("expanded → 回退全文", () => {
		const text = textOf(
			renderTaskListResult(
				result("#1 [pending] S1\n#2 [completed] S2", {
					empty: false,
					tasks: [task("1", "pending"), task("2", "completed")],
				}),
				{ expanded: true },
				theme,
			),
		);
		expect(text).toContain("#1 [pending] S1");
		expect(text).toContain("#2 [completed] S2");
	});
});
