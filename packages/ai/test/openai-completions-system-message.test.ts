import { beforeEach, describe, expect, it, vi } from "vitest";
import { stream as streamOpenAICompletions } from "../src/api/openai-completions.ts";
import type { Message, Model } from "../src/types.ts";

interface CapturedParams {
	messages: Array<{ role: string; content: string | unknown[] | null }>;
	tools?: unknown[];
}

const mockState = vi.hoisted(() => ({
	lastParams: undefined as CapturedParams | undefined,
}));

vi.mock("openai", () => {
	class FakeOpenAI {
		chat = {
			completions: {
				create: (params: CapturedParams) => {
					mockState.lastParams = params;
					const stream = {
						async *[Symbol.asyncIterator]() {
							yield {
								id: "chatcmpl-test",
								choices: [{ delta: {}, finish_reason: "stop" }],
								usage: {
									prompt_tokens: 1,
									completion_tokens: 1,
									prompt_tokens_details: { cached_tokens: 0 },
									completion_tokens_details: { reasoning_tokens: 0 },
								},
							};
						},
					};
					const promise = Promise.resolve(stream) as Promise<typeof stream> & {
						withResponse: () => Promise<{ data: typeof stream; response: { status: number; headers: Headers } }>;
					};
					promise.withResponse = async () => ({
						data: stream,
						response: { status: 200, headers: new Headers() },
					});
					return promise;
				},
			},
		};
	}
	return { default: FakeOpenAI };
});

const model: Model<"openai-completions"> = {
	id: "custom-test",
	name: "Custom Test",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "https://example.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 32000,
	compat: {},
};

async function capturePayload(messages: Message[]): Promise<CapturedParams> {
	await streamOpenAICompletions(model, { messages, tools: [] }, { apiKey: "test-key" }).result();
	if (!mockState.lastParams) throw new Error("Expected payload to be captured");
	return mockState.lastParams;
}

describe("openai-completions system role 透传(task reminder)", () => {
	beforeEach(() => {
		mockState.lastParams = undefined;
	});

	it("中段 system 消息原样透传为 role:system(不被丢弃、不降级为 user)", async () => {
		const ts = Date.now();
		const params = await capturePayload([
			{ role: "user", content: "start working", timestamp: ts },
			{ role: "system", content: "Remember to run the tests before finishing.", timestamp: ts },
			{ role: "user", content: "continue", timestamp: ts },
		]);
		// system 居中段 index 1,首尾为 user;原样透传 role:system 且内容不变(非降级 user、非丢弃)
		expect(params.messages[0].role).toBe("user");
		expect(params.messages[1].role).toBe("system");
		expect(params.messages[1].content).toBe("Remember to run the tests before finishing.");
		expect(params.messages[2].role).toBe("user");
	});

	it("array content 的 system 消息:text 块拼接后透传", async () => {
		const ts = Date.now();
		const params = await capturePayload([
			{ role: "user", content: "hi", timestamp: ts },
			{
				role: "system",
				content: [
					{ type: "text", text: "Remember to run the tests before finishing." },
					{ type: "text", text: "Here are the existing tasks:" },
				],
				timestamp: ts,
			},
			{ role: "user", content: "go", timestamp: ts },
		]);
		const sys = params.messages.find(
			(m) => m.role === "system" && typeof m.content === "string" && m.content.includes("Remember to run the tests"),
		);
		expect(sys).toBeDefined();
		expect(sys?.content).toBe("Remember to run the tests before finishing.\nHere are the existing tasks:");
	});

	it("空文本 system 消息不透传(无内容不产生噪音)", async () => {
		const ts = Date.now();
		const params = await capturePayload([
			{ role: "user", content: "hi", timestamp: ts },
			{ role: "system", content: "", timestamp: ts },
			{ role: "user", content: "go", timestamp: ts },
		]);
		expect(params.messages.filter((m) => m.role === "system")).toHaveLength(0);
	});
});
