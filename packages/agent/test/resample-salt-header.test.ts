import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Message,
	type Model,
	type UserMessage,
} from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { agentLoop } from "../src/agent-loop.ts";
import type { AgentContext, AgentLoopConfig, AgentMessage } from "../src/types.ts";

// LingCode: 重采盐(x-resample 头)的聚焦验证。
// 背景:某些网关会缓存/去重完全相同的请求,把逐字节相同的重采请求原样返回上次结果,
// 使 output-anomaly-guard 的重采被完全中和。修复:每次重采(silent 或 guided)
// 都给请求注入 x-resample: <n> 头,使第 n 次重采成为独立请求。
// guided 也需要盐,因为被回放的 badAssistant 在
// openai-completions 上可能被整条丢弃(thinking-only 无 text/toolCall),此时
// body 与上一次逐字节相同。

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

describe("re-sample salt header", () => {
	it("injects x-resample: 1 on silent re-sample, not on the first attempt", async () => {
		const context: AgentContext = { systemPrompt: "", messages: [], tools: [] };
		// guard:第一次 silent 重采(无 hint),第二次放行
		let guardCalls = 0;
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			onAssistantResponse: () => {
				guardCalls++;
				return guardCalls === 1 ? { retry: true } : {};
			},
		};

		const seenHeaders: (Record<string, string | null> | undefined)[] = [];
		const streamFn = (_model: unknown, _ctx: unknown, options?: { headers?: Record<string, string | null> }) => {
			seenHeaders.push(options?.headers);
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				// 始终返回无 toolCall 的响应(guard 第一次会判 silent 重采)
				stream.push({
					type: "done",
					reason: "stop",
					message: createAssistantMessage([{ type: "text", text: "no tool call" }]),
				});
			});
			return stream;
		};

		const stream = agentLoop([createUserMessage("hi")], context, config, undefined, streamFn);
		await stream.result();

		expect(guardCalls).toBe(2);
		expect(seenHeaders.length).toBe(2);
		expect(seenHeaders[0]?.["x-resample"]).toBeUndefined();
		expect(seenHeaders[1]?.["x-resample"]).toBe("1");
	});

	it("injects x-resample on guided re-sample too, incrementing per attempt", async () => {
		const context: AgentContext = { systemPrompt: "", messages: [], tools: [] };
		// guard:第 1 次 guided(带 hint),第 2 次 silent,第 3 次放行
		let guardCalls = 0;
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: identityConverter,
			onAssistantResponse: () => {
				guardCalls++;
				if (guardCalls === 1) return { retry: true, retryHint: "请重新生成" };
				if (guardCalls === 2) return { retry: true };
				return {};
			},
		};

		const seenHeaders: (Record<string, string | null> | undefined)[] = [];
		const streamFn = (_model: unknown, _ctx: unknown, options?: { headers?: Record<string, string | null> }) => {
			seenHeaders.push(options?.headers);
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

		const stream = agentLoop([createUserMessage("hi")], context, config, undefined, streamFn);
		await stream.result();

		expect(guardCalls).toBe(3);
		expect(seenHeaders.length).toBe(3);
		expect(seenHeaders[0]?.["x-resample"]).toBeUndefined();
		expect(seenHeaders[1]?.["x-resample"]).toBe("1"); // guided 重采也带盐
		expect(seenHeaders[2]?.["x-resample"]).toBe("2"); // 每次重采递增, 同一请求的传输层 retry 仍用同值
	});
});
