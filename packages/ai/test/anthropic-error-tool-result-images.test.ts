import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { stream as streamAnthropic } from "../src/api/anthropic-messages.ts";
import type { AssistantMessage, Context, ImageContent, Model, ToolResultMessage, Usage } from "../src/types.ts";

/**
 * #10794: Anthropic rejects error tool results whose content is not all text (HTTP 400), which
 * stalled sessions after a failed tool call that had shown an image. Images in error tool results
 * must be replaced with a text note, while successful tool results keep their images.
 */

const emptyUsage: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const image: ImageContent = { type: "image", mimeType: "image/png", data: "aGVsbG8=" };

function createModel(baseUrl: string): Model<"anthropic-messages"> {
	return {
		id: "claude-opus-4-8",
		name: "Claude Opus 4.8",
		api: "anthropic-messages",
		provider: "test-anthropic",
		baseUrl,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 32000,
	};
}

const assistantToolCall: AssistantMessage = {
	role: "assistant",
	content: [{ type: "toolCall", id: "toolu_1", name: "screenshot", arguments: {} }],
	api: "anthropic-messages",
	provider: "test-anthropic",
	model: "claude-opus-4-8",
	usage: emptyUsage,
	stopReason: "toolUse",
	timestamp: Date.now(),
};

function createContext(isError: boolean): Context {
	const toolResult: ToolResultMessage = {
		role: "toolResult",
		toolCallId: "toolu_1",
		toolName: "screenshot",
		content: [{ type: "text", text: isError ? "script failed" : "captured" }, image],
		isError,
		timestamp: Date.now(),
	};
	return {
		messages: [{ role: "user", content: "take a screenshot", timestamp: Date.now() }, assistantToolCall, toolResult],
	};
}

async function readRequestBody(request: IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

async function captureRequestMessages(isError: boolean): Promise<Record<string, unknown>[]> {
	let captured: Record<string, unknown>[] | undefined;
	const server = createServer(async (request, response: ServerResponse) => {
		const body = await readRequestBody(request);
		captured = body.messages as Record<string, unknown>[];
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address() as AddressInfo;

	try {
		const stream = streamAnthropic(createModel(`http://127.0.0.1:${address.port}`), createContext(isError), {
			apiKey: "test-key",
			cacheRetention: "none",
		});
		for await (const event of stream) {
			if (event.type === "done" || event.type === "error") break;
		}
	} finally {
		await new Promise<void>((resolve, reject) => {
			server.close((error) => (error ? reject(error) : resolve()));
		});
	}

	if (!captured) throw new Error("Anthropic request was not captured");
	return captured;
}

function getToolResultContent(messages: Record<string, unknown>[]): unknown {
	for (const message of messages) {
		const content = message.content;
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			if (typeof block === "object" && block !== null && (block as { type?: unknown }).type === "tool_result") {
				return (block as { content?: unknown }).content;
			}
		}
	}
	throw new Error("tool_result block not found in request");
}

describe("Anthropic error tool results with images", () => {
	it("replaces images in error tool results with a text note", async () => {
		const messages = await captureRequestMessages(true);
		// All-text content is collapsed to a plain string by convertContentBlocks.
		expect(getToolResultContent(messages)).toBe(
			"script failed\n[image omitted: error tool results cannot contain images]",
		);
	});

	it("keeps images in successful tool results", async () => {
		const messages = await captureRequestMessages(false);
		expect(getToolResultContent(messages)).toEqual([
			{ type: "text", text: "captured" },
			{ type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } },
		]);
	});
});
