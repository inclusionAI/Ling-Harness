// convertToLlm 的归一化单测:
// - 中段 role:"system" 提醒原样透传(线上形态由 provider 决定: 支持中段 system 的透传,
//   anthropic-messages 走 user + <system-reminder> 回退形态, 见 packages/ai/test/system-reminder.test.ts)
// - 相邻 user 消息合并成一条
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent, UserMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { convertToLlm } from "../src/core/messages.ts";

function user(content: string | (TextContent | ImageContent)[]): AgentMessage {
	return { role: "user", content, timestamp: 1 } as UserMessage;
}

function system(content: string | (TextContent | ImageContent)[]): AgentMessage {
	return { role: "system", content, timestamp: 2 };
}

function assistant(text: string): AgentMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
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
		stopReason: "stop",
		timestamp: 3,
	} as AgentMessage;
}

const image: ImageContent = { type: "image", data: "aGk=", mimeType: "image/png" };

describe("convertToLlm system 提醒原样透传(线上形态交给 provider)", () => {
	it("system role 与内容保持不变(openai-completions/mistral 中段 system 分支)", () => {
		const out = convertToLlm([system("Remember to run the tests before finishing.")]);
		expect(out.length).toBe(1);
		expect(out[0].role).toBe("system");
		expect(out[0].content).toBe("Remember to run the tests before finishing.");
	});

	it("数组 content(文本 + image)原样保留", () => {
		const out = convertToLlm([system([{ type: "text", text: "reminder" }, image])]);
		expect(out[0].role).toBe("system");
		expect(out[0].content).toEqual([{ type: "text", text: "reminder" }, image]);
	});

	it("system 不与相邻 user 合并(role 不同)", () => {
		const out = convertToLlm([system("reminder"), user("hello")]);
		expect(out.map((m) => m.role)).toEqual(["system", "user"]);
	});

	it("被 assistant 隔开的 system 位置不变", () => {
		const out = convertToLlm([system("r1"), assistant("a"), system("r2")]);
		expect(out.map((m) => m.role)).toEqual(["system", "assistant", "system"]);
	});
});

describe("convertToLlm 相邻 user 消息合并", () => {
	it("相邻 user 合并成一条, 接缝处前块补 \\n, 块保持独立", () => {
		const out = convertToLlm([user("first"), user("second")]);
		expect(out.length).toBe(1);
		expect(out[0].role).toBe("user");
		expect(out[0].content).toEqual([
			{ type: "text", text: "first\n" },
			{ type: "text", text: "second" },
		]);
	});

	it("三条连续 user 依次合并", () => {
		const out = convertToLlm([user("a"), user("b"), user("c")]);
		expect(out.length).toBe(1);
		expect(out[0].content).toEqual([
			{ type: "text", text: "a\n" },
			{ type: "text", text: "b\n" },
			{ type: "text", text: "c" },
		]);
	});

	it("被 assistant 隔开的 user 不合并(reminder 与 length-resume hint 的典型形态)", () => {
		const out = convertToLlm([user("hello"), assistant("truncated"), user("resume hint")]);
		expect(out.length).toBe(3);
		expect(out.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
	});

	it("image 块按序保留, 仅 text/text 接缝补 \\n", () => {
		const out = convertToLlm([user([image]), user("caption")]);
		expect(out.length).toBe(1);
		expect(out[0].content).toEqual([image, { type: "text", text: "caption" }]);
	});

	it("后块以 image 开头时前块不补 \\n", () => {
		const out = convertToLlm([user("text"), user([image, { type: "text", text: "after" }])]);
		expect(out[0].content).toEqual([{ type: "text", text: "text" }, image, { type: "text", text: "after" }]);
	});
});
