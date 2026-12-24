/**
 * LingCode: agent-session 级集成测试 — 验证 _installOutputAnomalyHook gate
 * (仅当有插件订阅 output_check 时才装 Agent.onAssistantResponse 钩子, 并桥接到 runner.emitOutputCheck)。
 */
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessageEventStream, createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import type { ExtensionFactory } from "../src/core/sdk.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

// gate test 直接调 onAssistantResponse 时模拟 agent-loop 传 messageLength: 每调用递增, 触发 guard 按
// turn(messageLength 变化)重置 per-turn 计数(silentUsed/toollikeUsed/repetitionUsed), 避免跨用例/跨调用
// 累计到模块级 guard 状态上导致后续用例 silent 被"已用满"误判。
let gateMsgLen = 0;

function assistantMsg(content: any[], stopReason = "stop"): any {
	return {
		role: "assistant",
		content,
		stopReason,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}
const text = (t: string) => ({ type: "text", text: t });
const toolCall = () => ({ type: "toolCall", id: "tc1", name: "Bash", arguments: {} });

/** 逐字流式响应(start → text_delta → done), 用于预览通道断言。 */
function previewStreamFn(responseId: string): () => Promise<AssistantMessageEventStream> {
	return async () => {
		const s = createAssistantMessageEventStream();
		queueMicrotask(() => {
			const msg: any = { ...assistantMsg([text("hi")], "stop"), responseId };
			s.push({ type: "start", partial: msg });
			s.push({ type: "text_delta", contentIndex: 0, delta: "hi", partial: msg });
			s.push({ type: "done", reason: "stop", message: msg });
		});
		return s;
	};
}

let tempDir: string;
let agentDir: string;

async function createSession(opts: {
	extensionFactories?: ExtensionFactory[];
	lingcodeExtensions?: boolean;
	enableExtensions?: string[];
	disableExtensions?: string[];
}) {
	const settingsManager = SettingsManager.create(tempDir, agentDir);
	const sessionManager = SessionManager.inMemory();
	const authStorage = AuthStorage.create(join(agentDir, "auth.json"));
	await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
	const modelRuntime = await ModelRuntime.create({
		credentials: authStorage,
		modelsPath: join(agentDir, "models.json"),
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd: tempDir,
		agentDir,
		settingsManager,
		extensionFactories: opts.extensionFactories,
		lingcodeExtensions: opts.lingcodeExtensions,
		enableExtensions: opts.enableExtensions,
		disableExtensions: opts.disableExtensions,
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: tempDir,
		agentDir,
		model: getModel("anthropic", "claude-sonnet-4-5")!,
		settingsManager,
		sessionManager,
		modelRuntime,
		resourceLoader,
	});
	return session;
}

describe("AgentSession LingCode output-anomaly gate", () => {
	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-lc-gate-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(tempDir, "agent");
		mkdirSync(agentDir, { recursive: true });
		delete process.env.LINGCODE_EXTENSIONS;
		delete process.env.LINGCODE_DISABLE_EXTENSIONS;
	});
	afterEach(() => {
		if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
		delete process.env.LINGCODE_EXTENSIONS;
		delete process.env.LINGCODE_DISABLE_EXTENSIONS;
	});

	/** inline extension: 无 toolCall → {retry:true} */
	const noToolCallRetryFactory: ExtensionFactory = (pi) => {
		pi.on("output_check", (e: any) => {
			const noToolCall = !(e.message.content || []).some((c: any) => c.type === "toolCall");
			return noToolCall ? { retry: true } : undefined;
		});
	};

	it("注册 output_check 的 extension → gate 装 onAssistantResponse 且桥接 emitOutputCheck", async () => {
		const session = await createSession({ extensionFactories: [noToolCallRetryFactory] });
		expect(typeof session.agent.onAssistantResponse).toBe("function");
		// 无 toolCall → retry
		const r1 = await session.agent.onAssistantResponse?.(assistantMsg([text("光说不做")]), {
			signal: undefined,
			messageLength: ++gateMsgLen,
		});
		expect(r1?.retry).toBe(true);
		// 有 toolCall → undefined
		const r2 = await session.agent.onAssistantResponse?.(assistantMsg([text("done"), toolCall()]), {
			signal: undefined,
			messageLength: ++gateMsgLen,
		});
		expect(r2).toBeUndefined();
		session.dispose();
	});

	it("无 output_check extension → gate 不装 onAssistantResponse (undefined, 保持原始流式)", async () => {
		const session = await createSession({
			lingcodeExtensions: false,
			extensionFactories: [
				(pi) => {
					pi.on("message_end", () => {}); // 只订阅其他事件
				},
			],
		});
		expect(session.agent.onAssistantResponse).toBeUndefined();
		session.dispose();
	});

	it("默认集(不传任何内置插件 flag) → guard 默认装载, gate 装钩子", async () => {
		const session = await createSession({});
		expect(typeof session.agent.onAssistantResponse).toBe("function");
		const r = await session.agent.onAssistantResponse?.(assistantMsg([text("我来分析一下")]), {
			signal: undefined,
			messageLength: ++gateMsgLen,
		});
		expect(r).toBeUndefined();
		session.dispose();
	});

	it("默认集 + disableExtensions:[output-anomaly-guard] → gate 不装钩子", async () => {
		const session = await createSession({ disableExtensions: ["output-anomaly-guard"] });
		expect(session.agent.onAssistantResponse).toBeUndefined();
		session.dispose();
	});

	it("内置 output-anomaly-guard (lingcodeExtensions:true) → gate 装钩子, ③只说不做放行(不再重试)", async () => {
		const session = await createSession({ lingcodeExtensions: true });
		expect(typeof session.agent.onAssistantResponse).toBe("function");
		// 无 toolCall 且无早停行动意图(冒号)/length/退化 → 只说不做放行: accept, 不再重试
		const r1 = await session.agent.onAssistantResponse?.(assistantMsg([text("我来分析一下")]), {
			signal: undefined,
			messageLength: ++gateMsgLen,
		});
		expect(r1).toBeUndefined();
		// 有 toolCall 且无异常 → 不命中
		const r2 = await session.agent.onAssistantResponse?.(assistantMsg([text("done"), toolCall()]), {
			signal: undefined,
			messageLength: ++gateMsgLen,
		});
		expect(r2).toBeUndefined();
		session.dispose();
	});

	it("lingcodeExtensions:false(--no-lingcode-extensions) → 内置插件不加载, gate 不装钩子", async () => {
		const session = await createSession({ lingcodeExtensions: false });
		expect(session.agent.onAssistantResponse).toBeUndefined();
		session.dispose();
	});
	it("默认集 + enableExtensions:[output-anomaly-guard] → gate 装钩子(追加语义)", async () => {
		const session = await createSession({ enableExtensions: ["output-anomaly-guard"] });
		expect(typeof session.agent.onAssistantResponse).toBe("function");
		const r = await session.agent.onAssistantResponse?.(assistantMsg([text("我来分析一下")]), {
			signal: undefined,
			messageLength: ++gateMsgLen,
		});
		// 纯文本无 toolCall/无行动意图 → 新 guard 放行(accept, 不再重试)（不再钝化重试）
		expect(r).toBeUndefined();
		session.dispose();
	});

	it("基线全关 + enableExtensions:[task](无守卫) → gate 不装钩子(追加语义下的精确对照)", async () => {
		const session = await createSession({ lingcodeExtensions: false, enableExtensions: ["task"] });
		expect(session.agent.onAssistantResponse).toBeUndefined();
		session.dispose();
	});

	it("guarded 流式: session 监听器收到 provisional 预览, 扩展只见已提交消息", async () => {
		const extensionSeen: string[] = [];
		const session = await createSession({
			extensionFactories: [
				(pi) => {
					pi.on("message_start", (e: any) => {
						if (e.message.role === "assistant") extensionSeen.push(`start:${e.provisional === true}`);
					});
					pi.on("message_update", () => {
						extensionSeen.push("update");
					});
				},
			],
		});
		const listenerSeen: string[] = [];
		session.subscribe((e) => {
			if (e.type === "message_start" && e.message.role === "assistant") {
				listenerSeen.push(`start:${e.provisional === true}`);
			} else if (e.type === "message_update") {
				listenerSeen.push(`update:${e.provisional === true}`);
			} else if (e.type === "message_discard") {
				listenerSeen.push("discard");
			}
		});
		session.agent.streamFunction = previewStreamFn("resp-preview") as any;
		await session.agent.prompt("hi");
		// 预览实时可见(provisional); accept 时重放提交流(近空 start + delta, 非 provisional);
		// guard 未判退 → 无 discard。
		expect(listenerSeen).toEqual(["start:true", "update:true", "start:false", "update:false"]);
		// 扩展契约不变: 只收到提交流(start + delta 重放, 与守卫前一致), 看不到预览/重采中间态。
		expect(extensionSeen).toEqual(["start:false", "update"]);
		const assistants = session.messages.filter((m) => m.role === "assistant");
		expect(assistants).toHaveLength(1);
		session.dispose();
	});

	it("重采: session 监听器收到 message_discard, 退化 attempt 不进 state 与落盘", async () => {
		let checks = 0;
		const session = await createSession({
			lingcodeExtensions: false,
			extensionFactories: [
				(pi) => {
					pi.on("output_check", () => (checks++ === 0 ? { retry: true } : undefined));
				},
			],
		});
		const seen: string[] = [];
		session.subscribe((e) => {
			if (e.type === "message_discard") seen.push(`discard:${e.reason}:${e.attempt}`);
		});
		session.agent.streamFunction = previewStreamFn("resp-discard") as any;
		await session.agent.prompt("hi");
		expect(seen).toEqual(["discard:retry:1"]);
		// 退化 attempt 零污染: state 与 session 文件只有 accept 的那条 assistant。
		expect(session.messages.filter((m) => m.role === "assistant")).toHaveLength(1);
		const persistedAssistants = session.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "message" && entry.message.role === "assistant");
		expect(persistedAssistants).toHaveLength(1);
		session.dispose();
	});
});

describe("AgentSession timing 日志 (PI_TIMING=1)", () => {
	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-lc-timing-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(tempDir, "agent");
		mkdirSync(agentDir, { recursive: true });
		delete process.env.LINGCODE_EXTENSIONS;
		delete process.env.LINGCODE_DISABLE_EXTENSIONS;
	});
	afterEach(() => {
		if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
		delete process.env.PI_TIMING;
		delete process.env.LINGCODE_EXTENSIONS;
		delete process.env.LINGCODE_DISABLE_EXTENSIONS;
	});

	/** mock streamFunction, 返回一次带 responseId 的 assistant 响应(无 toolCall, stop) */
	function mockStreamFn(responseId: string): () => Promise<AssistantMessageEventStream> {
		return async () => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg: any = {
					...assistantMsg([text("hi")], "stop"),
					responseId,
				};
				s.push({ type: "start", partial: msg });
				s.push({ type: "text_delta", contentIndex: 0, delta: "hi", partial: msg });
				s.push({ type: "done", reason: "stop", message: msg });
			});
			return s;
		};
	}

	it("[timing:llm] 含 responseId / ms / streamMs", async () => {
		process.env.PI_TIMING = "1";
		const session = await createSession({});
		const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		session.agent.streamFunction = mockStreamFn("test-resp-id-llm") as any;
		await session.agent.prompt("hi");
		const calls = errSpy.mock.calls.map((c) => String(c[0]));
		const llm = calls.find((s) => s.includes("[timing:llm]"));
		expect(llm).toBeDefined();
		expect(llm).toMatch(/responseId=test-resp-id-llm/);
		expect(llm).toMatch(/streamMs=\d+/);
		expect(llm).toMatch(/\bms=\d+/);
		errSpy.mockRestore();
		session.dispose();
	});

	it("[timing:turn] 含 responseId", async () => {
		process.env.PI_TIMING = "1";
		const session = await createSession({});
		const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		session.agent.streamFunction = mockStreamFn("test-resp-id-turn") as any;
		await session.agent.prompt("hi");
		const calls = errSpy.mock.calls.map((c) => String(c[0]));
		const turn = calls.find((s) => s.includes("[timing:turn]"));
		expect(turn).toBeDefined();
		expect(turn).toMatch(/responseId=test-resp-id-turn/);
		errSpy.mockRestore();
		session.dispose();
	});

	it("[timing:ttft] 首 token 耗时打印", async () => {
		process.env.PI_TIMING = "1";
		const session = await createSession({});
		const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		session.agent.streamFunction = mockStreamFn("test-resp-id-ttft") as any;
		await session.agent.prompt("hi");
		const calls = errSpy.mock.calls.map((c) => String(c[0]));
		const ttft = calls.find((s) => s.includes("[timing:ttft]"));
		expect(ttft).toBeDefined();
		expect(ttft).toMatch(/ms=\d+/);
		errSpy.mockRestore();
		session.dispose();
	});

	it("默认(未设 PI_TIMING) → 不打印 timing 日志", async () => {
		delete process.env.PI_TIMING;
		const session = await createSession({});
		const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		session.agent.streamFunction = mockStreamFn("no-timing") as any;
		await session.agent.prompt("hi");
		const calls = errSpy.mock.calls.map((c) => String(c[0]));
		expect(calls.some((s) => s.includes("[timing:llm]"))).toBe(false);
		expect(calls.some((s) => s.includes("[timing:ttft]"))).toBe(false);
		expect(calls.some((s) => s.includes("[timing:turn]"))).toBe(false);
		errSpy.mockRestore();
		session.dispose();
	});
});
