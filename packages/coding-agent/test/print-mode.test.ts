import type { AssistantMessage, ImageContent } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { waitForRawStdoutBackpressure } from "../src/core/output-guard.ts";
import type { SessionShutdownEvent } from "../src/index.ts";
import { runPrintMode } from "../src/modes/print-mode.ts";

type EmitEvent = SessionShutdownEvent;

type FakeExtensionRunner = {
	hasHandlers: (eventType: string) => boolean;
	emit: ReturnType<typeof vi.fn<(event: EmitEvent) => Promise<void>>>;
};

type FakeSession = {
	sessionManager: { getHeader: () => object | undefined };
	agent: { waitForIdle: () => Promise<void>; subscribe: ReturnType<typeof vi.fn> };
	state: { messages: AssistantMessage[] };
	extensionRunner: FakeExtensionRunner;
	bindExtensions: ReturnType<typeof vi.fn>;
	subscribe: ReturnType<typeof vi.fn>;
	prompt: ReturnType<typeof vi.fn>;
	reload: ReturnType<typeof vi.fn>;
};

type FakeRuntimeHost = {
	session: FakeSession;
	newSession: ReturnType<typeof vi.fn>;
	fork: ReturnType<typeof vi.fn>;
	switchSession: ReturnType<typeof vi.fn>;
	dispose: ReturnType<typeof vi.fn>;
	setRebindSession: ReturnType<typeof vi.fn>;
};

function createAssistantMessage(options?: {
	text?: string;
	stopReason?: AssistantMessage["stopReason"];
	errorMessage?: string;
}): AssistantMessage {
	return {
		role: "assistant",
		content: options?.text ? [{ type: "text", text: options.text }] : [],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-4o-mini",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: options?.stopReason ?? "stop",
		errorMessage: options?.errorMessage,
		timestamp: Date.now(),
	};
}

function createRuntimeHost(assistantMessage: AssistantMessage): FakeRuntimeHost {
	const extensionRunner: FakeExtensionRunner = {
		hasHandlers: (eventType: string) => eventType === "session_shutdown",
		emit: vi.fn(async () => {}),
	};

	const state = { messages: [assistantMessage] };

	const session: FakeSession = {
		sessionManager: { getHeader: () => undefined },
		agent: { waitForIdle: async () => {}, subscribe: vi.fn(() => () => {}) },
		state,
		extensionRunner,
		bindExtensions: vi.fn(async () => {}),
		subscribe: vi.fn(() => () => {}),
		prompt: vi.fn(async () => {}),
		reload: vi.fn(async () => {}),
	};

	return {
		session,
		newSession: vi.fn(async () => undefined),
		fork: vi.fn(async () => ({ selectedText: "" })),
		switchSession: vi.fn(async () => undefined),
		dispose: vi.fn(async () => {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		}),
		setRebindSession: vi.fn(),
	};
}

afterEach(() => {
	vi.restoreAllMocks();
	delete process.env.PI_LOG_STREAMING;
});

/**
 * Capture what print mode writes to stdout. The callback must be invoked: raw stdout writes
 * resolve only when the write callback fires, so a bare `() => true` mock hangs the flush.
 */
function captureStdout(): string[] {
	const written: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation(((
		chunk: string | Uint8Array,
		encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
		callback?: (error?: Error | null) => void,
	) => {
		const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
		written.push(String(chunk));
		done?.();
		return true;
	}) as typeof process.stdout.write);
	return written;
}

describe("runPrintMode", () => {
	it("emits session_shutdown in text mode", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		const { session } = runtimeHost;
		const images: ImageContent[] = [{ type: "image", mimeType: "image/png", data: "abc" }];

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "Say done",
			initialImages: images,
		});

		expect(exitCode).toBe(0);
		expect(session.prompt).toHaveBeenCalledWith("Say done", { images });
		expect(session.extensionRunner.emit).toHaveBeenCalledTimes(1);
		expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
	});

	it("emits session_shutdown in json mode", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		const { session } = runtimeHost;

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "json",
			messages: ["hello"],
		});

		expect(exitCode).toBe(0);
		expect(session.prompt).toHaveBeenCalledWith("hello");
		expect(session.extensionRunner.emit).toHaveBeenCalledTimes(1);
		expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
	});

	it("json 模式默认过滤 provisional 预览与 message_discard(轨迹只含已提交消息)", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		const { session } = runtimeHost;
		let listener: ((event: unknown) => void) | undefined;
		(session.subscribe as ReturnType<typeof vi.fn>).mockImplementation((cb: (event: unknown) => void) => {
			listener = cb;
			return () => {};
		});
		const stdout = captureStdout();

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "json",
		});
		expect(exitCode).toBe(0);
		expect(listener).toBeDefined();

		const committed = createAssistantMessage({ text: "done" });
		// 模拟 guarded 流式: 预览 start/update → discard → 提交 start/update/end
		listener?.({ type: "message_start", message: committed, provisional: true });
		listener?.({
			type: "message_update",
			message: committed,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "done" },
			provisional: true,
		});
		listener?.({ type: "message_discard", reason: "retry", attempt: 1 });
		listener?.({ type: "message_start", message: committed });
		listener?.({
			type: "message_update",
			message: committed,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "done" },
		});
		listener?.({ type: "message_end", message: committed });
		await waitForRawStdoutBackpressure();

		const lines = stdout
			.join("")
			.trim()
			.split("\n")
			.filter((line) => line.length > 0)
			.map((line) => JSON.parse(line) as { type: string });
		// 预览/撤回被过滤, 提交序列保留; message_update 仍走既有默认过滤(轨迹 ~50× 缩)。
		expect(lines.map((line) => line.type)).toEqual(["message_start", "message_end"]);
	});

	it("PI_LOG_STREAMING=1 时 provisional 预览透出且带标记(调试用)", async () => {
		process.env.PI_LOG_STREAMING = "1";
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		const { session } = runtimeHost;
		let listener: ((event: unknown) => void) | undefined;
		(session.subscribe as ReturnType<typeof vi.fn>).mockImplementation((cb: (event: unknown) => void) => {
			listener = cb;
			return () => {};
		});
		const stdout = captureStdout();

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "json",
		});
		expect(exitCode).toBe(0);

		const committed = createAssistantMessage({ text: "done" });
		listener?.({ type: "message_start", message: committed, provisional: true });
		listener?.({
			type: "message_update",
			message: committed,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "done" },
			provisional: true,
		});
		listener?.({ type: "message_discard", reason: "retry", attempt: 1 });
		await waitForRawStdoutBackpressure();

		const lines = stdout
			.join("")
			.trim()
			.split("\n")
			.filter((line) => line.length > 0)
			.map((line) => JSON.parse(line) as { type: string; provisional?: boolean });
		expect(lines.map((line) => line.type)).toEqual(["message_start", "message_update", "message_discard"]);
		expect(lines[0]?.provisional).toBe(true);
		expect(lines[1]?.provisional).toBe(true);
	});

	it("emits session_shutdown and returns non-zero on assistant error", async () => {
		const runtimeHost = createRuntimeHost(
			createAssistantMessage({ stopReason: "error", errorMessage: "provider failure" }),
		);
		const { session } = runtimeHost;
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
		});

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith("provider failure");
		expect(session.extensionRunner.emit).toHaveBeenCalledTimes(1);
		expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
	});

	// Callers must be able to tell a truncated answer from a finished one: the partial text is
	// still printed, but the process reports failure instead of treating a half answer as complete.
	it("prints the truncated text, warns on stderr, and returns non-zero on length", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "half", stopReason: "length" }));
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const stdout = captureStdout();

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
		});

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith("Response was truncated: the model reached its output token limit.");
		expect(stdout.join("")).toBe("half\n");
	});

	it("returns zero without a stderr warning for a normal stop", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		captureStdout();

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
		});

		expect(exitCode).toBe(0);
		expect(errorSpy).not.toHaveBeenCalled();
	});

	// A run appends deferred context-only messages (pi.sendSystemMessage / pi.sendMessage) after
	// the final assistant response. The answer is the last assistant message, not the last message:
	// reading the last message dropped the whole text block, exited 0, and lost the truncation note.
	it("prints the answer through trailing context-only messages", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "half", stopReason: "length" }));
		const { session } = runtimeHost;
		session.state.messages.push({
			role: "system",
			content: "task reminder",
			timestamp: Date.now(),
		} as unknown as AssistantMessage);
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const stdout = captureStdout();

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
		});

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith("Response was truncated: the model reached its output token limit.");
		expect(stdout.join("")).toBe("half\n");
	});
});
