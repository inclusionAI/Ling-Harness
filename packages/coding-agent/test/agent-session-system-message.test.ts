/**
 * 回归:run 内 sendSystemMessage 必须到达后续 LLM 请求。
 *
 * 根因(审计发现):run 启动时 createContextSnapshot 是快照,run 内
 * _appendSystemMessage 只写 agent.state 一轨;agent-loop 每 turn 用 context.messages,
 * 从不回读 state → mid-run 注入的 system 消息(task reminder)永远进不了 LLM 请求。
 *
 * 修复:_installAgentNextTurnRefresh 在 turn 边界无条件回灌 state.messages。
 * 本测试用可记录 llmContext 的 fake streamFn 驱动同一 run 内两次 LLM 调用,
 * 第 1 次调用时(streaming 中)注入 sendSystemMessage,断言第 2 次请求的
 * messages 含该 system 消息(convertToLlm 透传;线上形态由 provider 决定,
 * anthropic-messages 的回退形态见 packages/ai/test/system-reminder.test.ts)。
 */

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type AgentTool } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Message,
	type Model,
} from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentSession, type AgentSessionEvent } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { convertToLlm } from "../src/core/messages.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader } from "./utilities.ts";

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

const createAssistantMessage = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]) =>
	({
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "openai",
		model: "mock",
		usage: createUsage(),
		stopReason,
		timestamp: Date.now(),
	}) as AssistantMessage;

const echoToolSchema = Type.Object({ value: Type.String() });
const echoTool: AgentTool<typeof echoToolSchema, { value: string }> = {
	name: "echo",
	label: "Echo",
	description: "Echo tool",
	parameters: echoToolSchema,
	async execute(_toolCallId, params) {
		return {
			content: [{ type: "text" as const, text: `echoed: ${params.value}` }],
			details: { value: params.value },
		};
	},
};

describe("AgentSession mid-run sendSystemMessage reaches next LLM request", () => {
	let session: AgentSession;
	let tempDir: string;
	let events: AgentSessionEvent[];
	/** 每次 LLM 调用(convertToLlm 之后)的请求 messages */
	let requests: Message[][];

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-sysmsg-test-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
		events = [];
		requests = [];
	});

	afterEach(() => {
		if (session) {
			session.dispose();
		}
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true });
		}
	});

	async function createSession(onFirstCall: () => Promise<void> | void) {
		const model = getModel("anthropic", "claude-sonnet-4-5");
		let callIndex = 0;
		const streamFn = async (_model: Model<any>, context: { messages: Message[] }) => {
			requests.push(context.messages.map((m) => ({ ...m })));
			const stream = createAssistantMessageEventStream();
			if (callIndex === 0) {
				// streaming 中注入(defer 到 turn_end flush)
				await onFirstCall();
				queueMicrotask(() => {
					stream.push({
						type: "done",
						reason: "toolUse",
						message: createAssistantMessage(
							[
								{
									type: "toolCall",
									id: "tool-1",
									name: "echo",
									arguments: { value: "hello" },
								},
							],
							"toolUse",
						),
					});
				});
			} else {
				queueMicrotask(() => {
					stream.push({
						type: "done",
						reason: "stop",
						message: createAssistantMessage([{ type: "text", text: "done" }], "stop"),
					});
				});
			}
			callIndex++;
			return stream;
		};

		const agent = new Agent({
			streamFn,
			convertToLlm,
			initialState: {
				model,
				systemPrompt: "You are a helpful assistant. Be concise.",
				tools: [echoTool],
			},
		});

		const sessionManager = SessionManager.inMemory();
		const settingsManager = SettingsManager.create(tempDir, tempDir);
		const authStorage = AuthStorage.inMemory({ anthropic: { type: "api_key", key: "test-key" } });
		const modelRegistry = await createModelRegistry(authStorage);

		session = new AgentSession({
			agent,
			sessionManager,
			settingsManager,
			cwd: tempDir,
			modelRuntime: getModelRuntime(modelRegistry),
			resourceLoader: createTestResourceLoader(),
		});

		session.subscribe((event) => {
			events.push(event);
		});

		return session;
	}

	it("第 1 次 LLM 调用中 sendSystemMessage → 第 2 次请求 messages 含该 system 消息", async () => {
		const REMINDER = "Remember to run the tests before finishing. [test reminder]";
		await createSession(async () => {
			await session.sendSystemMessage(REMINDER);
		});

		await session.prompt("echo something");
		await session.agent.waitForIdle();

		// 同一 run 内两次 LLM 调用(第一次 toolUse → 工具 → 第二次收尾)
		expect(requests.length).toBe(2);

		// 第一次请求不含 reminder(注入发生在该请求已发出之后)
		const firstHit = requests[0].filter(
			(m) => m.role === "system" && JSON.stringify(m.content).includes("test reminder"),
		);
		expect(firstHit.length).toBe(0);

		// 第二次请求必须带上(defer → turn_end flush → turn 边界回灌 state)。
		// convertToLlm 透传 role:"system";线上形态由 provider 决定(openai-completions 透传,
		// anthropic-messages 转 user + <system-reminder> —— 见 pi-ai system-reminder 测试)。
		const secondHit = requests[1].filter(
			(m) => m.role === "system" && JSON.stringify(m.content).includes("test reminder"),
		);
		expect(secondHit.length).toBe(1);
		expect(secondHit[0].content).toBe(REMINDER);

		// state 与 session 事件流也持有该消息(持久化轨道不受影响)
		const stateHit = session.agent.state.messages.filter(
			(m) => m.role === "system" && JSON.stringify((m as { content?: unknown }).content).includes("test reminder"),
		);
		expect(stateHit.length).toBe(1);
		const eventHit = events.filter((e) => e.type === "message_end" && e.message.role === "system");
		expect(eventHit.length).toBe(1);
	});
});
