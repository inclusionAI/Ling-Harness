/** subagent 通知机制单测(状态投影式通知)。
 *
 * 状态机语义(设计不变量,全部经 fake pi 钩子链驱动,不建真子会话):
 * - 投影: 通知 = tasks 里「terminal && !deliveredAt && !consumedAt」的实时查询,三个注入点
 *   (turn_end busy 主路径 / agent_settled 死区 / session_start 重建残留 nextTurn)合批单条投递;
 * - deliveredAt 仅在通知 message_end(真正进入会话上下文)时置位 —— 未注入(队列被清/失败)
 *   则下一注入点自愈重投,任何通道都不在投放点盲盖(aborted settle
 *   改投 nextTurn,消息随下一 run 的 starting messages drain 并自然 message_end);
 * - aborted settle / run 末轮 error 的 settle 不唤起会话(nextTurn 静默停放);
 * - consumedAt 双通道(MessageAgent 全文回读 / 模型 Read output 文件)置位后不再投;
 *   失败 Read(isError)不算消费;路径按 shell cwd/~ 归一,内容不做占位扫描;
 * - 批上限 16K 字符/32 先到先停,余量下一注入点接力;
 * - error/aborted 轮不投(dying run 无消费价值);
 * - 置终态即同步 finalize: shutdown/timeout/TaskStop 前置登记,占位符窗口关闭;
 * - 状态登记分两层: subagentTaskOutcome 全量终态 + subagentTaskDelta 时间戳,
 *   reconstruct 按字段合并 fold。
 *
 * 基建: fake pi 手法抄 subagent-no-verification.test.ts
 * 的最小面强转;tasks 注册表经 session_start reconstructState 从假 CustomEntry branch 填充
 * (绕过需要真子会话的 Agent execute);running 任务注册表直注经 __registryForTests。 */
import { existsSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTaskNotification } from "../extensions/lingcode/subagent/tasks.ts";

function makeFakePi() {
	const handlers: Record<string, Array<(e: any, ctx?: any) => any>> = {};
	const sent: Array<{ msg: any; opts: any }> = [];
	const appended: Array<{ customType: string; data: any }> = [];
	const tools: any[] = [];
	const messageRenderers: Record<string, any> = {};
	const commands: Record<string, any> = {};
	const shortcuts: Record<string, any> = {};
	const pi: any = {
		on: (evt: string, h: any) => {
			if (!handlers[evt]) handlers[evt] = [];
			handlers[evt].push(h);
		},
		getAllTools: () => [{ name: "Agent" }],
		registerTool: (t: any) => tools.push(t),
		sendMessage: (msg: any, opts: any) => {
			sent.push({ msg, opts });
		},
		appendEntry: (customType: string, data: any) => {
			appended.push({ customType, data });
		},
		registerMessageRenderer: (customType: string, renderer: any) => {
			messageRenderers[customType] = renderer;
		},
		registerCommand: (name: string, options: any) => {
			commands[name] = options;
		},
		registerShortcut: (shortcut: string, options: any) => {
			shortcuts[shortcut] = options;
		},
	};
	return {
		pi: pi as unknown as ExtensionAPI,
		handlers,
		sent,
		appended,
		tools,
		messageRenderers,
		commands,
		shortcuts,
	};
}

const entryId = () => `entry-${Math.random().toString(36).slice(2, 8)}`;

/** outcome/delta entry → SessionEntry 形状(reconstructState 扫 getBranch)。 */
const outcomeEntry = (data: Record<string, unknown>) => ({
	type: "custom",
	customType: "subagentTaskOutcome",
	id: entryId(),
	parentId: null,
	timestamp: 0,
	data,
});
const deltaEntry = (data: Record<string, unknown>) => ({
	type: "custom",
	customType: "subagentTaskDelta",
	id: entryId(),
	parentId: null,
	timestamp: 0,
	data,
});

const taskData = (over: Partial<Record<string, unknown>> & { id: string }) => ({
	status: "completed",
	description: "review the thing",
	agentName: "Explore",
	startedAt: 1,
	turnLimit: 10,
	durationMs: 5000,
	result: "final report text",
	errorMessage: undefined,
	deliveredAt: undefined,
	consumedAt: undefined,
	endedAt: 123,
	outputPath: "/tmp/sessions/subagent-x.output",
	...over,
});

async function loadExtension() {
	vi.resetModules();
	(globalThis as any)[Symbol.for("lingcode.subagent.depth")] = 0;
	const env = makeFakePi();
	vi.stubEnv("HOME", "/tmp/subagent-test-home");
	vi.stubEnv("LINGCODE_CODING_AGENT_DIR", "/tmp/subagent-test-home/.lingcode");
	const mod = await import("../extensions/lingcode/subagent/index.ts");
	mod.default(env.pi);
	const { __registryForTests } = mod as typeof mod & {
		__registryForTests: { tasks?: Map<string, any> };
	};
	/** branch 可混排 outcome(全量)/delta(时间戳)/其他 entry;sessionFile 可选(供清扫测试)。 */
	const reconstruct = (branch: Array<Record<string, unknown>>, sessionFile?: string) => {
		for (const h of env.handlers.session_start ?? []) {
			h(
				{},
				{
					sessionManager: { getBranch: () => branch, getSessionFile: sessionFile ? () => sessionFile : undefined },
				},
			);
		}
	};
	return { ...env, reconstruct, registry: __registryForTests };
}

const turnEndStop = (h: Record<string, Array<(e: any) => any>>) => {
	for (const handler of h.turn_end ?? []) handler({ type: "turn_end", message: { stopReason: "stop" } });
};
const turnEndAborted = (h: Record<string, Array<(e: any) => any>>) => {
	for (const handler of h.turn_end ?? []) handler({ type: "turn_end", message: { stopReason: "aborted" } });
};
const agentSettled = (h: Record<string, Array<(e: any, ctx?: any) => any>>, aborted: boolean, ctx?: any) => {
	for (const handler of h.agent_settled ?? []) handler({ type: "agent_settled", aborted }, ctx);
};
const injectNotification = (h: Record<string, Array<(e: any) => any>>, taskIds: string[]) => {
	for (const handler of h.message_end ?? []) {
		handler({
			type: "message_end",
			message: { role: "custom", customType: "taskNotification", details: { taskIds } },
		});
	}
};
const fireRead = (
	h: Record<string, Array<(e: any, ctx?: any) => any>>,
	filePath: string,
	opts: { isError?: boolean; text?: string; shellCwd?: string } = {},
) => {
	for (const handler of h.tool_result ?? []) {
		handler(
			{
				type: "tool_result",
				toolName: "Read",
				input: { file_path: filePath },
				content: [{ type: "text", text: opts.text ?? "(file body)" }],
				isError: opts.isError ?? false,
			},
			opts.shellCwd === undefined ? undefined : { shellCwd: opts.shellCwd },
		);
	}
};

beforeEach(() => {
	vi.unstubAllEnvs();
});
afterEach(() => {
	vi.unstubAllEnvs();
});

describe("buildTaskNotification 指针化(tasks.ts 纯函数)", () => {
	it("payload 携带 output_file 路径,result 预览的截断尾注指向 Read", async () => {
		const long = `${"x".repeat(5000)}TAIL`;
		const text = buildTaskNotification({
			id: "subagent-1",
			status: "completed",
			description: "desc",
			agentName: "Explore",
			startedAt: 0,
			turnLimit: 10,
			durationMs: 5100,
			result: long,
			outputPath: "/tmp/s/subagent-1.output",
		});
		expect(text).toContain("<output_file>/tmp/s/subagent-1.output</output_file>");
		expect(text).toContain("read the <output_file> for the full report");
		expect(text).not.toContain("TAIL"); // 5000 字符的正文尾部绝不该出现在通知里
		expect(text.length).toBeLessThan(1500); // 单任务通知 <1KB 级
	});

	it("无 outputPath 时: 不含 output_file 行,截断尾注改指 MessageAgent", async () => {
		const long = `${"x".repeat(5000)}TAIL`;
		const text = buildTaskNotification({
			id: "subagent-2",
			status: "completed",
			description: "d",
			agentName: "Explore",
			startedAt: 0,
			turnLimit: 10,
			result: long,
		});
		expect(text).not.toContain("<output_file>");
		expect(text).toContain("call MessageAgent with the task_id for the full result");
		// 不截断的短结果无尾注(全文已在通知里)
		const short = buildTaskNotification({
			id: "subagent-3",
			status: "completed",
			description: "d",
			agentName: "Explore",
			startedAt: 0,
			turnLimit: 10,
			result: "ok short",
		});
		expect(short).toContain("ok short");
		expect(short).not.toContain("chars omitted");
	});

	it("超长 description 也被 512 截断(专用中性尾注,不指 MessageAgent 通道)", async () => {
		const text = buildTaskNotification({
			id: "subagent-4",
			status: "completed",
			description: `${"d".repeat(10000)}`,
			agentName: "Explore",
			startedAt: 0,
			turnLimit: 10,
			result: "ok",
		});
		expect(text).not.toContain(`${"d".repeat(600)}`); // description 不超 512+尾注
		expect(text).toContain("[description truncated:");
		// description 的截断尾注是中性文案,不再把模型指向 MessageAgent(它回的是 result)。
		expect(text).not.toContain("MessageAgent with the task_id for the full result");
		expect(text.length).toBeLessThan(1000);
	});
});

describe("通知投影状态机(经钩子链驱动)", () => {
	it("turn_end 合批单条投递;message_end 置 delivered(delta);之后零投递", async () => {
		const env = await loadExtension();
		env.reconstruct([
			outcomeEntry(taskData({ id: "t1" })),
			outcomeEntry(taskData({ id: "t2" })),
			outcomeEntry(taskData({ id: "t3" })),
		]);
		expect(env.sent).toHaveLength(1); // reconstruct 残留走 nextTurn
		expect(env.sent[0].opts.deliverAs).toBe("nextTurn");

		env.sent.length = 0;
		turnEndStop(env.handlers); // nextTurn 消息未 message_end(commit 前) → 仍投 steer(自愈)
		expect(env.sent).toHaveLength(1);
		expect(env.sent[0].opts).toEqual({ deliverAs: "steer" });
		const taskIds = env.sent[0].msg.details.taskIds;
		expect(taskIds).toHaveLength(3);

		injectNotification(env.handlers, taskIds); // → delivered 走 delta entry
		expect(env.appended.filter((a) => a.customType === "subagentTaskDelta")).toHaveLength(3);
		turnEndStop(env.handlers);
		expect(env.sent).toHaveLength(1); // 已注入 → 停
	});

	it("重建 fold: delta 的 deliveredAt/consumedAt 覆盖 outcome 全量快照", async () => {
		const env = await loadExtension();
		env.reconstruct([
			outcomeEntry(taskData({ id: "t1" })),
			deltaEntry({ id: "t1", deliveredAt: 500 }),
			outcomeEntry(taskData({ id: "t2" })),
			deltaEntry({ id: "t2", consumedAt: 600 }),
			outcomeEntry(taskData({ id: "t3" })),
			deltaEntry({ id: "t3", deliveredAt: 700 }),
			deltaEntry({ id: "t3", consumedAt: 800 }),
			// 同 id 的多条 delta 合并(append-only 的最后写入反超 earlier)
			outcomeEntry(taskData({ id: "t4", consumedAt: 1 })),
			deltaEntry({ id: "t4" }),
		]);
		// t1 delivered → 不投;t2 consumed → 不投;t3 两者 → 不投;t4 无 delta、outcome 自带 consumed 1 → 不投
		expect(env.sent).toHaveLength(0);
		expect((env.registry.tasks as Map<string, any>).size).toBe(4);
		expect((env.registry.tasks as Map<string, any>).get("t4")?.result).toBe("final report text");
	});

	it("未 message_end(队列被清/Esc)→ 下一 turn_end 自愈重投;注入后停", async () => {
		const env = await loadExtension();
		env.reconstruct([
			outcomeEntry(taskData({ id: "t1" })),
			outcomeEntry(taskData({ id: "t2" })),
			outcomeEntry(taskData({ id: "t3" })),
		]);
		env.sent.length = 0; // 清掉 reconstruct 的 nextTurn 投递,模拟消息被清
		turnEndStop(env.handlers);
		expect(env.sent).toHaveLength(1);

		turnEndStop(env.handlers); // 未注入,再投(重投幂等保护=at-least-once)
		expect(env.sent).toHaveLength(2);

		injectNotification(env.handlers, ["t1", "t2", "t3"]);
		turnEndStop(env.handlers);
		expect(env.sent).toHaveLength(2); // 已注入 → 停
	});

	it("MessageAgent finished 分支置 consumedAt(delta) → 通知不再投", async () => {
		const env = await loadExtension();
		env.reconstruct([outcomeEntry(taskData({ id: "t1" }))]);
		env.sent.length = 0;
		const messageAgent = env.tools.find((t: any) => t.name === "MessageAgent");
		expect(messageAgent).toBeTruthy();
		const res = await messageAgent.execute("c1", { task_id: "t1", message: "anything" });
		expect(res.isError).toBeFalsy();
		expect(String(res.content[0].text)).toContain("final report text");
		const delta = env.appended.find((a) => a.customType === "subagentTaskDelta");
		expect(delta?.data.consumedAt).toBeGreaterThan(0);
		turnEndStop(env.handlers);
		expect(env.sent).toHaveLength(0); // consumed → 投影空
	});

	it("Read 判定: 命中 output 文件才置 consumed;失败读/其它文件不算;相对路径与 ~ 写法按 shell cwd 归一", async () => {
		const env = await loadExtension();
		env.reconstruct([outcomeEntry(taskData({ id: "t1", outputPath: "/tmp/s/subagent-1.output" }))]);
		env.sent.length = 0;

		// 其它文件: 不置
		fireRead(env.handlers, "/tmp/s/other.txt");
		// 失败读(isError): 不置
		fireRead(env.handlers, "/tmp/s/subagent-1.output", { isError: true });
		turnEndStop(env.handlers);
		expect(env.sent).toHaveLength(1); // 任何一条上面都没置 consumed → 仍投

		env.sent.length = 0;
		// 相对路径按 live shell cwd 解析(Bash cd 后的模型写法)。
		fireRead(env.handlers, "subagent-1.output", { shellCwd: "/tmp/s" });
		turnEndStop(env.handlers);
		expect(env.sent).toHaveLength(0); // 命中 → consumed
	});

	it("Read 的 ~ 前缀写法经家目录展开后命中(loadExtension stub HOME)", async () => {
		const env = await loadExtension();
		env.reconstruct([
			outcomeEntry(
				taskData({ id: "t1", outputPath: "/tmp/subagent-test-home/.lingcode/sessions/subagent-1.output" }),
			),
		]);
		env.sent.length = 0;
		fireRead(env.handlers, "~/.lingcode/sessions/subagent-1.output");
		turnEndStop(env.handlers);
		expect(env.sent).toHaveLength(0); // 展开后命中 → consumed
	});

	it("Read 的 result 文本字面含 '(still running)' 不再误阻断消费(占位内容扫描已删)", async () => {
		const env = await loadExtension();
		// completed 任务的 result 本身含该短语(状态报告类任务的正常文案)。
		env.reconstruct([
			outcomeEntry(
				taskData({
					id: "t1",
					outputPath: "/tmp/s/subagent-1.output",
					result: "status: the worker is (still running) as of noon",
				}),
			),
		]);
		env.sent.length = 0;
		fireRead(env.handlers, "/tmp/s/subagent-1.output", { text: "status: the worker is (still running) as of noon" });
		turnEndStop(env.handlers);
		expect(env.sent).toHaveLength(0); // 内容无关判定: 路径命中即消费
	});

	it("agent_settled 正常结束补投 followUp+triggerTurn;aborted 改投 nextTurn 且不盲盖 delivered", async () => {
		const a = await loadExtension();
		a.reconstruct([outcomeEntry(taskData({ id: "t1" }))]);
		a.sent.length = 0;
		agentSettled(a.handlers, false);
		expect(a.sent).toHaveLength(1);
		expect(a.sent[0].opts).toEqual({ deliverAs: "followUp", triggerTurn: true });
		// 正常 settle 后通道闸重置,后续注入点恢复 steer 投递
		a.sent.length = 0;
		turnEndStop(a.handlers);
		expect(a.sent[0].opts).toEqual({ deliverAs: "steer" });

		const b = await loadExtension();
		b.reconstruct([outcomeEntry(taskData({ id: "t1" }))]);
		b.sent.length = 0;
		agentSettled(b.handlers, true);
		expect(b.sent).toHaveLength(1);
		// nextTurn 静默停放(不唤醒、不 steer 直入 transcript);deliveredAt 不在投放点
		// 盲盖——fire-and-forget send 异步失败/丢失由下一注入点自愈重投。
		expect(b.sent[0].opts).toEqual({ deliverAs: "nextTurn" });
		expect(b.appended.find((x) => x.customType === "subagentTaskDelta")).toBeUndefined();
		b.sent.length = 0;
		turnEndStop(b.handlers);
		expect(b.sent).toHaveLength(1); // 未 message_end → 自愈重投(at-least-once)
		injectNotification(b.handlers, ["t1"]); // nextTurn drain 后的 message_end
		turnEndStop(b.handlers);
		expect(b.sent).toHaveLength(1); // 已闭环 → 停
	});

	it("run 末轮 stopReason=error 的 settle 不自动唤起 —— nextTurn 停放,不 triggerTurn", async () => {
		const env = await loadExtension();
		env.reconstruct([outcomeEntry(taskData({ id: "t1" }))]);
		env.sent.length = 0;
		// branch 里末条 assistant stopReason=error(扩展层 agent_settled 事件不带 stopReason,
		// 扩展自查 timeline —— 与 core _runEndSignal 同源读法)。
		const ctx = {
			sessionManager: {
				getBranch: () => [{ type: "message", message: { role: "assistant", stopReason: "error" } }],
			},
		};
		agentSettled(env.handlers, false, ctx);
		expect(env.sent).toHaveLength(1);
		expect(env.sent[0].opts).toEqual({ deliverAs: "nextTurn" }); // 不是 followUp+triggerTurn
	});

	it("reconstruct 清扫会话目录超期 .output(注册表仍引用的保留;新文件保留)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "subagent-notify-sweep-"));
		const stale = join(dir, "subagent-old.output");
		const fresh = join(dir, "subagent-new.output");
		const live = join(dir, "subagent-live.output");
		writeFileSync(stale, "old");
		writeFileSync(fresh, "new");
		writeFileSync(live, "live");
		const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000); // 默认 TTL 30 天
		utimesSync(stale, old, old);

		const env = await loadExtension();
		env.reconstruct([outcomeEntry(taskData({ id: "t-live", outputPath: live }))], join(dir, "parent-session.jsonl"));
		expect(existsSync(stale)).toBe(false); // 超 30 天 → 清
		expect(existsSync(fresh)).toBe(true); // 未超期 → 留
		expect(existsSync(live)).toBe(true); // 本会话注册表引用 → 留
	});

	it("error/aborted 轮的 turn_end 不投;正常轮接力", async () => {
		const env = await loadExtension();
		env.reconstruct([outcomeEntry(taskData({ id: "t1" }))]);
		env.sent.length = 0;
		turnEndAborted(env.handlers);
		expect(env.sent).toHaveLength(0);
		turnEndStop(env.handlers);
		expect(env.sent).toHaveLength(1);
	});

	it("批上限 32: 40 终态任务分 32+8 两批接力", async () => {
		const env = await loadExtension();
		const datas = Array.from({ length: 40 }, (_, i) => outcomeEntry(taskData({ id: `t${i}` })));
		env.reconstruct(datas);
		env.sent.length = 0;

		turnEndStop(env.handlers);
		expect(env.sent).toHaveLength(1);
		expect(env.sent[0].msg.content).toHaveLength(32);
		expect(env.sent[0].msg.details.taskIds).toHaveLength(32);

		injectNotification(env.handlers, env.sent[0].msg.details.taskIds);
		turnEndStop(env.handlers);
		expect(env.sent).toHaveLength(2);
		expect(env.sent[1].msg.details.taskIds).toHaveLength(8);
	});

	it("注册表淘汰分层: tier0/tier1 优先;欠送者永不淘汰", async () => {
		const env = await loadExtension();
		// 200 上限内塞满: 1 个"已投+已消费"最老 + 1 个欠送次老 + 199 个双层填充。
		const settledOld = "t-settled-old"; // startedAt 1(最老)且全消化
		const pendingOld = "t-pending-old"; // startedAt 2 全欠送
		const branch: Array<Record<string, unknown>> = [
			outcomeEntry(taskData({ id: settledOld, startedAt: 1, deliveredAt: 10, consumedAt: 11 })),
			outcomeEntry(taskData({ id: pendingOld, startedAt: 2 })),
		];
		for (let i = 0; i < 199; i++) {
			branch.push(
				outcomeEntry(
					taskData({ id: `fill-${i}`, startedAt: 100 + i, deliveredAt: 1000 + i, consumedAt: 2000 + i }),
				),
			);
		}
		env.reconstruct(branch);
		const tasks = env.registry.tasks as Map<string, any>;
		expect(tasks.size).toBeLessThanOrEqual(200);
		// 最老的 tier0 老任务被裁;pending 老任务仍在(欠送不静默吞)。
		expect(tasks.has(settledOld)).toBe(false);
		expect(tasks.has(pendingOld)).toBe(true);
		// 欠送者仍在投影里
		expect(env.sent[0].msg.details.taskIds).toContain(pendingOld);
	});

	it("全欠送堆积超上限一个不裁;已投未消费走 tier1;已消费未投走 tier2", async () => {
		// ① 201 个全欠送(terminal !d && !c) → 无任何 tier 可裁,size 保留(暂态超限,
		//    由注入点每轮 32/批投递消化、delivered 后进 tier1 回收)。
		const a = await loadExtension();
		a.reconstruct(Array.from({ length: 201 }, (_, i) => outcomeEntry(taskData({ id: `q-${i}`, startedAt: i }))));
		expect((a.registry.tasks as Map<string, any>).size).toBe(201);

		// ② 超限含"已投未消费"(tier1 可裁): 最老的已投者被裁,欠送者幸存。
		const b = await loadExtension();
		const bBranch: Array<Record<string, unknown>> = [
			outcomeEntry(taskData({ id: "d-old", startedAt: 1, deliveredAt: 10 })), // 已投未消费
			outcomeEntry(taskData({ id: "pending-young", startedAt: 2 })), // 欠送
		];
		for (let i = 0; i < 199; i++) {
			bBranch.push(outcomeEntry(taskData({ id: `d-${i}`, startedAt: 100 + i, deliveredAt: 1000 + i })));
		}
		b.reconstruct(bBranch);
		expect((b.registry.tasks as Map<string, any>).has("d-old")).toBe(false);
		expect((b.registry.tasks as Map<string, any>).has("pending-young")).toBe(true);

		// ③ 超限且全部"已消费未投"(tier2 可裁)——MessageAgent 看过、通知没投,
		//    不再需要投,可回收。
		const c = await loadExtension();
		c.reconstruct(
			Array.from({ length: 201 }, (_, i) =>
				outcomeEntry(taskData({ id: `c-${i}`, startedAt: i, consumedAt: i + 10 })),
			),
		);
		expect((c.registry.tasks as Map<string, any>).size).toBe(200);
	});

	it("session_shutdown kill 收口: 置 killed + 当场登记 + abort,新会话重建不静默", async () => {
		const env = await loadExtension();
		// 经测试挂点注入 running 任务(正常流建不出该快照需要真子会话)。
		let abortCalls = 0;
		const fakeSession = {
			abort: () => {
				abortCalls++;
			},
			messages: [
				{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "MID-STREAM PARTIAL WORK" }] },
			],
		};
		(env.registry.tasks as Map<string, any>).set("t-live", {
			id: "t-live",
			session: fakeSession,
			status: "running",
			description: "live probe",
			agentName: "Explore",
			startedAt: Date.now() - 1000,
			turnLimit: 10,
			outputPath: "/tmp/s/t-live.output",
		});
		for (const h of env.handlers.session_shutdown ?? []) h({ type: "session_shutdown", reason: "new" });
		const killed = (env.registry.tasks as Map<string, any>).get("t-live");
		expect(killed.status).toBe("killed");
		expect(killed.errorMessage).toBe("session shutdown");
		expect(abortCalls).toBe(1);
		// 前置采集(capturePartialOutput): 已提交的流中文本进 result 与登记 entry;
		// 中流未提交版(空的 state.messages)由迟到 finally 的 else 分支重写(产品路径,
		// 单测基建不可达——见注释)。
		expect(killed.result).toContain("MID-STREAM PARTIAL WORK");
		const outcome = env.appended.find((a) => a.customType === "subagentTaskOutcome");
		expect(outcome?.data).toMatchObject({ id: "t-live", status: "killed" });
		expect(outcome?.data.result).toContain("MID-STREAM PARTIAL WORK");
		// kill 分支不再进入通知压制(历史缺陷):杀完后新会话重建照常投递。
		env.reconstruct([outcomeEntry(taskData({ id: "t2" }))]);
		expect(env.sent.some((s) => s.msg?.customType === "taskNotification")).toBe(true);
	});

	it("指示displayText: 所有投递 display:true 且 content 为多 text part", async () => {
		const env = await loadExtension();
		env.reconstruct([outcomeEntry(taskData({ id: "t1" })), outcomeEntry(taskData({ id: "t2" }))]);
		env.sent.length = 0;
		turnEndStop(env.handlers);
		const msg = env.sent[0].msg;
		expect(msg.customType).toBe("taskNotification");
		expect(msg.display).toBe(true);
		for (const part of msg.content) {
			expect(part.type).toBe("text");
			expect(part.text).toContain("<task_id>");
		}
	});
});
