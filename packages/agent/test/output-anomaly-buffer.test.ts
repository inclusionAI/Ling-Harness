import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	type Message,
	type Model,
	type UserMessage,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import outputAnomalyGuard from "../../coding-agent/extensions/lingcode/output-anomaly-guard/index.ts";
import { agentLoop } from "../src/agent-loop.ts";
import type { AgentContext, AgentEvent, AgentLoopConfig, AgentMessage, AgentTool } from "../src/types.ts";

function createUsage() {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}
function createModel(): Model<"openai-responses"> {
	return {
		id: "mock",
		name: "mock",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://x.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 2048,
	};
}
function assistant(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: createUsage(),
		stopReason,
		timestamp: Date.now(),
	};
}
function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: Date.now() };
}
function identityConverter(messages: AgentMessage[]): Message[] {
	return messages.filter((m) => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[];
}

// 收集 agentLoop emit 的所有事件。预算完全在钩子里模拟 guard(新契约: agent-loop 只据 {retry,retryHint} 执行 silent/guided/accept)。
function runOnce(
	streamFn: () => AssistantMessageEventStream,
	hooks: { onAssistantResponse?: AgentLoopConfig["onAssistantResponse"] },
) {
	const context: AgentContext = { systemPrompt: "", messages: [], tools: [] };
	const config: AgentLoopConfig = {
		model: createModel(),
		convertToLlm: identityConverter,
		onAssistantResponse: hooks.onAssistantResponse,
	};
	const stream = agentLoop([user("hi")], context, config, undefined, streamFn as any);
	return stream.result().then((messages) => ({ messages }));
}

describe("streamAssistantResponseBuffered (guard 策略内聚版)", () => {
	it("无 toolCall 退化 → silent 重采1次 → 正常 accept, 退化条目不进 newMessages", async () => {
		let callCount = 0;
		const streamFn = () => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				callCount++;
				const msg =
					callCount === 1
						? assistant([{ type: "text", text: "光说不做,没有工具调用" }]) // 退化(无 toolCall)
						: assistant([{ type: "text", text: "好的" }]); // 第2次正常(无 toolCall, stop)→ 钩子放行
				s.push({ type: "done", reason: "stop", message: msg });
			});
			return s;
		};
		// 钩子模拟 guard: 退化且尚未用 silent 预算 → {retry}(无 hint→silent); 否则放行
		let silentUsed = 0;
		const onAssistantResponse: AgentLoopConfig["onAssistantResponse"] = (msg) => {
			const noToolCall = !(msg as AssistantMessage).content.some((c) => c.type === "toolCall");
			if (callCount === 1 && noToolCall && silentUsed < 1) {
				silentUsed++;
				return { retry: true };
			}
			return undefined;
		};
		const { messages } = await runOnce(streamFn, { onAssistantResponse });
		expect(callCount).toBe(2); // silent 重采1次后接受
		const assistants = messages.filter((m) => m.role === "assistant");
		expect(assistants.length).toBe(1); // 退化被 buffer 丢弃
		expect((assistants[0] as AssistantMessage).content[0]).toMatchObject({ type: "text", text: "好的" });
	});

	it("无 onAssistantResponse 时走 classic 路径: 退化条目正常进入 newMessages", async () => {
		let callCount = 0;
		const streamFn = () => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				callCount++;
				s.push({ type: "done", reason: "stop", message: assistant([{ type: "text", text: "classic 退化" }]) });
			});
			return s;
		};
		const { messages } = await runOnce(streamFn, {}); // 无钩子
		expect(callCount).toBe(1);
		const assistants = messages.filter((m) => m.role === "assistant");
		expect(assistants.length).toBe(1);
		expect((assistants[0] as AssistantMessage).content[0]).toMatchObject({ type: "text", text: "classic 退化" });
	});

	it("error stopReason 不调用钩子, 直接接受(error 消息进 newMessages)", async () => {
		let callCount = 0;
		const streamFn = () => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				callCount++;
				s.push({ type: "done", reason: "stop", message: assistant([{ type: "text", text: "" }], "error") });
			});
			return s;
		};
		const onAssistantResponse: AgentLoopConfig["onAssistantResponse"] = () => ({ retry: true });
		await runOnce(streamFn, { onAssistantResponse });
		expect(callCount).toBe(1); // error 不重试
	});

	it("silent 重采后接受 check.message(净化版) 而非原始未净化", async () => {
		let callCount = 0;
		const streamFn = () => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				callCount++;
				s.push({ type: "done", reason: "stop", message: assistant([{ type: "text", text: "a\n\n\n\nb" }]) });
			});
			return s;
		};
		const sanitizer = (msg: AssistantMessage) => ({
			...msg,
			content: msg.content.map((b: any) =>
				b.type === "text" ? { ...b, text: b.text.replace(/\n{2,}/g, "\n") } : b,
			),
		});
		// call1: retry+净化版 message → silent 重采; call2: 无 retry, 返回净化版 message → accept 净化版
		const onAssistantResponse: AgentLoopConfig["onAssistantResponse"] = (msg) => {
			if (callCount === 1) return { retry: true, message: sanitizer(msg as AssistantMessage) as any };
			return { message: sanitizer(msg as AssistantMessage) as any };
		};
		const { messages } = await runOnce(streamFn, { onAssistantResponse });
		expect(callCount).toBe(2);
		const asst = messages.find((m) => m.role === "assistant") as AssistantMessage;
		expect((asst.content[0] as { text: string }).text).toBe("a\nb"); // 接受净化版
	});

	it("guided 引导重采: 退化带 retryHint → 追加 [坏assistant(去think)+user提醒] 重采; 瞬态不泄漏; thinking 剥离", async () => {
		const HINT = "请用 toolCall 协议重发, 不要把命令写进正文";
		const bashText = "```bash\ngit status\n```";
		let callCount = 0;
		const streamFn = () => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				callCount++;
				let msg: AssistantMessage;
				if (callCount === 1) {
					// 退化: 无 toolCall 且正文带 bash; 含 thinking 块(验证 echo 会剥离 thinking)
					msg = assistant([
						{ type: "thinking", thinking: "分析一下" },
						{ type: "text", text: bashText },
					]);
				} else {
					// guided 重采后: 正常(无 bash, 无 toolCall) → 钩子放行
					msg = assistant([{ type: "text", text: "好的,已改用协议" }]);
				}
				s.push({ type: "done", reason: "stop", message: msg });
			});
			return s;
		};
		const onAssistantResponse: AgentLoopConfig["onAssistantResponse"] = (msg) => {
			const am = msg as AssistantMessage;
			const noToolCall = !am.content.some((c) => c.type === "toolCall");
			const bash = am.content.some((b) => b.type === "text" && /```bash/.test(b.text));
			return noToolCall && bash ? { retry: true, retryHint: HINT } : undefined;
		};
		const seen: AgentMessage[][] = [];
		const context: AgentContext = { systemPrompt: "", messages: [], tools: [] };
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: (messages) => {
				seen.push([...messages]);
				return identityConverter(messages);
			},
			onAssistantResponse,
		};
		const stream = agentLoop([user("hi")], context, config, undefined, streamFn as any);
		const messages = await stream.result();

		expect(callCount).toBe(2); // 初始退化 + guided 1次
		// 阶段一(初始): messages 末尾未追加瞬态
		expect(seen[0].length).toBe(1);
		// 阶段二(guided): messages 末尾追加 [坏 assistant(去think) + user 提醒]
		expect(seen[1].length).toBe(3);
		const echo = seen[1][1] as AssistantMessage;
		expect(echo.role).toBe("assistant");
		expect(echo.content.every((b) => b.type !== "thinking")).toBe(true); // thinking 块已被剥离
		expect(echo.content.some((b) => b.type === "text" && /```bash/.test(b.text))).toBe(true);
		const hintMsg = seen[1][2] as UserMessage;
		expect(hintMsg.role).toBe("user");
		expect(Array.isArray(hintMsg.content) && hintMsg.content.some((b) => b.type === "text" && b.text === HINT)).toBe(
			true,
		);
		// 不泄漏: 最终 messages 只有 1 个 assistant(被接受的"好的"); 坏 assistant 与 user 提醒都不在
		const assistants = messages.filter((m) => m.role === "assistant");
		expect(assistants.length).toBe(1);
		expect(
			(assistants[0] as AssistantMessage).content.some((b) => b.type === "text" && b.text === "好的,已改用协议"),
		).toBe(true);
		const leakedHint = messages.some(
			(m) =>
				m.role === "user" &&
				(Array.isArray(m.content)
					? m.content.some((b) => b.type === "text" && b.text === HINT)
					: m.content === HINT),
		);
		expect(leakedHint).toBe(false);
	});

	it("guided 带 toolCall 的消息重采: assistantTextOnly 保留 toolCall(只去 thinking)", async () => {
		const HINT = "别刷屏";
		let callCount = 0;
		const streamFn = () => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				callCount++;
				let msg: AssistantMessage;
				if (callCount === 1) {
					// 退化: 有 toolCall + 正文刷屏 + thinking
					msg = assistant([
						{ type: "thinking", thinking: "想一下" },
						{ type: "text", text: `done done done done ${"done ".repeat(500)}` },
						{ type: "toolCall", id: "tc1", name: "Bash", arguments: { command: "true" } },
					]);
				} else {
					msg = assistant([{ type: "text", text: "好的" }]);
				}
				s.push({ type: "done", reason: "stop", message: msg });
			});
			return s;
		};
		const onAssistantResponse: AgentLoopConfig["onAssistantResponse"] = (_msg) => {
			return callCount === 1 ? { retry: true, retryHint: HINT } : undefined;
		};
		const seen: AgentMessage[][] = [];
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: (messages) => {
				seen.push([...messages]);
				return identityConverter(messages);
			},
			onAssistantResponse,
		};
		await agentLoop(
			[user("hi")],
			{ systemPrompt: "", messages: [], tools: [] },
			config,
			undefined,
			streamFn as any,
		).result();
		expect(callCount).toBe(2);
		const echo = seen[1][1] as AssistantMessage;
		// guided echo 保留 toolCall、剥离 thinking
		expect(echo.content.some((b) => b.type === "toolCall")).toBe(true);
		expect(echo.content.every((b) => b.type !== "thinking")).toBe(true);
	});

	it("per-turn 重试: 多 turn 各自退化→silent重试1次→正常, 各自独立(按 messageLength 重置预算)", async () => {
		// streamFn 4 次: t1退化 → t1重试正常(有toolCall) → executeToolCalls → t2退化 → t2重试正常(无toolCall,stop)
		let callCount = 0;
		const streamFn = () => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				callCount++;
				let msg: AssistantMessage;
				if (callCount === 1) msg = assistant([{ type: "text", text: "退化t1" }]);
				else if (callCount === 2)
					msg = assistant([
						{ type: "text", text: "正常t1" },
						{ type: "toolCall", id: "tc1", name: "mock", arguments: {} },
					]);
				else if (callCount === 3) msg = assistant([{ type: "text", text: "退化t2" }]);
				else msg = assistant([{ type: "text", text: "正常t2" }]);
				s.push({ type: "done", reason: "stop", message: msg });
			});
			return s;
		};
		// 钩子模拟 guard: 按 messageLength 区分 turn, 每 turn silent 预算 1。
		let lastLen = -1;
		let silentUsed = 0;
		const onAssistantResponse: AgentLoopConfig["onAssistantResponse"] = (msg, ctx) => {
			const len = ctx!.messageLength;
			if (len !== lastLen) {
				lastLen = len;
				silentUsed = 0;
			}
			const noToolCall = !(msg as AssistantMessage).content.some((c) => c.type === "toolCall");
			if (noToolCall && silentUsed < 1) {
				silentUsed++;
				return { retry: true };
			}
			return undefined;
		};
		const mockTool: AgentTool = {
			name: "mock",
			label: "mock",
			description: "mock",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
		};
		const context: AgentContext = { systemPrompt: "", messages: [], tools: [mockTool] };
		const config: AgentLoopConfig = { model: createModel(), convertToLlm: identityConverter, onAssistantResponse };
		const stream = agentLoop([user("hi")], context, config, undefined, streamFn as any);
		const messages = await stream.result();
		// 2 个 turn 各重试 1 次 → streamFn 调 4 次
		expect(callCount).toBe(4);
		const assistants = messages.filter((m) => m.role === "assistant");
		expect(assistants.length).toBe(2); // 正常t1 + 正常t2, 两个退化条目被 buffer 丢弃
	});
});

describe("streamAssistantResponseBuffered × 真 output-anomaly-guard(端到端集成)", () => {
	// 装载真 guard, 取其 output_check handler 作为 onAssistantResponse
	function loadGuardHandler() {
		const handlers: Record<string, (e: any) => any> = {};
		const pi = {
			on: (event: string, h: any) => {
				handlers[event] = h;
			},
		};
		outputAnomalyGuard(pi);
		return (msg: AssistantMessage) => handlers.output_check?.({ type: "output_check", message: msg });
	}

	it("reasoning(thinking) 重复 → 真 guard 返回 retry → buffer 重采1次, 退化条目丢弃, 接受正常", async () => {
		const guardCheck = loadGuardHandler();
		let callCount = 0;
		const streamFn = () => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				callCount++;
				let msg: AssistantMessage;
				if (callCount === 1) {
					// 退化: reasoning 51 行重复 + 有 toolCall(逼走 reasoning 重复分支而非无toolCall分支)
					const think = Array.from({ length: 51 }, () => "PERMANENTLY.").join("\n");
					msg = assistant([
						{ type: "thinking", thinking: think },
						{ type: "text", text: "正常回答" },
						{ type: "toolCall", id: "tc1", name: "mock", arguments: {} },
					]);
				} else {
					// 第2次正常(无 toolCall, stop): attempt=1=maxRetries 不再重采, 直接接受
					msg = assistant([{ type: "text", text: "好的" }]);
				}
				s.push({ type: "done", reason: "stop", message: msg });
			});
			return s;
		};
		const mockTool: AgentTool = {
			name: "mock",
			label: "mock",
			description: "mock",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
		};
		const context: AgentContext = { systemPrompt: "", messages: [], tools: [mockTool] };
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			onAssistantResponse: (msg) => guardCheck(msg as AssistantMessage),
		};
		const stream = agentLoop([user("hi")], context, config, undefined, streamFn as any);
		const messages = await stream.result();
		expect(callCount).toBe(2); // 真 guard 命中 reasoning 重复(call1 退化) → 重采一次; call2 为干净的无 toolCall 回答, 新 guard 不再钝化重采 → 直接接受(旧钝化兜底会多采一次到 3, 已去除)
		const assistants = messages.filter((m) => m.role === "assistant");
		expect(assistants.length).toBe(1); // 退化 reasoning 条目被 buffer 丢弃, 仅留最终正常 message
		expect((assistants[0] as AssistantMessage).content[0]).toMatchObject({ type: "text", text: "好的" });
	});
});

describe("streamAssistantResponseBuffered × 真 guard: length-resume(merge 续写 + 余量守卫)", () => {
	function loadGuardHandler() {
		const handlers: Record<string, (e: any) => any> = {};
		outputAnomalyGuard({
			on: (event: string, h: any) => {
				handlers[event] = h;
			},
		});
		return (msg: AssistantMessage) => handlers.output_check?.({ type: "output_check", message: msg });
	}
	function modelWith(contextWindow: number): Model<"openai-responses"> {
		return { ...createModel(), contextWindow };
	}
	// call1: length 截断(thinking 主导 + "Let me plan" 前缀, 无 toolCall) → 真 guard length-resume(keepThinking)
	function truncatedPlan(): AssistantMessage {
		return assistant(
			[
				{ type: "thinking", thinking: "x".repeat(40000) },
				{ type: "text", text: "Let me plan the implementation:" },
			],
			"length",
		);
	}

	it("余量充足(window 大)→ resume 续写, accept 把截断前半段(可见文本)并回 committed", async () => {
		const guardCheck = loadGuardHandler();
		let callCount = 0;
		const streamFn = () => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				callCount++;
				const msg = callCount === 1 ? truncatedPlan() : assistant([{ type: "text", text: "完成实现" }]); // 续写收尾(stop, 无 toolCall, 无行动意图 → accept)
				s.push({ type: "done", reason: "stop", message: msg });
			});
			return s;
		};
		const context: AgentContext = { systemPrompt: "", messages: [], tools: [] };
		const config: AgentLoopConfig = {
			model: modelWith(200000), // 余量充足 → 不阻断 resume
			convertToLlm: identityConverter,
			onAssistantResponse: (msg) => guardCheck(msg as AssistantMessage),
		};
		const messages = await agentLoop([user("hi")], context, config, undefined, streamFn as any).result();
		expect(callCount).toBe(2); // resume 一次后续写 accept
		const asst = messages.find((m) => m.role === "assistant") as AssistantMessage;
		const texts = asst.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text);
		expect(texts).toContain("Let me plan the implementation:"); // 截断前段可见文本并回
		expect(texts).toContain("完成实现"); // 续写段
	});

	it("余量不足(window 小 + 大 thinking 截断)→ 放弃本次 resume, accept 当前的截断消息(无重采)", async () => {
		const guardCheck = loadGuardHandler();
		let callCount = 0;
		const streamFn = () => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				callCount++;
				s.push({ type: "done", reason: "stop", message: truncatedPlan() });
			});
			return s;
		};
		const context: AgentContext = { systemPrompt: "", messages: [], tools: [] };
		const config: AgentLoopConfig = {
			model: createModel(), // contextWindow 8192 称不下 ~40k thinking → 无余量
			convertToLlm: identityConverter,
			onAssistantResponse: (msg) => guardCheck(msg as AssistantMessage),
		};
		const messages = await agentLoop([user("hi")], context, config, undefined, streamFn as any).result();
		expect(callCount).toBe(1); // 余量不足 → 不重采, 原样 accept 截断消息
		const asst = messages.find((m) => m.role === "assistant") as AssistantMessage;
		expect(
			asst.content.some(
				(b) => b.type === "text" && (b as { text: string }).text === "Let me plan the implementation:",
			),
		).toBe(true);
		// 未续写 → 不混入续写提示; resume hint 不入历史(只判 hint 泄漏, 入口 user("hi") 本就在消息里)
		expect(
			messages.some(
				(m) =>
					m.role === "user" &&
					(Array.isArray(m.content)
						? m.content.some((b) => b.type === "text" && /Pick up mid-thought/.test((b as { text: string }).text))
						: /Pick up mid-thought/.test(String(m.content ?? ""))),
			),
		).toBe(false);
	});

	it("resume 链被非 keepThinking 重试(premature)打断 → 不把前轮截断段并入不接续的完整回答", async () => {
		const guardCheck = loadGuardHandler();
		let callCount = 0;
		const streamFn = () => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				callCount++;
				let msg: AssistantMessage;
				if (callCount === 1)
					msg = truncatedPlan(); // length 截断 → keepThinking resume(累积截断前段)
				else if (callCount === 2)
					// 续写轮以 "let me check…" 收尾 → 真 guard premature-guided(非 keepThinking)→ 断链清掉累积的截断前段
					msg = assistant([{ type: "text", text: "Let me check the file:" }], "stop");
				else msg = assistant([{ type: "text", text: "完成实现" }], "stop"); // 新完整回答, accept
				s.push({ type: "done", reason: "stop", message: msg });
			});
			return s;
		};
		const context: AgentContext = { systemPrompt: "", messages: [], tools: [] };
		const config: AgentLoopConfig = {
			model: modelWith(200000),
			convertToLlm: identityConverter,
			onAssistantResponse: (msg) => guardCheck(msg as AssistantMessage),
		};
		const messages = await agentLoop([user("hi")], context, config, undefined, streamFn as any).result();
		expect(callCount).toBe(3); // length-resume(1) → premature-guided(2) → accept(3)
		const asst = messages.find((m) => m.role === "assistant") as AssistantMessage;
		const texts = asst.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text);
		expect(texts).toContain("完成实现"); // 当前轮完整回答
		// 续写链被 premature 打断后,截断前段不再并入 —— 不重复/不错搭
		expect(texts.some((t) => t.includes("Let me plan the implementation:"))).toBe(false);
		expect(texts.some((t) => t.includes("Let me check the file:"))).toBe(false); // premature 轮瞬态不入历史
	});

	it("thinking-only length(正文空 + thinking 吃满)→ 不回放截断 thinking, 只发'停思考、产出可见结果'提示", async () => {
		const guardCheck = loadGuardHandler();
		let callCount = 0;
		const requests: Message[][] = [];
		const streamFn = (_model: unknown, ctx: { messages: Message[] }) => {
			requests.push(ctx.messages);
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				callCount++;
				const msg =
					callCount === 1
						? assistant([{ type: "thinking", thinking: "x".repeat(4000) }], "length") // 典型形态
						: assistant([{ type: "text", text: "这里是可见结果" }]);
				s.push({ type: "done", reason: "stop", message: msg });
			});
			return s;
		};
		const context: AgentContext = { systemPrompt: "", messages: [], tools: [] };
		const config: AgentLoopConfig = {
			model: modelWith(200000),
			convertToLlm: identityConverter,
			onAssistantResponse: (msg) => guardCheck(msg as AssistantMessage),
		};
		const messages = await agentLoop([user("hi")], context, config, undefined, streamFn as any).result();
		expect(callCount).toBe(2); // thinking-only length → guided 一次后续写 accept
		// 第 2 次请求: 截断 thinking 不回放(keepThinking 未设 → assistantTextOnly 去 thinking → 空 content),
		// 只多一条 user 提示 —— 提示是"停思考、产出可见结果"而非续写文案。
		const second = requests[1] ?? [];
		const replayedThinking = second
			.filter((m) => m.role === "assistant")
			.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
			.some((b) => (b as { type?: string }).type === "thinking");
		expect(replayedThinking).toBe(false);
		const hint = second.at(-1);
		expect(hint?.role).toBe("user");
		expect(JSON.stringify(hint?.content)).toContain("no visible output");
		expect(JSON.stringify(hint?.content)).not.toContain("Pick up mid-thought");
		// accept: 只有续写的可见结果进 committed, 截断的 thinking 条目不进
		const assistants = messages.filter((m) => m.role === "assistant") as AssistantMessage[];
		expect(assistants).toHaveLength(1);
		expect(assistants[0]?.content[0]).toMatchObject({ type: "text", text: "这里是可见结果" });
	});
});

// ============================================================================
// provisional 预览通道: 实时流出 + message_discard 撤回 + 提交只认非 provisional start/end
// ============================================================================

/** 逐字流式 attempt: start → text_delta × N → done。 */
function streamTextDeltas(chunks: string[]): AssistantMessageEventStream {
	const s = createAssistantMessageEventStream();
	queueMicrotask(() => {
		let partial = assistant([{ type: "text", text: "" }]);
		s.push({ type: "start", partial });
		let text = "";
		for (const chunk of chunks) {
			text += chunk;
			partial = assistant([{ type: "text", text }]);
			s.push({ type: "text_delta", contentIndex: 0, delta: chunk, partial });
		}
		s.push({ type: "done", reason: "stop", message: partial });
	});
	return s;
}

/** 收集事件与最终消息(与 runOnce 同配置, 只是把 emit 流也收下来)。 */
async function runOnceWithEvents(
	streamFn: () => AssistantMessageEventStream,
	onAssistantResponse: AgentLoopConfig["onAssistantResponse"],
	model: Model<"openai-responses"> = createModel(),
): Promise<{ messages: AgentMessage[]; events: AgentEvent[] }> {
	const context: AgentContext = { systemPrompt: "", messages: [], tools: [] };
	const config: AgentLoopConfig = { model, convertToLlm: identityConverter, onAssistantResponse };
	const stream = agentLoop([user("hi")], context, config, undefined, streamFn as any);
	const events: AgentEvent[] = [];
	for await (const event of stream) events.push(event);
	const messages = await stream.result();
	return { messages, events };
}

/** 只取 assistant 侧的事件(滤掉 agent/turn 生命周期与 user 消息), 保持序列断言聚焦预览通道。 */
function assistantChannelEvents(events: AgentEvent[]): AgentEvent[] {
	return events.filter(
		(e) =>
			e.type === "message_discard" ||
			e.type === "message_update" ||
			((e.type === "message_start" || e.type === "message_end") && e.message.role === "assistant"),
	);
}

describe("provisional 预览通道 (实时流式 + discard 撤回)", () => {
	it("重采: attempt 以 provisional 实时流出, message_discard 撤回, accept 提交非 provisional start + end", async () => {
		let call = 0;
		const streamFn = () => streamTextDeltas(call++ === 0 ? ["bad", " text"] : ["good"]);
		const onAssistantResponse: AgentLoopConfig["onAssistantResponse"] = async () =>
			call === 1 ? { retry: true } : undefined;

		const { messages, events } = await runOnceWithEvents(streamFn, onAssistantResponse);
		const channel = assistantChannelEvents(events);
		expect(channel.map((e) => e.type)).toEqual([
			"message_start", // attempt 1 预览
			"message_update",
			"message_update",
			"message_discard", // 判退 → 撤回
			"message_start", // attempt 2 预览
			"message_update",
			"message_start", // accept 提交(近空 start)
			"message_update", // 提交流重放 delta
			"message_end", // 权威正文
		]);

		const starts = channel.filter((e) => e.type === "message_start");
		expect(starts.map((e) => (e as { provisional?: boolean }).provisional === true)).toEqual([true, true, false]);
		// 预览事件携带的是该 attempt 的 partial(渲染方据此实时显示)
		const firstPreviewText = (starts[0] as { message: AssistantMessage }).message.content[0];
		expect(firstPreviewText).toMatchObject({ type: "text", text: "" });
		// 预览 update 全部 provisional; 提交 start 近空(正文只在 message_end 落一次, JSON 轨迹不重复写)
		const updates = channel.filter((e) => e.type === "message_update");
		expect(updates.map((e) => (e as { provisional?: boolean }).provisional === true)).toEqual([
			true,
			true,
			true,
			false,
		]);
		const committedStart = starts[2] as { message: AssistantMessage };
		expect(committedStart.message.content).toEqual([]);
		expect(channel.filter((e) => e.type === "message_discard")).toEqual([
			{ type: "message_discard", reason: "retry", attempt: 1 },
		]);

		// 预览从未提交: 只有 accept 的 attempt 进 messages(退化 attempt 零污染)
		const assistants = messages.filter((m) => m.role === "assistant") as AssistantMessage[];
		expect(assistants).toHaveLength(1);
		expect(assistants[0]?.content[0]).toMatchObject({ type: "text", text: "good" });
		const committed = channel.at(-1) as { type: string; message: AssistantMessage };
		expect(committed.type).toBe("message_end");
		expect(committed.message.content[0]).toMatchObject({ type: "text", text: "good" });
	});

	it("length 续写: message_discard reason=resume, 最终提交并回截断前半段文本", async () => {
		let call = 0;
		const truncated = assistant([{ type: "text", text: "前半段" }], "length");
		const streamFn = () => {
			if (call++ === 0) {
				const s = createAssistantMessageEventStream();
				queueMicrotask(() => s.push({ type: "done", reason: "length", message: truncated }));
				return s;
			}
			return streamTextDeltas(["后半段"]);
		};
		const onAssistantResponse: AgentLoopConfig["onAssistantResponse"] = async () =>
			call === 1
				? { retry: true, retryHint: "Output token limit reached. Continue from the cut.", keepThinking: true }
				: undefined;

		// keepThinking 续写把截断 assistant 放回下一轮 INPUT, 需要窗口余量 → 大窗口模型。
		const { messages, events } = await runOnceWithEvents(streamFn, onAssistantResponse, {
			...createModel(),
			contextWindow: 200000,
		});
		expect(assistantChannelEvents(events).filter((e) => e.type === "message_discard")).toEqual([
			{ type: "message_discard", reason: "resume", attempt: 1 },
		]);
		const assistants = messages.filter((m) => m.role === "assistant") as AssistantMessage[];
		expect(assistants).toHaveLength(1);
		// 续写 accept 时把被弃截断段的可见文本并回 committed
		expect(assistants[0]?.content.map((b) => (b as { text?: string }).text)).toEqual(["前半段", "后半段"]);
	});
});
