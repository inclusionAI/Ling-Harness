// task(V2)插件单测:无 reminder / 无 V2 静默 / 无 TaskList filter。
// 覆盖:4 工具 CRUD + 状态机 + dependency + metadata + detectCycle 环检测 + verification nudge(中英文过滤) + reconstructState。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function makeFakePi(branch: any[] = []) {
	const handlers: Record<string, Array<(e: any, ctx?: any) => any>> = {};
	const tools: Record<string, any> = {};
	const appendEntries: Array<{ customType: string; data: unknown }> = [];
	const sentSystemMessages: Array<{ content: any }> = [];
	const shortcuts: Record<string, { description?: string; handler: any }> = {};
	const commands: Record<string, { description?: string; handler: any }> = {};
	const pi: any = {
		on: (evt: string, h: any) => {
			handlers[evt] ||= [];
			handlers[evt].push(h);
		},
		registerTool: (def: any) => {
			tools[def.name] = def;
		},
		registerShortcut: (shortcut: string, options: { description?: string; handler: any }) => {
			shortcuts[shortcut] = options;
		},
		registerCommand: (name: string, options: { description?: string; handler: any }) => {
			commands[name] = options;
		},
		appendEntry: (customType: string, data: unknown) => {
			appendEntries.push({ customType, data });
			return "id";
		},
		sendSystemMessage: (content: any) => {
			sentSystemMessages.push({ content });
		},
		sessionManager: { getBranch: () => branch },
	};
	return { pi, handlers, tools, appendEntries, sentSystemMessages, shortcuts, commands };
}

async function loadExt(branch: any[] = []) {
	const { pi, handlers, tools, appendEntries, sentSystemMessages, shortcuts, commands } = makeFakePi(branch);
	const mod = await import("../extensions/lingcode/task/index.ts");
	mod.default(pi);
	return { pi, handlers, tools, appendEntries, sentSystemMessages, shortcuts, commands };
}

async function seedTask(t: { subject: string; description: string }, status?: string, branch: any[] = []) {
	const { tools } = await loadExt(branch);
	const c = await tools.TaskCreate.execute("cid", { subject: t.subject, description: t.description });
	const id = (c.details as any).taskId;
	if (status) await tools.TaskUpdate.execute("cid2", { taskId: id, status });
	return { tools, id };
}

describe("TaskCreate — 建单 + id 递增 + 初始 pending 无 owner", () => {
	beforeEach(() => vi.resetModules());

	it("创建返 created 文案 + state initial pending 无 owner", async () => {
		const { tools } = await loadExt();
		const r = await tools.TaskCreate.execute("cid", { subject: "Run tests", description: "all suites" });
		expect((r.content[0] as any).text).toBe("Task #1 created successfully: Run tests");
		expect((r.details as any).taskId).toBe("1");
		expect((r.details as any).input.status).toBe("pending");
		expect((r.details as any).input.owner).toBeUndefined();
		expect((r.details as any).input.blocks).toEqual([]);
	});
	it("id 递增", async () => {
		const { tools } = await loadExt();
		await tools.TaskCreate.execute("a", { subject: "a", description: "a" });
		const b = await tools.TaskCreate.execute("b", { subject: "b", description: "b" });
		expect((b.details as any).taskId).toBe("2");
	});
	it("metadata attach", async () => {
		const { tools } = await loadExt();
		const r = await tools.TaskCreate.execute("cid", { subject: "x", description: "y", metadata: { k: "v" } });
		expect((r.details as any).input.metadata).toEqual({ k: "v" });
	});
	it("subject 含换行 → 行内归一(面板/TaskGet 单行字段 + TaskCreate 回显同口径)", async () => {
		const { tools } = await loadExt();
		const created = await tools.TaskCreate.execute("cid", {
			subject: "line1\nline2",
			description: "with\nbreak",
			activeForm: "a\nb",
		});
		// 回显归一后的值:模型读回与 TaskList/TaskGet 单一口径(否则 raw 重发概率高)
		expect((created.content[0] as any).text).toBe("Task #1 created successfully: line1 line2");
		const r = await tools.TaskList.execute("l", {});
		expect((r.content[0] as any).text).toBe("#1 [pending] line1 line2");
		const g = await tools.TaskGet.execute("g", { taskId: "1" });
		expect((g.details as any).task.subject).toBe("line1 line2");
		expect((g.details as any).task.activeForm).toBe("a b");
		expect((g.details as any).task.description).toContain("\n"); // description 多行字段保留原样
	});
	it("TaskUpdate 传 subject 同样归一(diff 按归一口径比较)", async () => {
		const { tools } = await loadExt();
		await tools.TaskCreate.execute("cid", { subject: "a", description: "d" });
		await tools.TaskUpdate.execute("u", { taskId: "1", subject: "b\nc" });
		const g = await tools.TaskGet.execute("g", { taskId: "1" });
		expect((g.details as any).task.subject).toBe("b c");
	});
	it("含空白 run 的 subject 同值重发 → noop(不误报 subject 变更, 不写盘)", async () => {
		const { tools } = await loadExt();
		// 原值含连续空格/换行, 存储归一是 "b c"
		await tools.TaskCreate.execute("cid", { subject: "b\n  c", description: "d" });
		const noop = await tools.TaskUpdate.execute("u", { taskId: "1", subject: "b \t c" });
		expect((noop.details as any).noop).toBe(true);
		expect((noop.details as any).updatedFields).toBeUndefined();
		expect((noop.content[0] as any).text).toMatch(/no fields changed/);
		const g = await tools.TaskGet.execute("g", { taskId: "1" });
		expect((g.details as any).task.subject).toBe("b c");
	});
	it("activeForm 含空白 run 同值重发 → noop", async () => {
		const { tools } = await loadExt();
		await tools.TaskCreate.execute("cid", { subject: "s", description: "d", activeForm: "Run  tests" });
		const noop = await tools.TaskUpdate.execute("u", { taskId: "1", activeForm: "Run\ntests" });
		expect((noop.details as any).noop).toBe(true);
	});
});

describe("HWM(id 不回用) + resetTaskList(新轮 ID 从 1, 口径见 store 头注)", () => {
	beforeEach(() => vi.resetModules());

	it("resetTaskList → createTask 新轮 ID 从 1 重开(HWM 归零)", async () => {
		const { tools } = await loadExt();
		const store = await import("../extensions/lingcode/task/tasks-store.ts");
		await tools.TaskCreate.execute("a", { subject: "旧1", description: "d" });
		await tools.TaskCreate.execute("b", { subject: "旧2", description: "d" });
		await tools.TaskUpdate.execute("u2", { taskId: "2", status: "completed" });
		store.resetTaskList(); // 面板 5s 收起窗走这(单测直接驱动)
		expect(store.listTasks()).toEqual([]);
		const c = await tools.TaskCreate.execute("c", { subject: "新轮", description: "d" });
		expect((c.details as any).taskId).toBe("1");
	});

	it("deleted 同样抬水位(updateTask deleted), 防 ID 复用", async () => {
		const { tools } = await loadExt();
		await tools.TaskCreate.execute("a", { subject: "a", description: "d" });
		await tools.TaskCreate.execute("b", { subject: "b", description: "d" });
		await tools.TaskUpdate.execute("u", { taskId: "2", status: "deleted" });
		const c = await tools.TaskCreate.execute("c", { subject: "c", description: "d" });
		expect((c.details as any).taskId).toBe("3"); // #2 删除占位清但 id 不回用
	});

	it("resetTaskList 后 TaskUpdate 旧 id → Task not found(清轮语义)", async () => {
		const { tools } = await loadExt();
		const store = await import("../extensions/lingcode/task/tasks-store.ts");
		await tools.TaskCreate.execute("a", { subject: "x", description: "d" });
		await tools.TaskUpdate.execute("u1", { taskId: "1", status: "completed" });
		store.resetTaskList();
		const r = await tools.TaskUpdate.execute("u2", { taskId: "1", status: "in_progress" });
		expect((r.content[0] as any).text).toBe("Task not found");
	});

	it("轮内 deleted 抬过的水位, 清轮时一并归零(新轮一律从 1)", async () => {
		const { tools } = await loadExt();
		const store = await import("../extensions/lingcode/task/tasks-store.ts");
		await tools.TaskCreate.execute("a", { subject: "a", description: "d" });
		await tools.TaskCreate.execute("b", { subject: "b", description: "d" });
		await tools.TaskUpdate.execute("u", { taskId: "2", status: "deleted" }); // HWM=2
		store.resetTaskList();
		const c = await tools.TaskCreate.execute("c", { subject: "新轮", description: "d" });
		expect((c.details as any).taskId).toBe("1");
	});

	it("全 completed 无 5s 收起窗(part 非 TUI/未到期)→ store 保留, reopen 不受限", async () => {
		const { tools } = await loadExt();
		await tools.TaskCreate.execute("a", { subject: "x", description: "d" });
		await tools.TaskUpdate.execute("u1", { taskId: "1", status: "completed" });
		const r = await tools.TaskUpdate.execute("u2", { taskId: "1", status: "in_progress" });
		expect((r.content[0] as any).text).toContain("Updated task #1 status");
	});

	it("全部删空 → 手动清轮, 新列表从 1 计数(与 5s 收起窗同口径)", async () => {
		const { tools } = await loadExt();
		await tools.TaskCreate.execute("a", { subject: "a", description: "d" });
		await tools.TaskCreate.execute("b", { subject: "b", description: "d" });
		await tools.TaskCreate.execute("c", { subject: "c", description: "d" });
		await tools.TaskCreate.execute("e", { subject: "e", description: "d" });
		await tools.TaskUpdate.execute("u1", { taskId: "1", status: "deleted" });
		await tools.TaskUpdate.execute("u2", { taskId: "2", status: "deleted" });
		await tools.TaskUpdate.execute("u3", { taskId: "3", status: "deleted" });
		// 单删(还剩 #4)不清: 下一单仍续 #5
		let c = await tools.TaskCreate.execute("c1", { subject: "续", description: "d" });
		expect((c.details as any).taskId).toBe("5");
		await tools.TaskUpdate.execute("u4", { taskId: "4", status: "deleted" });
		await tools.TaskUpdate.execute("u5", { taskId: "5", status: "deleted" });
		// 全删空 → 清轮, 新列表从 1
		c = await tools.TaskCreate.execute("c2", { subject: "新轮", description: "d" });
		expect((c.details as any).taskId).toBe("1");
	});
});

describe("TaskGet — 存在 / 不存在 / blocks-blockedBy", () => {
	beforeEach(() => vi.resetModules());

	it("存在 → 多行渲染", async () => {
		const { tools, id } = await seedTask({ subject: "Sub", description: "Desc" });
		const r = await tools.TaskGet.execute("g", { taskId: id });
		const text = (r.content[0] as any).text;
		expect(text).toContain("Task #1: Sub");
		expect(text).toContain("Status: pending");
		expect(text).toContain("Description: Desc");
	});
	it("不存在 → Task not found", async () => {
		const { tools } = await loadExt();
		const r = await tools.TaskGet.execute("g", { taskId: "999" });
		expect((r.content[0] as any).text).toBe("Task not found");
	});
	it("有依赖 → Blocks / Blocked by 行", async () => {
		const { tools } = await loadExt();
		await tools.TaskCreate.execute("a", { subject: "a", description: "a" });
		await tools.TaskCreate.execute("b", { subject: "b", description: "b" });
		await tools.TaskUpdate.execute("u", { taskId: "1", addBlocks: ["2"] });
		const r1 = await tools.TaskGet.execute("g1", { taskId: "1" });
		expect((r1.content[0] as any).text).toContain("Blocks: #2");
		const r2 = await tools.TaskGet.execute("g2", { taskId: "2" });
		expect((r2.content[0] as any).text).toContain("Blocked by: #1");
	});
});

describe("TaskUpdate — 状态流转 + 字段更新 + deleted + metadata merge/null + completed 不镜像", () => {
	beforeEach(() => vi.resetModules());

	it("状态 pending→in_progress→completed", async () => {
		const { tools, id } = await seedTask({ subject: "a", description: "a" });
		await tools.TaskUpdate.execute("u1", { taskId: id, status: "in_progress" });
		expect((await tools.TaskGet.execute("g1", { taskId: id })).details.task.status).toBe("in_progress");
		await tools.TaskUpdate.execute("u2", { taskId: id, status: "completed" });
		expect((await tools.TaskGet.execute("g2", { taskId: id })).details.task.status).toBe("completed");
	});
	it("字段更新 subject/description/activeForm", async () => {
		const { tools, id } = await seedTask({ subject: "old", description: "od" });
		await tools.TaskUpdate.execute("u", { taskId: id, subject: "new", description: "nd", activeForm: "Doing" });
		const r = (await tools.TaskGet.execute("g", { taskId: id })).details.task;
		expect(r.subject).toBe("new");
		expect(r.description).toBe("nd");
		expect(r.activeForm).toBe("Doing");
	});
	it("status=deleted → 永久删,后续 Get not found", async () => {
		const { tools, id } = await seedTask({ subject: "a", description: "a" });
		const r = await tools.TaskUpdate.execute("u", { taskId: id, status: "deleted" });
		expect((r.content[0] as any).text).toBe("Task #1 deleted");
		expect((await tools.TaskGet.execute("g", { taskId: id })).content[0].text).toBe("Task not found");
	});
	it("metadata merge + null 删 key", async () => {
		const { tools } = await loadExt();
		await tools.TaskCreate.execute("cid", { subject: "a", description: "a", metadata: { k1: "v1" } });
		await tools.TaskUpdate.execute("u1", { taskId: "1", metadata: { k2: "v2" } });
		expect((await tools.TaskGet.execute("g1", { taskId: "1" })).details.task.metadata).toEqual({
			k1: "v1",
			k2: "v2",
		});
		await tools.TaskUpdate.execute("u2", { taskId: "1", metadata: { k1: null } });
		expect((await tools.TaskGet.execute("g2", { taskId: "1" })).details.task.metadata).toEqual({ k2: "v2" });
	});
	it("completed 调用时不镜像 addBlocks(防 completed task 永久 block 依赖)", async () => {
		const { tools } = await loadExt();
		await tools.TaskCreate.execute("a", { subject: "a", description: "a" });
		await tools.TaskCreate.execute("b", { subject: "b", description: "b" });
		await tools.TaskUpdate.execute("u", { taskId: "1", status: "completed", addBlocks: ["2"] });
		expect((await tools.TaskGet.execute("g", { taskId: "2" })).details.task.blockedBy).not.toContain("1");
	});
});

describe("detectCycle — 依赖环检测拒绝", () => {
	beforeEach(() => vi.resetModules());

	it("A→B,B→A 形成环 → update 被拒 + 报 cycle path", async () => {
		const { tools } = await loadExt();
		await tools.TaskCreate.execute("a", { subject: "a", description: "a" });
		await tools.TaskCreate.execute("b", { subject: "b", description: "b" });
		await tools.TaskUpdate.execute("u1", { taskId: "1", addBlocks: ["2"] });
		const cyc = await tools.TaskUpdate.execute("u2", { taskId: "2", addBlocks: ["1"] });
		expect((cyc.content[0] as any).text).toContain("Detected dependency cycle");
		expect((cyc.content[0] as any).text).toContain("#2 -> #1");
		expect((cyc.details as any).error).toContain("cycle");
	});
});

describe("TaskList — 空/非空 + blockedBy 过滤已 completed(无 filter)", () => {
	beforeEach(() => vi.resetModules());

	it("空 → No tasks found", async () => {
		const { tools } = await loadExt();
		const r = await tools.TaskList.execute("l", {});
		expect((r.content[0] as any).text).toBe("No tasks found");
	});
	it("非空 → `#id [status] subject [blocked by #...]`", async () => {
		const { tools } = await loadExt();
		await tools.TaskCreate.execute("a", { subject: "t1", description: "d" });
		const r = await tools.TaskList.execute("l", {});
		expect((r.content[0] as any).text).toContain("#1 [pending] t1");
	});
	it("blockedBy 过滤已 completed 依赖(completed 解锁)", async () => {
		const { tools } = await loadExt();
		await tools.TaskCreate.execute("a", { subject: "blocker", description: "d" });
		await tools.TaskCreate.execute("b", { subject: "blocked", description: "d" });
		await tools.TaskUpdate.execute("u1", { taskId: "2", addBlockedBy: ["1"] });
		await tools.TaskUpdate.execute("u2", { taskId: "1", status: "completed" });
		expect((await tools.TaskGet.execute("g", { taskId: "2" })).details.task.blockedBy).toEqual([]);
	});
});

describe("verification nudge — 中英文 verif subject 过滤,无则触发", () => {
	beforeEach(() => vi.resetModules());

	it("3+ task 全 done 无 verif subject → 第3 completed 附加独立验证提示", async () => {
		const { tools } = await loadExt();
		await tools.TaskCreate.execute("a", { subject: "a", description: "a" });
		await tools.TaskCreate.execute("b", { subject: "b", description: "b" });
		await tools.TaskCreate.execute("c", { subject: "c", description: "c" });
		await tools.TaskUpdate.execute("u1", { taskId: "1", status: "completed" });
		await tools.TaskUpdate.execute("u2", { taskId: "2", status: "completed" });
		const r = await tools.TaskUpdate.execute("u3", { taskId: "3", status: "completed" });
		expect((r.content[0] as any).text).toContain(
			"verify the work independently — if a verification tool is available",
		);
		expect((r.details as any).verificationNudge).toBe(true);
	});
	it("subject 含 '验证'(中文)→ 不触发(修中文盲点)", async () => {
		const { tools } = await loadExt();
		await tools.TaskCreate.execute("a", { subject: "实现", description: "d" });
		await tools.TaskCreate.execute("b", { subject: "实现2", description: "d" });
		await tools.TaskCreate.execute("c", { subject: "验证", description: "d" });
		await tools.TaskUpdate.execute("u1", { taskId: "1", status: "completed" });
		await tools.TaskUpdate.execute("u2", { taskId: "2", status: "completed" });
		const r = await tools.TaskUpdate.execute("u3", { taskId: "3", status: "completed" });
		expect((r.content[0] as any).text).not.toContain("NOTE: You just closed out 3+ tasks");
	});
	it("description 含英文 'verify' → 不触发", async () => {
		const { tools } = await loadExt();
		await tools.TaskCreate.execute("a", { subject: "a", description: "d" });
		await tools.TaskCreate.execute("b", { subject: "b", description: "d" });
		await tools.TaskCreate.execute("c", { subject: "c", description: "verify correctness" });
		await tools.TaskUpdate.execute("u1", { taskId: "1", status: "completed" });
		await tools.TaskUpdate.execute("u2", { taskId: "2", status: "completed" });
		const r = await tools.TaskUpdate.execute("u3", { taskId: "3", status: "completed" });
		expect((r.content[0] as any).text).not.toContain("NOTE: You just closed out 3+ tasks");
	});
});

describe("reconstructState — session_start 扫 toolResult details 回放重建", () => {
	beforeEach(() => vi.resetModules());

	it("branch 含 TaskCreate toolResult → 回放后 TaskList 读到该任务", async () => {
		const branch = [
			{
				type: "message",
				message: {
					role: "toolResult",
					toolName: "TaskCreate",
					details: {
						taskId: "1",
						input: {
							subject: "rec",
							description: "reconstructed",
							status: "pending",
							owner: undefined,
							blocks: [],
							blockedBy: [],
						},
					},
				},
			},
		];
		const { handlers, tools } = await loadExt(branch);
		await handlers.session_start[0]({}, { sessionManager: { getBranch: () => branch } });
		const r = await tools.TaskGet.execute("g", { taskId: "1" });
		expect((r.details as any).task.subject).toBe("rec");
		expect((r.details as any).task.status).toBe("pending");
	});
	it("branch 含 TaskUpdate 状态变更 → 回放后状态反映变更", async () => {
		const branch = [
			{
				type: "message",
				message: {
					role: "toolResult",
					toolName: "TaskCreate",
					details: {
						taskId: "1",
						input: {
							subject: "x",
							description: "y",
							status: "pending",
							owner: undefined,
							blocks: [],
							blockedBy: [],
						},
					},
				},
			},
			{
				type: "message",
				message: {
					role: "toolResult",
					toolName: "TaskUpdate",
					details: { taskId: "1", input: { status: "in_progress" } },
				},
			},
		];
		const { handlers, tools } = await loadExt(branch);
		await handlers.session_start[0]({}, { sessionManager: { getBranch: () => branch } });
		expect((await tools.TaskGet.execute("g", { taskId: "1" })).details.task.status).toBe("in_progress");
	});
	it("旧轮回放保留(无 taskRoundReset entry → 不镜像清轮)→ 旧轮可见/reopen 可达", async () => {
		const base = { owner: undefined, blocks: [], blockedBy: [] };
		const created = (id: string, subject: string) => ({
			type: "message",
			message: {
				role: "toolResult",
				toolName: "TaskCreate",
				details: { taskId: id, input: { subject, description: "d", status: "pending", ...base } },
			},
		});
		const branch = [
			created("1", "a"),
			created("2", "b"),
			{
				type: "message",
				message: {
					role: "toolResult",
					toolName: "TaskUpdate",
					details: { taskId: "2", input: { status: "completed" } },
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
		];
		const { handlers, tools } = await loadExt(branch);
		await handlers.session_start[0]({}, { sessionManager: { getBranch: () => branch } });
		const r = await tools.TaskList.execute("l", {});
		expect((r.content[0] as any).text).toBe("#1 [completed] a\n#2 [completed] b");
		// 恢复后 reopen 不被清表规则吞掉(store 侧收敛点只在新轮 createTask)
		const u = await tools.TaskUpdate.execute("u", { taskId: "1", status: "in_progress" });
		expect((u.content[0] as any).text).toContain("Updated task #1 status");
	});
	it("全 completed 后 reopen 的 TaskUpdate 回放不丢失(恢复态与 live session 一致)", async () => {
		const base = { owner: undefined, blocks: [], blockedBy: [] };
		const emit = (toolName: string, details: unknown) => ({
			type: "message",
			message: { role: "toolResult", toolName, details },
		});
		const branch = [
			emit("TaskCreate", { taskId: "1", input: { subject: "x", description: "d", status: "pending", ...base } }),
			emit("TaskUpdate", { taskId: "1", input: { status: "completed" } }),
			// live 5s hide 窗口内模型 reopen(noop 文案指引 "to resume set in_progress")
			emit("TaskUpdate", { taskId: "1", input: { status: "in_progress" } }),
		];
		const { handlers, tools } = await loadExt(branch);
		await handlers.session_start[0]({}, { sessionManager: { getBranch: () => branch } });
		const r = await tools.TaskGet.execute("g", { taskId: "1" });
		expect((r.details as any).task.status).toBe("in_progress");
	});
	it("回放: 全删空 → 新列表从 1(deleted 记录天然回放, 无需 taskRoundReset entry)", async () => {
		const base = { owner: undefined, blocks: [], blockedBy: [] };
		const emit = (toolName: string, taskDetails: unknown) => ({
			type: "message",
			message: { role: "toolResult", toolName, details: taskDetails },
		});
		const branch = [
			emit("TaskCreate", { taskId: "1", input: { subject: "a", description: "d", status: "pending", ...base } }),
			emit("TaskCreate", { taskId: "2", input: { subject: "b", description: "d", status: "pending", ...base } }),
			emit("TaskUpdate", { taskId: "1", input: { status: "deleted" } }),
			emit("TaskUpdate", { taskId: "2", input: { status: "deleted" } }),
			// live 侧全删空后新开单 id "1"
			emit("TaskCreate", { taskId: "1", input: { subject: "新轮", description: "d", status: "pending", ...base } }),
		];
		const { handlers, tools } = await loadExt(branch);
		await handlers.session_start[0]({}, { sessionManager: { getBranch: () => branch } });
		const r = await tools.TaskList.execute("l", {});
		expect((r.content[0] as any).text).toBe("#1 [pending] 新轮");
		const c = await tools.TaskCreate.execute("c", { subject: "再下一单", description: "d" });
		expect((c.details as any).taskId).toBe("2");
	});
	it("taskRoundReset entry → 回放清轮, 新轮 ID 从 1 重开(恢复态与 live 一致)", async () => {
		const base = { owner: undefined, blocks: [], blockedBy: [] };
		const branch = [
			{
				type: "message",
				message: {
					role: "toolResult",
					toolName: "TaskCreate",
					details: { taskId: "1", input: { subject: "旧轮", description: "d", status: "pending", ...base } },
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
			// live 面板 5s 收起窗落盘的清轮痕迹(CustomEntry 按写入顺序出现在 branch)
			{ type: "custom", customType: "taskRoundReset", data: {} },
			// live 侧清轮后 createTask: HWM 已归零 → 新单 id "1"
			{
				type: "message",
				message: {
					role: "toolResult",
					toolName: "TaskCreate",
					details: { taskId: "1", input: { subject: "新轮", description: "d", status: "pending", ...base } },
				},
			},
		];
		const { handlers, tools } = await loadExt(branch);
		await handlers.session_start[0]({}, { sessionManager: { getBranch: () => branch } });
		const r = await tools.TaskList.execute("l", {});
		const text = (r.content[0] as any).text as string;
		expect(text).toBe("#1 [pending] 新轮");
		// 恢复后继续 createTask: 新轮内续 2, 不撞旧轮
		const c = await tools.TaskCreate.execute("c", { subject: "再下一单", description: "d" });
		expect((c.details as any).taskId).toBe("2");
	});
	it("被拒(环检测)的 TaskUpdate 不参与回放(live 拒绝的循环依赖不物化)", async () => {
		// 每个 create 独立数组(transcript 里每条 details 是独立 JSON, 不共享引用)
		const create = (taskId: string, subject: string) => ({
			taskId,
			input: { subject, description: "d", status: "pending", owner: undefined, blocks: [], blockedBy: [] },
		});
		const emit = (toolName: string, details: unknown) => ({
			type: "message",
			message: { role: "toolResult", toolName, details },
		});
		const branch = [
			emit("TaskCreate", create("1", "a")),
			emit("TaskCreate", create("2", "b")),
			// live 侧 1→2 合法边
			emit("TaskUpdate", { taskId: "1", input: { addBlocks: ["2"] } }),
			// live 侧 2→1 被 detectCycle 拒绝: error 分支仍把原始 input 落进 details
			emit("TaskUpdate", {
				taskId: "2",
				input: { addBlocks: ["1"] },
				error: "Detected dependency cycle: #2 -> #1 -> #2. Update rejected.",
			}),
		];
		const { handlers, tools } = await loadExt(branch);
		await handlers.session_start[0]({}, { sessionManager: { getBranch: () => branch } });
		// 环未物化: 1 只 block 2, 2 不 block 1
		const g1 = (await tools.TaskGet.execute("g1", { taskId: "1" })).details.task;
		const g2 = (await tools.TaskGet.execute("g2", { taskId: "2" })).details.task;
		expect(g1.blocks).toEqual(["2"]);
		expect(g1.blockedBy).toEqual([]); // 环的另一半(2→1)不应存在
		expect(g2.blocks).toEqual([]);
		expect(g2.blockedBy).toEqual(["1"]); // 合法边保留
		const list = (await tools.TaskList.execute("l", {})).content[0].text as string;
		expect(list).not.toContain("blocked by #2");
	});
});

describe("diff + noop — 逐字段 diff,无变化返 noop(不写盘)", () => {
	beforeEach(() => vi.resetModules());

	it("同 status completed 再标 → noop 文本 + details.noop + status 不变(不写盘)", async () => {
		const { tools } = await loadExt();
		await tools.TaskCreate.execute("a", { subject: "x", description: "d" });
		await tools.TaskUpdate.execute("u1", { taskId: "1", status: "completed" });
		const noop = await tools.TaskUpdate.execute("u2", { taskId: "1", status: "completed" });
		expect((noop.content[0] as any).text).toMatch(/already completed/);
		expect((noop.details as any).noop).toBe(true);
		expect((noop.details as any).status).toBe("completed");
		expect((noop.details as any).reMarkCount).toBe(1);
		// 不写盘:state 未变
		expect((await tools.TaskGet.execute("g", { taskId: "1" })).details.task.status).toBe("completed");
	});
	it("subject 相同且无其他变化 → noop(updatedFields 空,不写盘)", async () => {
		const { tools } = await loadExt();
		await tools.TaskCreate.execute("a", { subject: "same", description: "d" });
		const noop = await tools.TaskUpdate.execute("u", { taskId: "1", subject: "same" });
		expect((noop.details as any).noop).toBe(true);
		expect((noop.content[0] as any).text).toMatch(/no fields changed/);
	});
	it("subject 不同 → 进 updates + updatedFields=[subject](非 noop)", async () => {
		const { tools } = await loadExt();
		await tools.TaskCreate.execute("a", { subject: "old", description: "d" });
		const r = await tools.TaskUpdate.execute("u", { taskId: "1", subject: "new" });
		expect((r.content[0] as any).text).toContain("Updated task #1 subject");
		expect((r.details as any).updatedFields).toEqual(["subject"]);
		expect((r.details as any).statusChange).toBeUndefined();
		expect((await tools.TaskGet.execute("g", { taskId: "1" })).details.task.subject).toBe("new");
	});
	it("statusChange 记录 from→to(pending→in_progress)", async () => {
		const { tools, id } = await seedTask({ subject: "a", description: "a" });
		const r = await tools.TaskUpdate.execute("u", { taskId: id, status: "in_progress" });
		expect((r.details as any).statusChange).toEqual({ from: "pending", to: "in_progress" });
	});
	it("重复 noop reMarkCount 累计(同 task 同 status 连调,3 次触发告警阈值)", async () => {
		const { tools } = await loadExt();
		await tools.TaskCreate.execute("a", { subject: "x", description: "d" });
		await tools.TaskUpdate.execute("u1", { taskId: "1", status: "completed" }); // pending→completed 真变化(apply,不计数)
		await tools.TaskUpdate.execute("u2", { taskId: "1", status: "completed" }); // noop count=1
		await tools.TaskUpdate.execute("u3", { taskId: "1", status: "completed" }); // noop count=2
		const fourth = await tools.TaskUpdate.execute("u4", { taskId: "1", status: "completed" }); // noop count=3(触发告警阈值)
		expect((fourth.details as any).reMarkCount).toBe(3);
	});
});

describe("nudge 去重 — 本轮只 nudge 一次(避免反复标 completed 产生噪音)", () => {
	beforeEach(() => vi.resetModules());

	it("3+ 全 done 触发 nudge 一次,后续新 task completed 不再 nudge", async () => {
		const { tools } = await loadExt();
		await tools.TaskCreate.execute("a", { subject: "a", description: "a" });
		await tools.TaskCreate.execute("b", { subject: "b", description: "b" });
		await tools.TaskCreate.execute("c", { subject: "c", description: "c" });
		await tools.TaskUpdate.execute("u1", { taskId: "1", status: "completed" });
		await tools.TaskUpdate.execute("u2", { taskId: "2", status: "completed" });
		const r3 = await tools.TaskUpdate.execute("u3", { taskId: "3", status: "completed" });
		expect((r3.details as any).verificationNudge).toBe(true);
		// 建第 4 task 并 complete → all done 但 nudgedOnce 已 true → 不再 nudge
		await tools.TaskCreate.execute("d", { subject: "d", description: "d" });
		const r4 = await tools.TaskUpdate.execute("u4", { taskId: "4", status: "completed" });
		expect((r4.content[0] as any).text).not.toContain("spawn the verification subagent");
		expect((r4.details as any).verificationNudge).toBeUndefined();
	});
});

describe("per-round 计数 — 清轮后 nudge/reMark 复位(session ≠ round)", () => {
	beforeEach(() => vi.resetModules());
	afterEach(() => vi.useRealTimers());

	/** 驱动 tool_result 4 个 handler(生命周期 timer 在这里武装)。 */
	const fireToolResult = (handlers: Record<string, Array<(e: any, ctx?: any) => any>>, toolName: string) => {
		for (const h of handlers.tool_result) h({ toolName }, undefined);
	};

	/** 建 3 单并全部 completed;返回最后一次 TaskUpdate 结果。 */
	const completeThree = async (tools: Record<string, any>) => {
		for (const s of ["a", "b", "c"]) await tools.TaskCreate.execute("c", { subject: s, description: s });
		await tools.TaskUpdate.execute("u1", { taskId: "1", status: "completed" });
		await tools.TaskUpdate.execute("u2", { taskId: "2", status: "completed" });
		return tools.TaskUpdate.execute("u3", { taskId: "3", status: "completed" });
	};

	it("轮 1 nudge 后 5s 清轮, 轮 2 全完成 → 再次 nudge(不按 session 一次性)", async () => {
		vi.useFakeTimers();
		const { handlers, tools } = await loadExt();
		const r1 = await completeThree(tools);
		expect((r1.details as any).verificationNudge).toBe(true);
		fireToolResult(handlers, "TaskUpdate");
		await vi.advanceTimersByTimeAsync(5000); // 轮 1 清(hwm/计数复位点)
		expect((await tools.TaskList.execute("l", {})).content[0].text).toBe("No tasks found");
		// 轮 2:id 从 1 重开, 再次全完成
		const r2 = await completeThree(tools);
		expect((r2.details as any).verificationNudge).toBe(true);
	});

	it("reMarkCount 不跨轮继承: 轮 2 的 #1:completed 从 1 计数, 不提前触发 WARN", async () => {
		vi.useFakeTimers();
		const { handlers, tools } = await loadExt();
		await tools.TaskCreate.execute("c", { subject: "a", description: "a" });
		await tools.TaskUpdate.execute("u1", { taskId: "1", status: "completed" });
		await tools.TaskUpdate.execute("u2", { taskId: "1", status: "completed" }); // noop #1
		const r2 = await tools.TaskUpdate.execute("u3", { taskId: "1", status: "completed" }); // noop #2
		expect((r2.details as any).reMarkCount).toBe(2);
		fireToolResult(handlers, "TaskUpdate");
		await vi.advanceTimersByTimeAsync(5000); // 清轮(resetTaskList → 轮代数 +1)
		await tools.TaskCreate.execute("c2", { subject: "b", description: "b" });
		await tools.TaskUpdate.execute("v1", { taskId: "1", status: "completed" });
		const v2 = await tools.TaskUpdate.execute("v2", { taskId: "1", status: "completed" }); // noop:计数从 1 起
		expect((v2.details as any).reMarkCount).toBe(1);
	});
});

describe("周期 reminder(pi.on context;默认开 + env off 关 + 10/10 节流;system role+持久化不删除)", () => {
	beforeEach(() => vi.resetModules());
	afterEach(() => delete process.env.LINGCODE_TASK_REMINDER);

	it("LINGCODE_TASK_REMINDER=off → context hook 直接 return undefined(不注入)", async () => {
		process.env.LINGCODE_TASK_REMINDER = "off";
		const { handlers, appendEntries, sentSystemMessages } = await loadExt();
		const r = await handlers.context[0]({
			messages: Array.from({ length: 11 }, () => ({ role: "assistant", content: [] })),
		});
		expect(r).toBeUndefined();
		expect(appendEntries.length).toBe(0);
		expect(sentSystemMessages.length).toBe(0);
	});

	it("默认开 + 有 task + 11 助手 turn 无 Task tool → sendSystemMessage 持久化(preamble + task 列表)", async () => {
		delete process.env.LINGCODE_TASK_REMINDER;
		const { tools, handlers, sentSystemMessages } = await loadExt();
		await tools.TaskCreate.execute("a", { subject: "Run tests", description: "d" });
		const r = await handlers.context[0]({
			messages: Array.from({ length: 11 }, () => ({ role: "assistant", content: [] })),
		});
		expect(r).toBeUndefined();
		expect(sentSystemMessages.length).toBe(1);
		const text = sentSystemMessages[0].content;
		expect(text).toContain("The task tools haven't been used recently");
		expect(text).toContain("If you're working on tasks");
		expect(text).toContain("Here are the existing tasks:");
		expect(text).toContain("#1. [pending] Run tests");
	});

	it("节流:距上次 Task 仅 1 助手 turn(sinceWrite=1 <10)→ 不注入", async () => {
		delete process.env.LINGCODE_TASK_REMINDER;
		const { tools, handlers, appendEntries, sentSystemMessages } = await loadExt();
		await tools.TaskCreate.execute("a", { subject: "x", description: "d" });
		const r = await handlers.context[0]({ messages: [{ role: "assistant", content: [] }] });
		expect(r).toBeUndefined();
		expect(appendEntries.length).toBe(0);
		expect(sentSystemMessages.length).toBe(0);
	});

	it("空 task 列表(11 turn)→ 仍注入 preamble,但不附 'existing tasks'", async () => {
		delete process.env.LINGCODE_TASK_REMINDER;
		const { handlers, sentSystemMessages } = await loadExt();
		const r = await handlers.context[0]({
			messages: Array.from({ length: 11 }, () => ({ role: "assistant", content: [] })),
		});
		expect(r).toBeUndefined();
		expect(sentSystemMessages.length).toBe(1);
		const text = sentSystemMessages[0].content;
		expect(text).toContain("The task tools haven't been used recently");
		expect(text).not.toContain("Here are the existing tasks:");
	});
});
