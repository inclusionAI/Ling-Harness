// bg-shell(Bash 后台执行 + 完成通知)单测: 契约见
// extensions/lingcode/bg-shell/index.ts 头注。
// 形态: 假 pi(逐事件/工具注册捕获)+ 真 bridge 注册表 + 真 createBashTool 执行管线,
// 后台子进程真实 spawn(短命令, POSIX)。
import { chmodSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import bgShell from "../extensions/lingcode/bg-shell/index.ts";
// bridge reset/register 走 src 相对路径(测试隔离用, 不在包公开面);session 槽注册走
// registerBgShellBridgeForSession(loader 对扩展的等价行为, 双注册形态)。
import {
	_resetBgShellBridgeForTest,
	type BgShellBridge,
	registerBgShellBridge,
	registerBgShellBridgeForSession,
} from "../src/core/bg-shell-bridge.ts";
import { createBashToolDefinition } from "../src/core/tools/bash.ts";

type Handler = (event: unknown, ctx?: unknown) => unknown;

interface Loaded {
	handlers: Map<string, Handler>;
	fire: (event: string, payload: any, ctx?: any) => any;
	tools: Map<string, any>;
	messages: Array<{ message: any; options: any }>;
	/** 置 true 后 sendMessage 同步 throw(模拟 teardown 后 loader 的 assertActive)→ 验证通知链不崩。 */
	sendMessageThrows: { failSend: boolean };
}

const SID = "bg-shell-test-session";

function loadExtension(): Loaded {
	const handlers = new Map<string, Handler>();
	const tools = new Map<string, any>();
	const messages: Array<{ message: any; options: any }> = [];
	const sendMessageThrows = { failSend: false };
	// 假 pi 只覆盖 bg-shell 用到的面; bridge 注册接真注册表(loader 对扩展的等价行为)。
	// 整对象双转型与 verification-v2-snapshot 的 fake-pi 形态一致
	// 形态 —— 与真实 ExtensionAPI 的成员兼容性由双 cast 声明, 而非 any 整体豁免。
	const piStub = {
		on: (event: string, handler: Handler) => handlers.set(event, handler),
		registerTool: (tool: any) => tools.set(tool.name, tool),
		registerBgShellBridge: (bridge: unknown, scope?: { sessionId: string }) => {
			registerBgShellBridge(bridge as BgShellBridge);
			if (scope?.sessionId) registerBgShellBridgeForSession(scope.sessionId, bridge as BgShellBridge);
		},
	};
	bgShell({
		...piStub,
		sendMessage: (message: any, options: any) => {
			if (sendMessageThrows.failSend) throw new Error("Extension context is stale");
			messages.push({ message, options });
		},
	} as unknown as ExtensionAPI);
	return {
		handlers,
		tools,
		messages,
		sendMessageThrows,
		fire: (event: string, payload: any, ctx?: any) => handlers.get(event)?.({ type: event, ...payload }, ctx),
	};
}

/** 主会话工具面形状的 ctx(wrapToolDefinition 经 runner.createContext() 注入同等位置;
 * 前台降级路径的 resolveSpawnContext 会读 PI_* 注入面, 相关成员须可用)。
 * isIdle 是通知投影"完成时刻投递"的闸: busy 时会话由 turn_end/agent_settled 注入点接力。 */
const extCtx = {
	sessionManager: { getSessionId: () => SID, getSessionFile: () => undefined },
	model: undefined,
	isIdle: () => true,
};
/** run 进行中的主会话 ctx(完成通知不即刻投递, 走注入点)。 */
const busyCtx = { ...extCtx, isIdle: () => false };
const ctxForSession = (sid: string) => ({
	sessionManager: { getSessionId: () => sid, getSessionFile: () => undefined },
	model: undefined,
	isIdle: () => true,
});

let workDir: string;
let logDir: string;
let bash: ReturnType<typeof createBashToolDefinition>;

beforeEach(() => {
	_resetBgShellBridgeForTest();
	workDir = mkdtempSync(join(tmpdir(), "bg-shell-test-"));
	logDir = mkdtempSync(join(tmpdir(), "bg-shell-logs-"));
	process.env.LINGCODE_BG_LOG_DIR = logDir;
	// 直接用 definition(不走 wrapToolDefinition):ToolDefinition.execute 带 ctx 位参数,
	// 测试注入主会话形状的 ctx;产线经 runner.createContext() 注入同一位置。
	bash = createBashToolDefinition(workDir);
});

afterEach(() => {
	_resetBgShellBridgeForTest();
	delete process.env.LINGCODE_BG_LOG_DIR;
	rmSync(workDir, { recursive: true, force: true });
	// 日志已完成的任务文件随用例清理;shutdown 后仍存活的 detached 任务延迟再清,
	// 残留只有 sleep 短命令, 不影响判定。
	rmSync(logDir, { recursive: true, force: true });
});

const textOf = (result: any): string =>
	(result?.content ?? [])
		.filter((c: any) => c.type === "text")
		.map((c: any) => c.text)
		.join("\n");

/** 真等待 helper:轮询断言(通知链是真实的子进程 exit + 状态投影投递)。条件可同步或异步。 */
async function until(
	condition: () => boolean | Promise<boolean>,
	{ timeoutMs = 30000, stepMs = 50 }: { timeoutMs?: number; stepMs?: number } = {},
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await condition()) return;
		await new Promise((resolve) => setTimeout(resolve, stepMs));
	}
	if (!(await condition())) throw new Error("until() timeout");
}

async function runBash(args: Record<string, unknown>, ctx?: unknown): Promise<any> {
	return await bash.execute(
		`tc-${Math.random().toString(36).slice(2, 8)}`,
		args as any,
		undefined,
		undefined,
		ctx as any,
	);
}

/** BashBgStatus 直调(不贴工具管线): 拉取面在多个 describe 用。 */
async function statusOf(ext: Loaded, args: Record<string, unknown>): Promise<string> {
	const tool = ext.tools.get("BashBgStatus");
	const result = await tool.execute("st-1", args, undefined, undefined, undefined);
	return textOf(result);
}

describe("bash run_in_background:bridge 注册与前台降级", () => {
	test("run_in_background:true 且 bridge 未注册 → 前台照跑(后台被禁用时零漂移)", async () => {
		const result = await runBash({ command: "echo fg-ordinary", run_in_background: true });
		expect(textOf(result).trim()).toBe("fg-ordinary");
	});

	test("扩展加载后注册 bridge;ctx 缺席(子代理/嵌套)仍前台降级", async () => {
		const ext = loadExtension();
		expect(ext.tools.get("BashBgStatus")).toBeDefined();
		const result = await runBash({ command: "echo fg-subagent", run_in_background: true });
		expect(textOf(result).trim()).toBe("fg-subagent");
		ext.fire("session_shutdown", {});
	});

	test("ctx 在且会话不匹配 → 前台降级(会话归属守卫)", async () => {
		const ext = loadExtension();
		// 先确立归属会话(session_start), 再用另一会话的 ctx 调用
		ext.fire("session_start", { reason: "startup" }, extCtx);
		const result = await runBash(
			{ command: "echo fg-other", run_in_background: true },
			{
				sessionManager: {
					getSessionId: () => "another-session",
					getSessionFile: () => undefined,
				},
				model: undefined,
			},
		);
		expect(textOf(result).trim()).toBe("fg-other");
		ext.fire("session_shutdown", {});
	});
});

describe("bash run_in_background:true 主路径", () => {
	test("立即返回 taskId/log 系统(pid), 不等命令完成;无默认 timeout(前台 timeout 不作用于后台)", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, extCtx);
		const result = await runBash({ command: `sleep 2; echo late-done`, run_in_background: true }, extCtx);
		const text = textOf(result);
		expect(text).toMatch(/Running in background\. You will be notified when it completes — do not poll\./);
		expect(text).toMatch(/taskId: bg-/);
		expect(text).toMatch(/log: .*bg-[0-9a-f]+\.log/);
		expect(result.details.taskId).toMatch(/^bg-/);
		expect(result.details.logPath).toContain(logDir);
		// 期间完成通知到达
		await until(() => ext.messages.some((m) => m.message.customType === "bashBgDone"));
		const notify = ext.messages.find((m) => m.message.customType === "bashBgDone");
		expect(notify).toBeDefined();
		const n = notify!; // 上一行已断言存在
		expect(n.options).toEqual({ deliverAs: "followUp", triggerTurn: true });
		const notifyText: string = n.message.content[0].text;
		expect(notifyText).toContain(`exit 0`);
		expect(notifyText).toContain("late-done");
		expect(notifyText).toContain("full log:");
		// 日志大小随通知下发: 模型据此判断该 Read 还是走 BashBgStatus(大日志 Read 有范围读兜底)。
		expect(notifyText).toMatch(/, log \d+(\.\d+)?(B|KB|MB|GB)/);
		expect(n.message.details.tasks[0].taskId).toBe(result.details.taskId);
		// message_end 闭环键(实体状态置 deliveredAt 用): details.tasks 是唯一副本
		expect(n.message.details.tasks.map((task: any) => task.taskId)).toEqual([result.details.taskId]);
		// TUI 折叠摘要配料(notification-render.ts 读): 命令头 + 落盘字节数
		expect(n.message.details.tasks[0].command).toContain("sleep 2; echo late-done");
		expect(typeof n.message.details.tasks[0].logBytes).toBe("number");
		ext.fire("session_shutdown", {});
	}, 60000);
});

describe("完成通知与超时", () => {
	test("busy run 内多任务完成 → 合批单条通知(按 taskId 分块), 由 turn_end 注入点投递", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, busyCtx);
		for (const marker of ["a-one", "a-two", "a-three"]) {
			await runBash({ command: `echo ${marker}`, run_in_background: true }, busyCtx);
		}
		// busy 期零投递(不再是完成时刻的一次性入队): 等注册表里三个任务全终态
		await until(async () => (await statusOf(ext, {})).includes("3 completed"));
		expect(ext.messages.filter((m) => m.message.customType === "bashBgDone")).toHaveLength(0);
		ext.fire("turn_end", { message: { stopReason: "toolUse" } });
		const notifications = ext.messages.filter((m) => m.message.customType === "bashBgDone");
		expect(notifications).toHaveLength(1);
		const text: string = notifications[0].message.content[0].text;
		expect(text).toContain("3 background tasks completed:");
		expect(text).toContain("a-one");
		expect(text).toContain("a-two");
		expect(text).toContain("a-three");
		ext.fire("session_shutdown", {});
	}, 60000);

	test("显式 timeout 超时 → 树杀并通知 exit 137 + killed-by-timeout 标记", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, extCtx);
		await runBash({ command: "sleep 30", timeout: 400, run_in_background: true }, extCtx);
		await until(() => ext.messages.some((m) => m.message.customType === "bashBgDone"));
		const notify = ext.messages.find((m) => m.message.customType === "bashBgDone");
		expect(notify).toBeDefined();
		const text: string = notify!.message.content[0].text;
		expect(text).toContain("exit 137");
		expect(text).toContain("killed by timeout");
		ext.fire("session_shutdown", {});
	}, 60000);

	test("非零退出码 → 通知 exit 2 且没有 137 标记", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, extCtx);
		await runBash({ command: "exit 2", run_in_background: true }, extCtx);
		await until(() => ext.messages.some((m) => m.message.customType === "bashBgDone"));
		const notify = ext.messages.find((m) => m.message.customType === "bashBgDone");
		expect(notify).toBeDefined();
		expect(notify!.message.content[0].text).toContain("exit 2");
		ext.fire("session_shutdown", {});
	}, 60000);
});

describe("完成通知状态投影:注入点 / 闭环 / 消费", () => {
	test("busy 期完成不即刻投递;turn_end 以 steer 注入(旧 followUp 只在 agent 停止边界 drain 的病灶)", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, busyCtx);
		const result = await runBash({ command: "echo steer-marker", run_in_background: true }, busyCtx);
		await until(async () => (await statusOf(ext, {})).includes("1 completed"));
		expect(ext.messages.filter((m) => m.message.customType === "bashBgDone")).toHaveLength(0);
		// error/aborted 轮不投(dying run 无消费价值): 任务保持欠送
		ext.fire("turn_end", { message: { stopReason: "aborted" } });
		expect(ext.messages.filter((m) => m.message.customType === "bashBgDone")).toHaveLength(0);
		// 正常轮注入 steer
		ext.fire("turn_end", { message: { stopReason: "toolUse" } });
		const sent = ext.messages.filter((m) => m.message.customType === "bashBgDone");
		expect(sent).toHaveLength(1);
		expect(sent[0].options).toEqual({ deliverAs: "steer" });
		expect(sent[0].message.content[0].text).toContain("steer-marker");
		expect(sent[0].message.details.tasks.map((task: any) => task.taskId)).toEqual([result.details.taskId]);
		// message_end 闭环后不再重投(至少一次 → 恰好一次)
		ext.fire("message_end", {
			message: { role: "custom", customType: "bashBgDone", details: sent[0].message.details },
		});
		ext.fire("turn_end", { message: { stopReason: "toolUse" } });
		expect(ext.messages.filter((m) => m.message.customType === "bashBgDone")).toHaveLength(1);
		ext.fire("session_shutdown", {});
	}, 60000);

	test("deliveredAt 以 message_end 闭环: 未闭环重投(at-least-once), 闭环后停", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, busyCtx);
		await runBash({ command: "echo closure-marker", run_in_background: true }, busyCtx);
		await until(async () => (await statusOf(ext, {})).includes("1 completed"));
		ext.fire("turn_end", { message: { stopReason: "stop" } });
		expect(ext.messages.filter((m) => m.message.customType === "bashBgDone")).toHaveLength(1);
		// 通知尚未进入会话上下文(队列被 Esc 清掉/投递失败同形)→ 下一个注入点自愈重投
		ext.fire("turn_end", { message: { stopReason: "stop" } });
		const sent = ext.messages.filter((m) => m.message.customType === "bashBgDone");
		expect(sent).toHaveLength(2);
		// message_end(真正进入上下文)→ 停止
		ext.fire("message_end", {
			message: { role: "custom", customType: "bashBgDone", details: sent[0].message.details },
		});
		ext.fire("turn_end", { message: { stopReason: "stop" } });
		expect(ext.messages.filter((m) => m.message.customType === "bashBgDone")).toHaveLength(2);
		ext.fire("session_shutdown", {});
	}, 60000);

	test("BashBgStatus 读取终态任务 = 消费: 结果已进上下文, 注入点不再补推", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, busyCtx);
		const result = await runBash({ command: "echo consumed-marker", run_in_background: true }, busyCtx);
		await until(async () => (await statusOf(ext, {})).includes("1 completed"));
		const detail = await statusOf(ext, { task_id: result.details.taskId });
		expect(detail).toContain("completed, exit 0");
		expect(detail).toContain("consumed-marker");
		ext.fire("turn_end", { message: { stopReason: "stop" } });
		ext.fire("agent_settled", { aborted: false }, extCtx);
		expect(ext.messages.filter((m) => m.message.customType === "bashBgDone")).toHaveLength(0);
		// 消费只摘通知, 不摘终态回看: done 详情仍是幂等的
		expect(await statusOf(ext, { task_id: result.details.taskId })).toContain("consumed-marker");
		ext.fire("session_shutdown", {});
	}, 60000);

	test("Read 通道: 失败 Read(isError)不算输出已读 → 通知带尾部照投", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, busyCtx);
		const result = await runBash({ command: "echo read-iserror", run_in_background: true }, busyCtx);
		await until(async () => (await statusOf(ext, {})).includes("1 completed"));
		ext.fire(
			"tool_result",
			{ toolName: "Read", isError: true, input: { file_path: result.details.logPath } },
			extCtx,
		);
		ext.fire("turn_end", { message: { stopReason: "stop" } });
		expect(ext.messages.filter((m) => m.message.customType === "bashBgDone")).toHaveLength(1);
		ext.fire("session_shutdown", {});
	}, 60000);

	test("Read 通道: 成功 Read 命中终态日志 → 通知仍投递(exit code 不能丢)但省略尾部", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, busyCtx);
		const result = await runBash({ command: "echo read-marker", run_in_background: true }, busyCtx);
		await until(async () => (await statusOf(ext, {})).includes("1 completed"));
		// 模型先 Read 了日志: 拿到输出, 但拿不到 exit code。
		ext.fire(
			"tool_result",
			{ toolName: "Read", isError: false, input: { file_path: result.details.logPath } },
			extCtx,
		);
		ext.fire("turn_end", { message: { stopReason: "stop" } });
		const sent = ext.messages.filter((m) => m.message.customType === "bashBgDone");
		expect(sent).toHaveLength(1);
		const text: string = sent[0].message.content[0].text;
		expect(text).toContain("exit 0");
		expect(text).toContain("output omitted (already read via Read)");
		// 尾部已省略(命令头里仍有 marker, 这里只看尾行前缀, 避免重复推输出)
		expect(text).not.toContain("  | read-marker");
		ext.fire("session_shutdown", {});
	}, 60000);

	test("Read 通道: 截断/limit 提前停不算看到尾部 → 通知仍带尾摘要", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, busyCtx);
		const truncated = await runBash({ command: "echo truncated-tail", run_in_background: true }, busyCtx);
		const limited = await runBash({ command: "echo limit-tail", run_in_background: true }, busyCtx);
		await until(async () => (await statusOf(ext, {})).includes("2 completed"));
		// Read 报 details.truncation(行/字节上限)或 details.moreLines(limit 提前停): 尾部没进上下文。
		ext.fire(
			"tool_result",
			{
				toolName: "Read",
				isError: false,
				details: { truncation: { truncated: true } },
				input: { file_path: truncated.details.logPath },
			},
			extCtx,
		);
		ext.fire(
			"tool_result",
			{
				toolName: "Read",
				isError: false,
				details: { moreLines: true },
				input: { file_path: limited.details.logPath },
			},
			extCtx,
		);
		ext.fire("turn_end", { message: { stopReason: "stop" } });
		const sent = ext.messages.filter((m) => m.message.customType === "bashBgDone");
		expect(sent).toHaveLength(1);
		const text: string = sent[0].message.content[0].text;
		expect(text).not.toContain("output omitted");
		expect(text).toContain("  | truncated-tail");
		expect(text).toContain("  | limit-tail");
		ext.fire("session_shutdown", {});
	}, 60000);

	test("Read 通道: 与内置 Read 同基准归一(@ 前缀 / file:// URL) → 仍算输出已读", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, busyCtx);
		const atTask = await runBash({ command: "echo at-prefix", run_in_background: true }, busyCtx);
		const urlTask = await runBash({ command: "echo file-url", run_in_background: true }, busyCtx);
		await until(async () => (await statusOf(ext, {})).includes("2 completed"));
		ext.fire(
			"tool_result",
			{ toolName: "Read", isError: false, input: { file_path: `@${atTask.details.logPath}` } },
			extCtx,
		);
		ext.fire(
			"tool_result",
			{ toolName: "Read", isError: false, input: { file_path: `file://${urlTask.details.logPath}` } },
			extCtx,
		);
		ext.fire("turn_end", { message: { stopReason: "stop" } });
		const sent = ext.messages.filter((m) => m.message.customType === "bashBgDone");
		expect(sent).toHaveLength(1);
		const text: string = sent[0].message.content[0].text;
		// 归一成功 → 两个任务都置 outputReadAt → 尾部省略(不匹配则尾部照带)。
		expect(text.match(/output omitted \(already read via Read\)/g)).toHaveLength(2);
		expect(text).not.toContain("  | at-prefix");
		expect(text).not.toContain("  | file-url");
		ext.fire("session_shutdown", {});
	}, 60000);

	test("Read 通道: Unicode 空格(NBSP)写法按内置 Read 归一 → 仍算输出已读", async () => {
		// 日志目录带普通空格;模型从通知里复制路径时常把空格变成 U+00A0。
		process.env.LINGCODE_BG_LOG_DIR = join(logDir, "space dir");
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, busyCtx);
		const result = await runBash({ command: "echo nbsp-marker", run_in_background: true }, busyCtx);
		await until(async () => (await statusOf(ext, {})).includes("1 completed"));
		expect(result.details.logPath).toContain("space dir");
		const nbspPath = (result.details.logPath as string).replaceAll(" ", "\u00a0");
		ext.fire("tool_result", { toolName: "Read", isError: false, input: { file_path: nbspPath } }, extCtx);
		ext.fire("turn_end", { message: { stopReason: "stop" } });
		const sent = ext.messages.filter((m) => m.message.customType === "bashBgDone");
		expect(sent).toHaveLength(1);
		const text: string = sent[0].message.content[0].text;
		expect(text).toContain("output omitted (already read via Read)");
		expect(text).not.toContain("  | nbsp-marker");
		ext.fire("session_shutdown", {});
	}, 60000);

	test("旁会话(被守卫拒收)的 ctx 不得污染本会话 idle 判定(探针随任务绑定)", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, extCtx);
		await runBash({ command: "echo own-before", run_in_background: true }, extCtx);
		await until(() => ext.messages.filter((m) => m.message.customType === "bashBgDone").length >= 1);
		// 子代理形状: 另一会话 + busy 探针 → 会话归属拒收 → 前台跑完(无 taskId)
		const foreign = await runBash(
			{ command: "echo foreign-fg", run_in_background: true },
			{
				...ctxForSession("foreign-session"),
				isIdle: () => false,
			},
		);
		expect(textOf(foreign).trim()).toBe("foreign-fg");
		expect((foreign.details as { taskId?: string } | undefined)?.taskId).toBeUndefined();
		// 本会话再起任务: 仍按本任务调用方的探针即刻投递(全局"最近值"形态在此会哑火)
		await runBash({ command: "echo own-after", run_in_background: true }, extCtx);
		await until(() => ext.messages.filter((m) => m.message.customType === "bashBgDone").length >= 2);
		expect(ext.messages.filter((m) => m.message.customType === "bashBgDone")).toHaveLength(2);
		ext.fire("session_shutdown", {});
	}, 60000);

	test("淘汰: 已消费/已投递的最老条目被裁, 欠送者保留(超上限暂存)", async () => {
		process.env.LINGCODE_BG_DONE_KEEP_LIMIT = "2";
		try {
			const ext = loadExtension();
			ext.fire("session_start", { reason: "startup" }, busyCtx);
			const consumed = await runBash({ command: "echo evict-me", run_in_background: true }, busyCtx);
			await runBash({ command: "echo delivered", run_in_background: true }, busyCtx);
			await until(async () => (await statusOf(ext, {})).includes("2 completed"));
			// A 走消费路径, B 走投递+闭环路径(两者都可淘汰); C 保持欠送
			await statusOf(ext, { task_id: consumed.details.taskId });
			ext.fire("turn_end", { message: { stopReason: "stop" } });
			const firstNotify = ext.messages.filter((m) => m.message.customType === "bashBgDone");
			expect(firstNotify).toHaveLength(1);
			ext.fire("message_end", {
				message: { role: "custom", customType: "bashBgDone", details: firstNotify[0].message.details },
			});
			// C 完成时触发淘汰(done=3 > 2): 裁最老的可裁条目(A) → 列表只剩 B/C 两条
			const pending = await runBash({ command: "echo still-pending", run_in_background: true }, busyCtx);
			// 列表对 running 条目也带 taskId: 必须等它出现在 done 行(即 finalize+淘汰已发生)
			await until(async () => (await statusOf(ext, {})).includes(`done    ${pending.details.taskId}`));
			const list = await statusOf(ext, {});
			expect(list).toContain(pending.details.taskId);
			expect(list).not.toContain(consumed.details.taskId);
			// 欠送者 C 仍在投影里: 下一注入点投它(且只投它; 其余任务已摘除)
			expect(ext.messages.filter((m) => m.message.customType === "bashBgDone")).toHaveLength(1);
			ext.fire("turn_end", { message: { stopReason: "stop" } });
			const all = ext.messages.filter((m) => m.message.customType === "bashBgDone");
			expect(all).toHaveLength(2);
			expect(all[1].message.details.tasks.map((task: any) => task.taskId)).toEqual([pending.details.taskId]);
			// 淘汰核对放最后(读终态即消费, 先读会影响上面的投递断言)
			expect(await statusOf(ext, { task_id: consumed.details.taskId })).toContain("Unknown task_id");
			expect(await statusOf(ext, { task_id: pending.details.taskId })).toContain("still-pending");
			ext.fire("session_shutdown", {});
		} finally {
			delete process.env.LINGCODE_BG_DONE_KEEP_LIMIT;
		}
	}, 60000);

	test("字符预算先到先停: 大尾摘要按 16K 预算分批, 余量下一注入点接力", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, busyCtx);
		for (let i = 0; i < 12; i++) {
			// 单进程写 ~3.1KB(避开管道: 组内残留进程会让 lingering 判定拖到 5s 巡检)
			await runBash(
				{
					command: `awk 'BEGIN{for(i=0;i<100;i++)print "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"}'`,
					run_in_background: true,
				},
				busyCtx,
			);
		}
		await until(async () => (await statusOf(ext, {})).includes("12 completed"));
		ext.fire("turn_end", { message: { stopReason: "stop" } });
		const first = ext.messages.filter((m) => m.message.customType === "bashBgDone");
		expect(first).toHaveLength(1);
		const firstCount: number = first[0].message.details.tasks.length;
		expect(firstCount).toBeGreaterThan(0);
		expect(firstCount).toBeLessThan(12); // 12 块 × 2KB 尾 > 16K 预算, 不可能一批带走
		ext.fire("message_end", {
			message: { role: "custom", customType: "bashBgDone", details: first[0].message.details },
		});
		ext.fire("turn_end", { message: { stopReason: "stop" } });
		const all = ext.messages.filter((m) => m.message.customType === "bashBgDone");
		expect(all).toHaveLength(2);
		expect(all[1].message.details.tasks).toHaveLength(12 - firstCount);
		ext.fire("session_shutdown", {});
	}, 60000);

	test("settled 边界: aborted → nextTurn 静默停放(不唤醒); 正常 → followUp+triggerTurn", async () => {
		const extA = loadExtension();
		extA.fire("session_start", { reason: "startup" }, busyCtx);
		await runBash({ command: "echo hold-aborted", run_in_background: true }, busyCtx);
		await until(async () => (await statusOf(extA, {})).includes("1 completed"));
		extA.fire("agent_settled", { aborted: true }, extCtx);
		const sentA = extA.messages.filter((m) => m.message.customType === "bashBgDone");
		expect(sentA).toHaveLength(1);
		expect(sentA[0].options).toEqual({ deliverAs: "nextTurn" });
		extA.fire("session_shutdown", {});

		const extB = loadExtension();
		extB.fire("session_start", { reason: "startup" }, busyCtx);
		await runBash({ command: "echo hold-normal", run_in_background: true }, busyCtx);
		await until(async () => (await statusOf(extB, {})).includes("1 completed"));
		extB.fire("agent_settled", { aborted: false }, extCtx);
		const sentB = extB.messages.filter((m) => m.message.customType === "bashBgDone");
		expect(sentB).toHaveLength(1);
		expect(sentB[0].options).toEqual({ deliverAs: "followUp", triggerTurn: true });
		extB.fire("session_shutdown", {});
	}, 60000);

	test("run 末轮 stopReason=error(自查 timeline)→ settled 走 nextTurn 停放", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, busyCtx);
		await runBash({ command: "echo error-marker", run_in_background: true }, busyCtx);
		await until(async () => (await statusOf(ext, {})).includes("1 completed"));
		const errorCtx = {
			...extCtx,
			sessionManager: {
				...extCtx.sessionManager,
				getBranch: () => [{ type: "message", message: { role: "assistant", stopReason: "error" } }],
			},
		};
		ext.fire("agent_settled", { aborted: false }, errorCtx);
		const sent = ext.messages.filter((m) => m.message.customType === "bashBgDone");
		expect(sent).toHaveLength(1);
		expect(sent[0].options).toEqual({ deliverAs: "nextTurn" });
		ext.fire("session_shutdown", {});
	}, 60000);

	test("批上限先到先停, 余量由下一个注入点接力(message_end 闭环后)", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, busyCtx);
		// 35 > BG_TASK_LIMIT: 分两批起, 批间等 active 归零(并发上限会拒收超限启动)
		for (let i = 0; i < 35; i++) {
			await runBash({ command: `echo cap-${i}`, run_in_background: true }, busyCtx);
			if (i === 17) await until(async () => (await statusOf(ext, {})).includes("0 running"));
		}
		await until(async () => (await statusOf(ext, {})).includes("35 completed"));
		ext.fire("turn_end", { message: { stopReason: "stop" } });
		const first = ext.messages.filter((m) => m.message.customType === "bashBgDone");
		expect(first).toHaveLength(1);
		expect(first[0].message.details.tasks).toHaveLength(32);
		ext.fire("message_end", {
			message: { role: "custom", customType: "bashBgDone", details: first[0].message.details },
		});
		ext.fire("turn_end", { message: { stopReason: "stop" } });
		const all = ext.messages.filter((m) => m.message.customType === "bashBgDone");
		expect(all).toHaveLength(2);
		expect(all[1].message.details.tasks).toHaveLength(3);
		ext.fire("session_shutdown", {});
	}, 60000);

	test("淘汰只动已投/已消费条目: 欠送者永不淘汰, 最老者优先投", async () => {
		process.env.LINGCODE_BG_DONE_KEEP_LIMIT = "2"; // 小上限: 3 个任务即触发淘汰
		try {
			const ext = loadExtension();
			ext.fire("session_start", { reason: "startup" }, busyCtx);
			const oldest = await runBash({ command: "echo oldest-sentinel", run_in_background: true }, busyCtx);
			await runBash({ command: "echo mid", run_in_background: true }, busyCtx);
			await runBash({ command: "echo newest", run_in_background: true }, busyCtx);
			await until(async () => (await statusOf(ext, {})).includes("3 completed"));
			// 三条全欠送 → 全部保留(超上限暂存, 不静默丢通知)
			ext.fire("turn_end", { message: { stopReason: "stop" } });
			const sent = ext.messages.filter((m) => m.message.customType === "bashBgDone");
			expect(sent).toHaveLength(1);
			expect(sent[0].message.details.tasks[0].taskId).toBe(oldest.details.taskId);
			ext.fire("session_shutdown", {});
		} finally {
			delete process.env.LINGCODE_BG_DONE_KEEP_LIMIT;
		}
	}, 60000);
});

describe("session_shutdown:只取消 watch 不杀进程(detach 语义)", () => {
	test("shutdown 后进程继续写 log;不再投递通知", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, extCtx);
		const result = await runBash({ command: `sleep 1; echo survivor-output`, run_in_background: true }, extCtx);
		const logPath = result.details.logPath as string;
		// 通知尚未发生时关停(命令要 1s)
		ext.fire("session_shutdown", {});
		const notificationsAfter = ext.messages.filter((m) => m.message.customType === "bashBgDone").length;
		// 等子进程自然完成并写完盘(不靠我们的 watch)
		await until(() => {
			try {
				return readFileSync(logPath, "utf-8").includes("survivor-output");
			} catch {
				return false;
			}
		});
		expect(readFileSync(logPath, "utf-8")).toContain("survivor-output");
		// watch 已取消: 不再有通知(等满 2s 排除 flake)
		await new Promise((resolve) => setTimeout(resolve, 2000));
		expect(ext.messages.filter((m) => m.message.customType === "bashBgDone").length).toBe(notificationsAfter);
	}, 60000);
});

describe("agent_settled 收尾 nudge(print 模式收割防护)", () => {
	test("pending 非空 → 注入一条 bashBgPendingNudge(triggerTurn);同一任务不二次 nudge(防死循环)", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, extCtx);
		const result = await runBash({ command: "sleep 8", run_in_background: true }, extCtx);
		ext.fire("agent_settled", { aborted: false });
		const nudges = ext.messages.filter((m) => m.message.customType === "bashBgPendingNudge");
		expect(nudges).toHaveLength(1);
		expect(nudges[0].options.triggerTurn).toBe(true);
		const nudgeText = nudges[0].message.content[0].text as string;
		expect(nudgeText).toContain(result.details.taskId);
		expect(nudgeText).toMatch(/background task\(s\) are still running/);
		// details.pending 只带 ids(TUI 折叠摘要的清单来源;命令头只出现在 done 消息)
		expect(nudges[0].message.details.pending).toEqual([result.details.taskId]);
		// 第二次 settled:同一批 pending → 不再 nudge(模型已被告知,不再拦)
		ext.fire("agent_settled", { aborted: false });
		expect(ext.messages.filter((m) => m.message.customType === "bashBgPendingNudge")).toHaveLength(1);
		// aborted 的 run 不 nudge
		ext.fire("agent_settled", { aborted: true });
		expect(ext.messages.filter((m) => m.message.customType === "bashBgPendingNudge")).toHaveLength(1);
		// 无 pending 时无 nudge:关停注册表里的任务(简化:找到已注册唯一任务,标 done 不可行 → 用 shutdown)
		ext.fire("session_shutdown", {});
	}, 60000);
});

describe("BashBgStatus 拉取工具", () => {
	test("running 态增量语义: 首读全量、间隙期再读 no new output(替代 sleep 轮询的拉取手段)", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, extCtx);
		const startResult = await runBash(
			{ command: `echo inc-part1; sleep 3; echo inc-part2`, run_in_background: true },
			extCtx,
		);
		const taskId = startResult.details.taskId;
		// 首读: part1 已落入 log(读到增量)
		await until(() => {
			try {
				return readFileSync(startResult.details.logPath, "utf-8").includes("inc-part1");
			} catch {
				return false;
			}
		});
		const tool = ext.tools.get("BashBgStatus");
		const first = await tool.execute("st-1", { task_id: taskId }, undefined, undefined, undefined);
		expect(textOf(first)).toContain("inc-part1");
		expect(textOf(first)).toContain("running");
		// 间隙期再读(part2 要 3s 后才到): 无新增
		const second = await tool.execute("st-2", { task_id: taskId }, undefined, undefined, undefined);
		expect(textOf(second)).toMatch(/no new output since your last check/);
		ext.fire("session_shutdown", {});
	}, 60000);

	test("列表: running 与 done 条目;未启动过任务给指引", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, extCtx);
		expect(await statusOf(ext, {})).toContain("No background tasks");
		const startResult = await runBash({ command: `sleep 1; echo status-marker`, run_in_background: true }, extCtx);
		const taskId = startResult.details.taskId as string;
		const runningText = await statusOf(ext, {});
		expect(runningText).toMatch(/1 running/);
		expect(runningText).toContain(taskId);
		// 完成 → done 条目
		await until(() => ext.messages.some((m) => m.message.customType === "bashBgDone"));
		const doneText = await statusOf(ext, {});
		expect(doneText).toMatch(/1 completed/);
		// 列表直接给日志路径: 终态全量走 Read(Read-first), 不必再调一次工具拿路径。
		expect(doneText).toContain(startResult.details.logPath);
		// taskId: done 态返回尾部 + 全量路径(幂等, 非增量)
		const first = await statusOf(ext, { task_id: taskId });
		expect(first).toContain("status-marker");
		expect(first).toContain("full log:");
		const second = await statusOf(ext, { task_id: taskId });
		expect(second).toContain("status-marker");
		expect(second).toContain("full log:");
		// 未知 taskId
		const unknown = await statusOf(ext, { task_id: "bg-nope" });
		expect(unknown).toContain("Unknown task_id");
		expect(unknown).toContain(taskId);
		ext.fire("session_shutdown", {});
	}, 60000);
});

describe("BashBgStop 急停", () => {
	test("running 任务: 组杀 → exit 137 + stopped 标记, 不补完成通知", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, busyCtx);
		const start = await runBash({ command: "sleep 30", run_in_background: true }, busyCtx);
		const taskId = start.details.taskId as string;
		const stop = ext.tools.get("BashBgStop");
		const stopped = await stop.execute("stop-1", { task_id: taskId }, undefined, undefined, undefined);
		expect(textOf(stopped)).toContain("Stop signal sent");
		await until(async () => (await statusOf(ext, { task_id: taskId })).includes("exit 137"), {
			timeoutMs: 20000,
		});
		expect(await statusOf(ext, { task_id: taskId })).toContain("stopped via BashBgStop");
		// 已消费(stop 结果自己就是终态回执), 完成通知不再补推
		ext.fire("turn_end", { message: { stopReason: "stop" } });
		expect(ext.messages.filter((m) => m.message.customType === "bashBgDone")).toHaveLength(0);
		ext.fire("session_shutdown", {});
	}, 60000);

	test("未知 taskId 报错;已结束任务幂等返回 exit code", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, extCtx);
		const stop = ext.tools.get("BashBgStop");
		const unknown = await stop.execute("stop-2", { task_id: "bg-nope" }, undefined, undefined, undefined);
		expect(unknown.isError).toBe(true);
		expect(textOf(unknown)).toContain("Unknown task_id");
		const done = await runBash({ command: "echo stop-done", run_in_background: true }, extCtx);
		await until(() => ext.messages.filter((m) => m.message.customType === "bashBgDone").length >= 1);
		const again = await stop.execute("stop-3", { task_id: done.details.taskId }, undefined, undefined, undefined);
		expect(textOf(again)).toContain("already finished");
		ext.fire("session_shutdown", {});
	}, 60000);
});

describe("求生存关与边界", () => {
	test("并发上限: 超过 BG_TASK_LIMIT 的启动返回提示不 spawn", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, extCtx);
		try {
			// 32 个长任务占满(命令不真正运行满 6s:测试结束 detach 即可)
			for (let i = 0; i < 32; i++) {
				await runBash({ command: `sleep 6`, run_in_background: true }, extCtx);
			}
			const refused = await runBash({ command: `echo nope`, run_in_background: true }, extCtx);
			expect(textOf(refused)).toContain("Background task limit reached");
		} finally {
			ext.fire("session_shutdown", {});
		}
	}, 60000);

	test("关闭开关 LINGCODE_BG_SHELL=off → 不注册 bridge/工具(整体停用)", async () => {
		const prev = process.env.LINGCODE_BG_SHELL;
		process.env.LINGCODE_BG_SHELL = "off";
		try {
			// reset 后重复装载(工厂只读 env 一次), off 分支不注册任何东西
			_resetBgShellBridgeForTest();
			const ext2 = loadExtension();
			expect(ext2.tools.size).toBe(0);
			const result = await runBash({ command: "echo off-mode", run_in_background: true }, extCtx);
			expect(textOf(result).trim()).toBe("off-mode");
		} finally {
			if (prev === undefined) delete process.env.LINGCODE_BG_SHELL;
			else process.env.LINGCODE_BG_SHELL = prev;
			_resetBgShellBridgeForTest();
		}
	});
});

describe("修复回归:通知与收尾", () => {
	test("timeout 溢出(>2^31-1ms)被 clamp:任务正常完成 exit 0, 不被 1ms 立杀", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, extCtx);
		const result = await runBash(
			{ command: "echo overflow-ok", timeout: 3_000_000_000, run_in_background: true },
			extCtx,
		);
		expect(textOf(result)).toContain("Running in background");
		await until(() => ext.messages.some((m) => m.message.customType === "bashBgDone"));
		const notify = ext.messages.find((m) => m.message.customType === "bashBgDone");
		expect(notify).toBeDefined();
		const text: string = notify!.message.content[0].text;
		expect(text).toContain("exit 0");
		expect(text).toContain("overflow-ok");
		expect(text).not.toContain("killed by timeout");
		ext.fire("session_shutdown", {});
	}, 60000);

	test("非法 timeout(0) → 拒收, 前台路径的校验错误原样呈现(与前台零漂移)", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, extCtx);
		// 前台 resolveTimeoutMs 抛 "Invalid timeout: must be a finite number of milliseconds"
		await expect(runBash({ command: "echo x", timeout: 0, run_in_background: true }, extCtx)).rejects.toThrow(
			/Invalid timeout/,
		);
		ext.fire("session_shutdown", {});
	});

	test("teardown 后任务完成 → 通知链不崩(unhandledRejection 回归): sendMessage 抛被吞 + 不盲盖, 注入点恢复后重投", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, extCtx);
		// 1.5s 窗口: failSend 必须在任务终态前生效(终态与投递同一同步段)
		await runBash({ command: "sleep 1.5; echo post-teardown", run_in_background: true }, extCtx);
		// 模拟 dispose(只 invalidate 不发 session_shutdown): 桥注销 + sendMessage 变为 stale throw
		_resetBgShellBridgeForTest();
		ext.sendMessageThrows.failSend = true;
		// 等注册表终态: 完成时刻投递已在此前触发并同步 throw;若无 try/catch,这里就是
		// unhandledRejection → vitest 整体失败
		await until(async () => (await statusOf(ext, {})).includes("1 completed"));
		expect(ext.messages.filter((m) => m.message.customType === "bashBgDone").length).toBe(0);
		// 投递失败不盖章(不盲盖 deliveredAt): 注入点恢复后重投(at-least-once)
		ext.sendMessageThrows.failSend = false;
		ext.fire("turn_end", { message: { stopReason: "stop" } });
		expect(ext.messages.filter((m) => m.message.customType === "bashBgDone")).toHaveLength(1);
		ext.fire("session_shutdown", {});
	}, 60000);

	test("session_start(reason=new) → registry/nudge 计数清空(进程照跑)", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, extCtx);
		await runBash({ command: "sleep 4", run_in_background: true }, extCtx);
		const taskId0 = ext.tools.get("BashBgStatus") as any;
		const before = await taskId0.execute("s0", {}, undefined, undefined, undefined);
		expect(textOf(before)).toMatch(/1 running/);
		ext.fire("session_start", { reason: "new" }, extCtx);
		const after = await ext.tools.get("BashBgStatus")!.execute("s1", {}, undefined, undefined, undefined);
		expect(textOf(after)).toContain("No background tasks");
		ext.fire("session_shutdown", {});
	}, 60000);

	test("命令自带后台化(nohup/&) → 一次性 warning(第二次不重复)", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, extCtx);
		const first = await runBash({ command: "nohup sleep 1 >/dev/null 2>&1 &", run_in_background: true }, extCtx);
		expect(textOf(first)).toContain("appears to background itself");
		const second = await runBash({ command: "echo plain & tail -c 1 /dev/null", run_in_background: true }, extCtx);
		expect(textOf(second)).not.toContain("appears to background itself");
		ext.fire("session_shutdown", {});
	}, 60000);
});

describe("修复回归:进程组与超时", () => {
	if (process.platform === "win32") {
		// lingering 组语义仅 POSIX(负 pid);win32 退化旧行为,不跑组相关用例。
	} else {
		test("shell 早退而孙进程持 log fd → 不提前 done:状态报 children running,组空后才通知 exit 0", async () => {
			const ext = loadExtension();
			ext.fire("session_start", { reason: "startup" }, extCtx);
			const result = await runBash({ command: "sleep 1.2 & exit 0", run_in_background: true }, extCtx);
			const taskId = result.details.taskId as string;
			const tool = ext.tools.get("BashBgStatus") as any;
			const statusText = async (): Promise<string> =>
				textOf(await tool.execute("b1-a", { task_id: taskId }, undefined, undefined, undefined));
			// shell 已退(sleep 还在写):running + 显式提示, 而不是提前的 done
			await until(async () => (await statusText()).includes("background children still running"), {
				stepMs: 50,
				timeoutMs: 20000,
			});
			expect(ext.messages.filter((m) => m.message.customType === "bashBgDone")).toHaveLength(0);
			// 孙进程(1.2s)退完组空 → 巡检(5s 一轮)finalize:最终收到 exit 0 通知
			await until(() => ext.messages.some((m) => m.message.customType === "bashBgDone"), { timeoutMs: 30000 });
			const notify = ext.messages.find((m) => m.message.customType === "bashBgDone");
			expect(notify!.message.content[0].text as string).toContain("exit 0");
			ext.fire("session_shutdown", {});
		}, 60000);

		test("显式 timeout 在 lingering 期对孙进程组杀(组长已死组仍可达)→ 通知 exit 137", async () => {
			const ext = loadExtension();
			ext.fire("session_start", { reason: "startup" }, extCtx);
			await runBash({ command: "sleep 30 & exit 0", timeout: 500, run_in_background: true }, extCtx);
			await until(() => ext.messages.some((m) => m.message.customType === "bashBgDone"), { timeoutMs: 30000 });
			const notify = ext.messages.find((m) => m.message.customType === "bashBgDone");
			const text: string = notify!.message.content[0].text;
			expect(text).toContain("exit 137");
			expect(text).toContain("killed by timeout");
			ext.fire("session_shutdown", {});
		}, 60000);
	}

	test("log 目录 mkdir 失败 → 前台降级且坏目录不缓存;故障恢复后下一任务正常后台", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, extCtx);
		// blocker 是普通文件:blocker/bg 作为目录的 mkdir(ENOTDIR)必然失败
		const holder = mkdtempSync(join(tmpdir(), "bg-shell-a2-"));
		const blocker = join(holder, "blocker");
		writeFileSync(blocker, "x");
		process.env.LINGCODE_BG_LOG_DIR = join(blocker, "bg");
		try {
			const degraded = await runBash({ command: "echo a2-degraded", run_in_background: true }, extCtx);
			expect(textOf(degraded).trim()).toBe("a2-degraded"); // 前台同步跑完, 没有 taskId
			expect(degraded.details?.taskId).toBeUndefined();
			// 故障消除(坏路径层级不复存在)→ 下一任务应后台成功(旧实现缓存坏目录, 会终身前台)
			rmSync(blocker);
			const recovered = await runBash({ command: "echo a2-recovered", run_in_background: true }, extCtx);
			expect(textOf(recovered)).toContain("Running in background");
			expect((recovered.details as { taskId: string }).taskId).toMatch(/^bg-/);
			ext.fire("session_shutdown", {});
		} finally {
			delete process.env.LINGCODE_BG_LOG_DIR;
			rmSync(holder, { recursive: true, force: true });
		}
	}, 60000);

	test("settings shellPath 随桥下发 → 后台与前台同壳(包装壳被 spawn, 输出落 bg 日志)", async () => {
		const holder = mkdtempSync(join(tmpdir(), "bg-shell-b2-"));
		const fakeShell = join(holder, "fake-shell");
		const realLogDir = logDir;
		try {
			writeFileSync(
				fakeShell,
				["#!/bin/sh", 'echo "shell-invoke:$0"', 'for a in "$@"; do echo "arg:$a"; done', ""].join("\n"),
			);
			chmodSync(fakeShell, 0o755);
			// options.shellPath 是"settings 的显式 shellPath"进入工具的同一路径(src/.../sdk.ts)
			const bashWithShellPath = createBashToolDefinition(workDir, { shellPath: fakeShell });
			const ext = loadExtension();
			ext.fire("session_start", { reason: "startup" }, extCtx);
			process.env.LINGCODE_BG_LOG_DIR = realLogDir;
			const result = await bashWithShellPath.execute(
				"b2-1",
				{ command: "echo bgmarker", run_in_background: true } as any,
				undefined,
				undefined,
				extCtx as any,
			);
			const details = (result as { details?: { logPath?: string } }).details;
			expect(details?.logPath).toContain(realLogDir);
			const logPath = details?.logPath as string;
			// 后台 spawn 用的是 settings 壳(包装壳的输出), 而不是默认 /bin/bash 跑 echo bgmarker
			await until(() => {
				try {
					const text = readFileSync(logPath, "utf-8");
					return text.includes("shell-invoke:") && text.includes("fake-shell");
				} catch {
					return false;
				}
			});
			ext.fire("session_shutdown", {});
		} finally {
			delete process.env.LINGCODE_BG_LOG_DIR;
			rmSync(holder, { recursive: true, force: true });
		}
	}, 60000);

	test("新会话启动按 TTL 清扫陈旧日志;活动任务日志与新文件保留", async () => {
		const ext = loadExtension();
		ext.fire("session_start", { reason: "startup" }, extCtx);
		const stale = join(logDir, "bg-stale.log");
		const fresh = join(logDir, "bg-fresh.log");
		writeFileSync(stale, "old\n");
		writeFileSync(fresh, "new\n");
		const old = new Date(Date.now() - 100 * 3_600_000); // 100h 前 > 默认 72h TTL
		utimesSync(stale, old, old);
		// 占住一个活动任务(其日志不得被清扫)
		const active = await runBash({ command: "sleep 3", run_in_background: true }, extCtx);
		const activeLog = active.details.logPath as string;
		ext.fire("session_start", { reason: "new" }, extCtx); // 触发 sweep(fire-and-forget)
		await until(() => !staleExists(stale), { timeoutMs: 15000, stepMs: 50 });
		expect(staleExists(fresh)).toBe(true);
		expect(staleExists(activeLog)).toBe(true);
		ext.fire("session_shutdown", {});
	}, 60000);
});

function staleExists(p: string): boolean {
	try {
		readFileSync(p);
		return true;
	} catch {
		return false;
	}
}

describe("修复回归:会话槽", () => {
	test("同进程双会话各归各桥:旧会话的 run_in_background 不再被新会话注册覆盖", async () => {
		const sid1 = "g5-session-1";
		const sid2 = "g5-session-2";
		const ext1 = loadExtension();
		ext1.fire("session_start", { reason: "startup" }, ctxForSession(sid1));
		// 第二会话装载并 session_start:旧实现=进程级单槽 last-wins, ext2 注册覆盖 ext1,
		// ext1 会话的 bg 调用会被 ext2 的 sessionId 守卫拒收 → 静默前台。
		const ext2 = loadExtension();
		ext2.fire("session_start", { reason: "startup" }, ctxForSession(sid2));
		const first = await runBash({ command: "echo g5-first", run_in_background: true }, ctxForSession(sid1));
		expect(textOf(first)).toContain("Running in background"); // 未被覆盖 → 真后台
		expect((first.details as { taskId: string }).taskId).toMatch(/^bg-/);
		const second = await runBash({ command: "echo g5-second", run_in_background: true }, ctxForSession(sid2));
		expect((second.details as { taskId: string }).taskId).toMatch(/^bg-/);
		ext1.fire("session_shutdown", {});
		ext2.fire("session_shutdown", {});
	}, 60000);
});
