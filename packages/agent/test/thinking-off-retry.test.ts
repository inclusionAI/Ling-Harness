import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Message,
	type Model,
	type UserMessage,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { agentLoop } from "../src/agent-loop.ts";
import type { AgentContext, AgentLoopConfig, AgentMessage, AgentTool } from "../src/types.ts";

// LingCode: guard 决策 thinkingOff(length 无可视输出耗尽后的关思考直出兜底轮)的请求级实现验证。
// 契约: thinkingOff 仅作用于该次 guided re-sample 请求 —— 下发的 options.reasoning 被覆盖为
// undefined(qwen 链 wire 参数 enable_thinking=false / zai 链 thinking disabled), 后续请求(普通
// guided 重采或下一 turn)恢复 config.reasoning。由 pendingCorrection 生命周期保证, 无跨 turn
// 状态: 兜底决策被消费即净, config/history 均不携带 override。

function createModel(): Model<"openai-responses"> {
	return {
		id: "mock",
		name: "mock",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 2048,
	};
}

function createAssistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

function createUserMessage(text: string): UserMessage {
	return { role: "user", content: text, timestamp: Date.now() };
}

function identityConverter(messages: AgentMessage[]): Message[] {
	return messages.filter((m) => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[];
}

describe("guided thinkingOff re-sample", () => {
	// 每个用例: 按序返回 decisions[i] 的 guard + 捕获每次请求 reasoning 的 streamFn。
	function makeHarness(decisions: Array<Record<string, unknown> | undefined>) {
		let guardCalls = 0;
		const seenReasoning: (unknown | undefined)[] = [];
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			reasoning: "medium",
			onAssistantResponse: () => {
				const decision = decisions[guardCalls];
				guardCalls++;
				return decision ?? {};
			},
		};
		const streamFn = (_model: unknown, _ctx: unknown, options?: { reasoning?: unknown }) => {
			seenReasoning.push(options?.reasoning);
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				// 始终返回无 toolCall 的正常响应, 决策序列由 decisions 驱动
				stream.push({
					type: "done",
					reason: "stop",
					message: createAssistantMessage([{ type: "text", text: "no tool call" }]),
				});
			});
			return stream;
		};
		return { config, streamFn, seenReasoning };
	}

	it("thinkingOff 决策 → 仅该次重采请求 reasoning 被覆盖为 undefined", async () => {
		const { config, streamFn, seenReasoning } = makeHarness([
			{ retry: true, retryHint: "reasoning is off this round", thinkingOff: true },
		]);
		const context: AgentContext = { systemPrompt: "", messages: [], tools: [] };
		const stream = agentLoop([createUserMessage("hi")], context, config, undefined, streamFn);
		await stream.result();

		expect(seenReasoning.length).toBe(2);
		expect(seenReasoning[0]).toBe("medium"); // 首轮照常
		expect(seenReasoning[1]).toBeUndefined(); // thinkingOff: 该次请求强制关思考
		expect(config.reasoning).toBe("medium"); // config 未被 mutate(override 只作用于本次请求)
	});

	it("无 thinkingOff 的 guided 重采保留 config.reasoning(对照)", async () => {
		const { config, streamFn, seenReasoning } = makeHarness([{ retry: true, retryHint: "re-issue" }]);
		const context: AgentContext = { systemPrompt: "", messages: [], tools: [] };
		const stream = agentLoop([createUserMessage("hi")], context, config, undefined, streamFn);
		await stream.result();

		expect(seenReasoning[0]).toBe("medium");
		expect(seenReasoning[1]).toBe("medium"); // 普通 guided 不动 reasoning
	});

	it("thinkingOff 的重采请求剥离历史 thinking 块(第三方网关 thinking-开关一致性校验防 400), 会话状态原样", async () => {
		// 首轮前在 context 里放一条"已接受的含思考历史"(跨 turn 场景的最小化替代: guard 对 turn 前历史不再剥)
		const historyWithThinking = createAssistantMessage([
			{ type: "thinking", thinking: "earlier accepted reasoning" },
			{ type: "text", text: "earlier answer" },
		]);
		const seenContents: unknown[] = [];
		let guardCalls = 0;
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			reasoning: "medium",
			// 首次决策 thinkingOff 兜底重采一次;之后 accept(无条件 retry 会无界重采 → worker OOM)
			onAssistantResponse: () =>
				guardCalls++ === 0 ? { retry: true, retryHint: "reasoning is off this round", thinkingOff: true } : {},
		};
		const streamFn = (_model: unknown, ctx: { messages?: unknown }) => {
			seenContents.push(ctx?.messages);
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({
					type: "done",
					reason: "stop",
					message: createAssistantMessage([{ type: "text", text: "no tool call" }]),
				});
			});
			return stream;
		};
		const context: AgentContext = {
			systemPrompt: "",
			messages: [historyWithThinking],
			tools: [],
		};
		const stream = agentLoop([createUserMessage("hi")], context, config, undefined, streamFn);
		await stream.result();

		// 首请求带历史 thinking(disabled 语义:只剥 thinkingOff 的重采请求)
		const first = seenContents[0] as Array<{ content?: Array<{ type?: string }> }>;
		expect((first ?? []).some((m) => Array.isArray(m.content) && m.content.some((b) => b?.type === "thinking"))).toBe(
			true,
		);
		// second 次请求(thinkingOff 重采)不带任何 thinking 块
		const second = seenContents[1] as Array<{ content?: Array<{ type?: string }> }>;
		expect(
			(second ?? []).some((m) => Array.isArray(m.content) && m.content.some((b) => b?.type === "thinking")),
		).toBe(false);
		// 会话状态原样:context.messages 的历史 thinking 块未被 mutate
		const firstHistory = context.messages[0] as AssistantMessage | undefined;
		expect(firstHistory?.content?.some((b) => b.type === "thinking")).toBe(true);
	});

	it("thinkingOff 重采之后的下一个请求恢复 reasoning(兜底仅一次, 不粘性)", async () => {
		const { config, streamFn, seenReasoning } = makeHarness([
			{ retry: true, retryHint: "reasoning is off this round", thinkingOff: true },
			{ retry: true, retryHint: "re-issue" },
		]);
		const context: AgentContext = { systemPrompt: "", messages: [], tools: [] };
		const stream = agentLoop([createUserMessage("hi")], context, config, undefined, streamFn);
		await stream.result();

		expect(seenReasoning.length).toBe(3);
		expect(seenReasoning[0]).toBe("medium"); // 首轮
		expect(seenReasoning[1]).toBeUndefined(); // thinkingOff 兜底轮
		expect(seenReasoning[2]).toBe("medium"); // 后续普通 guided 恢复 session reasoning
	});

	it("thinkingOff 重采之后紧跟 silent 重采 → 不残留(第 3 次请求 reasoning 恢复)", async () => {
		const { config, streamFn, seenReasoning } = makeHarness([
			{ retry: true, retryHint: "reasoning is off this round", thinkingOff: true },
			{ retry: true }, // silent: 相同 messages 重采
		]);
		const context: AgentContext = { systemPrompt: "", messages: [], tools: [] };
		const stream = agentLoop([createUserMessage("hi")], context, config, undefined, streamFn);
		await stream.result();

		expect(seenReasoning.length).toBe(3);
		expect(seenReasoning[1]).toBeUndefined(); // thinkingOff 轮
		expect(seenReasoning[2]).toBe("medium"); // silent 轮清空 pendingCorrection → reasoning 恢复
	});

	it("跨 turn 恢复: thinkingOff 只作用于本 turn 的重采, 下一 turn 首个请求回到 config.reasoning", async () => {
		const toolSchema = Type.Object({ value: Type.String() });
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};
		const context: AgentContext = { systemPrompt: "", messages: [], tools: [tool] };
		const seenReasoning: (unknown | undefined)[] = [];
		let callIndex = 0;
		const streamFn = (_model: unknown, _ctx: unknown, options?: { reasoning?: unknown }) => {
			seenReasoning.push(options?.reasoning);
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				if (callIndex === 0) {
					// turn 1 首轮: 普通响应(stop, 无 toolCall), 由 guard 判为 thinkingOff 兜底轮
					stream.push({
						type: "done",
						reason: "stop",
						message: createAssistantMessage([{ type: "text", text: "no tool call" }]),
					});
				} else if (callIndex === 1) {
					// turn 1 兜底轮产物: 真实 toolCall → 执行后推进 turn 2
					stream.push({
						type: "done",
						reason: "toolUse",
						message: createAssistantMessage(
							[{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "hello" } }],
							"toolUse",
						),
					});
				} else {
					// turn 2: 终止
					stream.push({
						type: "done",
						reason: "stop",
						message: createAssistantMessage([{ type: "text", text: "done" }]),
					});
				}
				callIndex++;
			});
			return stream;
		};
		let guardCalls = 0;
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			reasoning: "medium",
			onAssistantResponse: () => {
				guardCalls++;
				return guardCalls === 1 ? { retry: true, retryHint: "reasoning is off this round", thinkingOff: true } : {};
			},
		};
		const stream = agentLoop([createUserMessage("hi")], context, config, undefined, streamFn);
		await stream.result();

		expect(seenReasoning.length).toBe(3);
		expect(seenReasoning[0]).toBe("medium"); // turn 1 首轮
		expect(seenReasoning[1]).toBeUndefined(); // turn 1 thinkingOff 兜底轮
		expect(seenReasoning[2]).toBe("medium"); // turn 2 首个请求: 跨 turn 无残留
	});
});
