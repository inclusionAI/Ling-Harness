// 中段 reminder 的回退线上形态单测:
// - 无中段 system 分支的 provider(Anthropic)把 SystemMessage 渲染成 user + <system-reminder>
//   (user + <system-reminder> 包裹), 再合并相邻 user
// - 支持中段 system 的 provider(openai-completions)透传由 openai-completions-system-message.test.ts 覆盖
import { describe, expect, it } from "vitest";
import { applySystemReminderFallback, mergeAdjacentUserMessages } from "../src/api/system-reminder.ts";
import { streamSimple } from "../src/compat.ts";
import type { AssistantMessage, Context, ImageContent, Message, Model, TextContent } from "../src/types.ts";

const image: ImageContent = { type: "image", data: "aGk=", mimeType: "image/png" };

const user = (content: string | (TextContent | ImageContent)[]): Message => ({
	role: "user",
	content,
	timestamp: 1,
});

const system = (content: string | (TextContent | ImageContent)[]): Message => ({
	role: "system",
	content,
	timestamp: 2,
});

function assistant(text: string): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 3,
	} as AssistantMessage;
}

describe("applySystemReminderFallback(user + system-reminder 形态)", () => {
	it("string content → user + <system-reminder> 包裹", () => {
		const out = applySystemReminderFallback([system("Remember to run the tests before finishing.")]);
		expect(out.length).toBe(1);
		expect(out[0].role).toBe("user");
		expect(out[0].content).toEqual([
			{ type: "text", text: "<system-reminder>\nRemember to run the tests before finishing.\n</system-reminder>" },
		]);
	});

	it("已包裹的 content 不重复包裹(幂等)", () => {
		const wrapped = "<system-reminder>\nkeep me\n</system-reminder>";
		const out = applySystemReminderFallback([system(wrapped)]);
		expect(out[0].content).toEqual([{ type: "text", text: wrapped }]);
	});

	it("数组 content: 文本块包裹, image 原样保留", () => {
		const out = applySystemReminderFallback([system([{ type: "text", text: "reminder" }, image])]);
		expect(out[0].role).toBe("user");
		expect(out[0].content).toEqual([
			{ type: "text", text: "<system-reminder>\nreminder\n</system-reminder>" },
			image,
		]);
	});

	it("空 system 内容维持 no-op, 不产出空 user 消息", () => {
		const out = applySystemReminderFallback([system(""), system([]), assistant("a")]);
		expect(out.map((m) => m.role)).toEqual(["assistant"]);
	});

	it("转换后与相邻 user 合并(接缝补 \\n, 块保持独立)", () => {
		const out = applySystemReminderFallback([system("reminder"), user("hello")]);
		expect(out.length).toBe(1);
		expect(out[0].role).toBe("user");
		expect(out[0].content).toEqual([
			{ type: "text", text: "<system-reminder>\nreminder\n</system-reminder>\n" },
			{ type: "text", text: "hello" },
		]);
	});

	it("被 assistant 隔开的 user 不合并(reminder 与 length-resume hint 的典型形态)", () => {
		const out = applySystemReminderFallback([user("hello"), assistant("truncated"), user("resume hint")]);
		expect(out.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
	});
});

describe("mergeAdjacentUserMessages", () => {
	it("相邻 user 合并, 接缝处前块补 \\n", () => {
		const out = mergeAdjacentUserMessages([user("first"), user("second")]);
		expect(out.length).toBe(1);
		expect(out[0].content).toEqual([
			{ type: "text", text: "first\n" },
			{ type: "text", text: "second" },
		]);
	});

	it("image 块按序保留, 仅 text/text 接缝补 \\n", () => {
		const out = mergeAdjacentUserMessages([user([image]), user("caption")]);
		expect(out[0].content).toEqual([image, { type: "text", text: "caption" }]);
	});
});

// ── provider 请求体校验: anthropic-messages ────────────────────────────────

interface AnthropicPayload {
	messages?: Array<{ role: string; content: string | Array<{ type: string; text?: string }> }>;
}

class PayloadCaptured extends Error {
	constructor() {
		super("payload captured");
		this.name = "PayloadCaptured";
	}
}

function makeModel(): Model<"anthropic-messages"> {
	return {
		id: "claude-sonnet-4-5",
		name: "Claude Sonnet 4.5",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "http://127.0.0.1:9/anthropic",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 1024,
	};
}

async function capturePayload(messages: Message[]): Promise<AnthropicPayload> {
	const context: Context = { messages };
	let captured: AnthropicPayload | undefined;
	const stream = streamSimple(makeModel(), context, {
		apiKey: "fake-key",
		onPayload: (payload) => {
			captured = payload as AnthropicPayload;
			throw new PayloadCaptured();
		},
	});
	await stream.result();
	if (!captured) throw new Error("Expected payload capture before request");
	return captured;
}

describe("anthropic-messages 中段 system → user 包裹回退", () => {
	it("system 提醒转 user + <system-reminder>, 并与相邻 user 合并成一条", async () => {
		const payload = await capturePayload([
			user("hello"),
			assistant("working"),
			system("Remember to run the tests before finishing."),
			user("next"),
		]);
		const messages = payload.messages ?? [];
		expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
		// toMatchObject: provider 会给末条 user 的末块补 cache_control, 只断言文本与顺序
		expect(messages[2].content).toMatchObject([
			{ type: "text", text: "<system-reminder>\nRemember to run the tests before finishing.\n</system-reminder>\n" },
			{ type: "text", text: "next" },
		]);
	});

	it("尾部 system 提醒单独成 user 消息(无相邻 user 时不合并)", async () => {
		const payload = await capturePayload([
			user("hello"),
			assistant("working"),
			system("Remember to run the tests before finishing."),
		]);
		const messages = payload.messages ?? [];
		expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
		expect(messages[2].content).toMatchObject([
			{ type: "text", text: "<system-reminder>\nRemember to run the tests before finishing.\n</system-reminder>" },
		]);
	});
});
