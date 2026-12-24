/**
 * 回归: task-reminder(周期提醒)与 stopReason=length 续写提示撞一块时的 wire 形态。
 *
 * - length 截断 → output guard resume-guided: 请求内瞬态追加 [截断 assistant, user(hint)],
 *   hint 不落历史(agent-loop pendingCorrection)。
 * - streaming 中 sendSystemMessage 的 reminder defer 到 turn_end, accept 后落 state;
 *   下一条请求里 convertToLlm 透传 role:"system"(线上由 provider 决定: 支持中段 system 的透传,
 *   anthropic-messages 走 user + <system-reminder> 回退形态)。
 */
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Message,
	type Model,
} from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentSession } from "../src/core/agent-session.ts";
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

function textOf(message: Message): string {
	return typeof message.content === "string"
		? message.content
		: message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

describe("task reminder × length 续写撞一块", () => {
	let session: AgentSession;
	let tempDir: string;
	let requests: Message[][];
	const REMINDER = "Remember to run the tests before finishing. [collision reminder]";
	const RESUME_HINT = "Output token limit reached. Continue from where the cut happened.";

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-reminder-length-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
		requests = [];
	});

	afterEach(() => {
		if (session) session.dispose();
		if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true });
	});

	async function createSession() {
		const model = getModel("anthropic", "claude-sonnet-4-5");
		let callIndex = 0;
		const streamFn = async (_model: Model<any>, context: { messages: Message[] }) => {
			requests.push(context.messages.map((m) => ({ ...m })));
			const stream = createAssistantMessageEventStream();
			const idx = callIndex++;
			if (idx === 0) {
				// streaming 中注入 reminder: sendSystemMessage 走 defer 分支(_pendingSystemMessages)
				await session.sendSystemMessage(REMINDER);
			}
			queueMicrotask(() => {
				if (idx === 0) {
					// 截断轮: 产出 length stop;reminder 在同一轮 streaming 中入队(defer 到 turn_end)
					stream.push({
						type: "done",
						reason: "stop",
						message: createAssistantMessage([{ type: "text", text: "half of an answer..." }], "length"),
					});
				} else if (idx === 1) {
					// resume 续写轮: 正常收尾
					stream.push({
						type: "done",
						reason: "stop",
						message: createAssistantMessage([{ type: "text", text: "rest of the answer" }], "stop"),
					});
				} else {
					stream.push({
						type: "done",
						reason: "stop",
						message: createAssistantMessage([{ type: "text", text: "ack" }], "stop"),
					});
				}
			});
			return stream;
		};

		const agent = new Agent({
			streamFn,
			convertToLlm,
			initialState: { model, systemPrompt: "sys", tools: [] },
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

		// guard-like hook: length → resume-guided(keepThinking), 与 output-anomaly-guard 同决策形状
		session.agent.onAssistantResponse = (msg) =>
			msg.stopReason === "length" ? { retry: true, retryHint: RESUME_HINT, keepThinking: true } : undefined;

		return session;
	}

	it("resume 请求: [截断 assistant, user(hint)] 瞬态; reminder 落 state 后下一条请求以 system 透传(不与新 prompt 合并)", async () => {
		await createSession();

		await session.prompt("hello");
		await session.agent.waitForIdle();

		expect(requests.length).toBe(2);

		// 截断请求: 无 reminder(注入发生在其后)
		expect(requests[0].some((m) => textOf(m).includes("collision reminder"))).toBe(false);

		// resume 请求: 瞬态 [user, assistant(截断), user(hint)];hint 是独立 user 消息且未包裹
		expect(requests[1].map((m) => m.role)).toEqual(["user", "assistant", "user"]);
		expect(textOf(requests[1][2])).toBe(RESUME_HINT);
		expect(textOf(requests[1][2])).not.toContain("<system-reminder>");
		expect(requests[1].some((m) => m.role === "system")).toBe(false);
		expect(requests[1].some((m) => textOf(m).includes("collision reminder"))).toBe(false);

		// accept 后: 截断前半段并回 assistant; reminder 以 SystemMessage 持久化在 assistant 之后
		const state = session.agent.state.messages;
		expect(state.map((m) => m.role)).toEqual(["user", "assistant", "system"]);
		expect(textOf(state[1] as Message)).toBe("half of an answer...rest of the answer");
		expect(textOf(state[2] as Message)).toBe(REMINDER);
		expect(state.some((m) => textOf(m as Message).includes(RESUME_HINT))).toBe(false);

		// 下一轮: convertToLlm 透传 system(线上形态由 provider 决定), system 与相邻 user 不合并
		await session.prompt("next");
		await session.agent.waitForIdle();
		expect(requests.length).toBe(3);
		const third = requests[2];
		expect(third.map((m) => m.role)).toEqual(["user", "assistant", "system", "user"]);
		expect(textOf(third[2])).toBe(REMINDER);
		expect(textOf(third[3])).toBe("next");
	});
});
