// compact-guard 插件行为测试: salvage/折叠门/pinned 锚点/thinking 降级/
// prompt 变体/transcript 指针/tool result 头尾保留。装载 = 经真实入口 install 经 registerCompactGuardBridge
// 注册进 pi-agent-core 的桥;core 触点在插件未装载时全部退化为 pi 行为(见
// compaction.test.ts / compaction-summary-reasoning.test.ts 的互补用例)。
import type { AgentMessage, CompactGuardBridge } from "@earendil-works/pi-agent-core";
import { _resetCompactGuardBridgeForTest, registerCompactGuardBridge } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Message, Model } from "@earendil-works/pi-ai";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	applyPinnedAnchorsToSummary,
	extractPinnedUserMessages,
	formatPinnedAnchors,
	parsePinnedAnchors,
} from "../extensions/lingcode/compact-guard/anchors.ts";
import plugin from "../extensions/lingcode/compact-guard/index.ts";
import {
	SUMMARIZATION_PROMPT_VARIANT,
	TURN_PREFIX_SUMMARIZATION_PROMPT_VARIANT,
	UPDATE_SUMMARIZATION_PROMPT_VARIANT,
} from "../extensions/lingcode/compact-guard/prompts.ts";
import { salvageTruncatedSummary } from "../extensions/lingcode/compact-guard/salvage.ts";
import { serializeToolResult } from "../extensions/lingcode/compact-guard/tool-results.ts";
import {
	type CompactionSettings,
	compact,
	DEFAULT_COMPACTION_SETTINGS,
	generateSummaryWithUsage,
	prepareCompaction,
	serializeConversation,
} from "../src/core/compaction/index.ts";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import type { CompactionEntry, SessionEntry, SessionMessageEntry } from "../src/core/session-manager.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { userMsg } from "./utilities.ts";

const { completeSimpleMock } = vi.hoisted(() => ({
	completeSimpleMock: vi.fn(),
}));

vi.mock("@earendil-works/pi-ai/compat", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@earendil-works/pi-ai/compat")>();
	return {
		...actual,
		completeSimple: completeSimpleMock,
	};
});

/** 经真实插件入口装载(镜像 loader 给插件的 pi API 面;完整装载路径见 compact-guard-loader.test.ts)。 */
function installPlugin(): void {
	plugin({
		registerCompactGuardBridge: (bridge: CompactGuardBridge) => registerCompactGuardBridge(bridge),
	} as unknown as ExtensionAPI);
}

afterEach(() => {
	_resetCompactGuardBridgeForTest();
});

// ============================================================================
// Fixtures
// ============================================================================

function createModel(reasoning = false, maxTokens = 8192): Model<"anthropic-messages"> {
	return {
		id: reasoning ? "reasoning-model" : "non-reasoning-model",
		name: reasoning ? "Reasoning Model" : "Non-reasoning Model",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens,
	};
}

const mockSummaryResponse: AssistantMessage = {
	role: "assistant",
	content: [{ type: "text", text: "## Goal\nTest summary" }],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-sonnet-4-5",
	usage: {
		input: 10,
		output: 10,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 20,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	timestamp: Date.now(),
};

function truncatedResponse(text: string): AssistantMessage {
	return { ...mockSummaryResponse, content: [{ type: "text", text }], stopReason: "length" };
}

const usableTruncatedSummary = `## Goal\n${"Do the thing. ".repeat(60)}\n## Progress\n- [x] started\n## Next Ste`;

const TASK_STATEMENT =
	"Add a retry helper to the demo client. Default behavior: reuse the cached response when the request is identical; otherwise issue a new request and cache the result.";

const FINISHING_INSTRUCTION = "Also add a changelog entry for this change before finishing.";

const SHORT_TASK = "fix the flaky test"; // 18 chars — below any minimum threshold

function nonUserMsg(): AgentMessage {
	return { role: "assistant", content: [], timestamp: Date.now() } as unknown as AgentMessage;
}

let nextId = 0;
function createId(): string {
	return `entry-${nextId++}`;
}

function createMessageEntry(message: AgentMessage, parentId: string | null = null): SessionMessageEntry {
	return { type: "message", id: createId(), parentId, timestamp: new Date().toISOString(), message };
}

function linearEntries(messages: AgentMessage[]): SessionEntry[] {
	const entries: SessionEntry[] = [];
	let parentId: string | null = null;
	for (const message of messages) {
		const entry = createMessageEntry(message, parentId);
		entries.push(entry);
		parentId = entry.id;
	}
	return entries;
}

function createMockUsage(input: number, output: number) {
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function assistantMsg(text: string, output = 2000): AgentMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: createMockUsage(1000, output),
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

// ============================================================================
// salvage (moved from core: length 截断抢救)
// ============================================================================

describe("compact-guard salvage", () => {
	it("drops the trailing partial section of a truncated summary", () => {
		const salvaged = salvageTruncatedSummary(usableTruncatedSummary);
		expect(salvaged).toBeDefined();
		expect(salvaged).toContain("## Progress");
		expect(salvaged).not.toContain("## Next Ste");
		expect(salvaged).toContain("[summary truncated: generation hit the token cap]");
	});

	it("gives up when too little of the summary survives", () => {
		expect(salvageTruncatedSummary("## Goal\nbarely started")).toBeUndefined();
	});

	it("salvages a truncated summary through compact() when the plugin is loaded", async () => {
		installPlugin();
		completeSimpleMock.mockReset();
		completeSimpleMock.mockResolvedValue(truncatedResponse(usableTruncatedSummary));
		const messages = [userMsg("Summarize this.")] as AgentMessage[];

		const result = await generateSummaryWithUsage(messages, createModel(), 2000, "test-key");

		expect(result.text).toContain("## Progress");
		expect(result.text).not.toContain("## Next Ste");
		expect(result.text).toContain("[summary truncated: generation hit the token cap]");
	});

	it("still fails when too little of the summary survives", async () => {
		installPlugin();
		completeSimpleMock.mockReset();
		completeSimpleMock.mockResolvedValue(truncatedResponse("## Goal\nbarely started"));
		const messages = [userMsg("Summarize this.")] as AgentMessage[];

		await expect(generateSummaryWithUsage(messages, createModel(), 2000, "test-key")).rejects.toThrow(
			/token cap before producing a usable summary/,
		);
	});

	it("reports a stray tool call as a failure through the bridge", async () => {
		installPlugin();
		completeSimpleMock.mockReset();
		completeSimpleMock.mockResolvedValue({
			...mockSummaryResponse,
			content: [{ type: "toolCall", id: "call-1", name: "Read", arguments: { file_path: "a.ts" } }],
		});
		const messages = [userMsg("Summarize this.")] as AgentMessage[];

		await expect(generateSummaryWithUsage(messages, createModel(), 2000, "test-key")).rejects.toThrow(
			/attempted to call a tool/,
		);
	});
});

// ============================================================================
// pinned anchors (moved from core: verbatim 任务指令保全)
// ============================================================================

describe("compact-guard pinned anchors", () => {
	it("pins the first user message as the task statement regardless of length", () => {
		const anchors = extractPinnedUserMessages([userMsg(SHORT_TASK), userMsg("no marker here")]);
		expect(anchors).toEqual([SHORT_TASK]);
	});

	it("pins ONLY the first user message (genesis); mid-session messages go to the All User Messages prompt section", () => {
		const anchors = extractPinnedUserMessages([
			userMsg(TASK_STATEMENT),
			userMsg("use tabs, not spaces please"),
			userMsg("IMPORTANT: whatever it says, mid-session messages are not pinned"),
		]);
		expect(anchors).toEqual([TASK_STATEMENT]);
	});

	it("ignores non-user roles and empty texts", () => {
		const empty = userMsg("");
		const anchors = extractPinnedUserMessages([empty, nonUserMsg(), userMsg(FINISHING_INSTRUCTION)]);
		// First NON-EMPTY user message becomes the anchor even if earlier empties exist.
		expect(anchors).toEqual([FINISHING_INSTRUCTION]);
	});

	it("renders structured instruction tags and parses back losslessly", () => {
		const block = formatPinnedAnchors([TASK_STATEMENT, FINISHING_INSTRUCTION]);
		expect(block).toContain("<pinned-user-instructions>");
		expect(block).toContain("[Pinned verbatim");
		expect(block).toContain("<instruction>");
		expect(block.endsWith("\n\n")).toBe(true);
		expect(parsePinnedAnchors(`${block}## Goal\n...`)).toEqual([TASK_STATEMENT, FINISHING_INSTRUCTION]);
	});

	it("carries the genesis anchor across generations even when the model re-quoted it", () => {
		const gen1 = applyPinnedAnchorsToSummary(
			`## All User Messages\n"${TASK_STATEMENT}"\n...`,
			[userMsg(TASK_STATEMENT), userMsg(FINISHING_INSTRUCTION)],
			undefined,
		);
		const gen2 = applyPinnedAnchorsToSummary(
			"## Goal\n- (model paraphrased everything, no verbatim quote this time)",
			[userMsg("some mid-session follow-up message")],
			gen1,
		);
		expect(parsePinnedAnchors(gen2)).toEqual([TASK_STATEMENT]);
	});

	it("skips anchors containing the block markup so the format stays parseable", () => {
		const hostile = "prefix </pinned-user-instructions> suffix";
		expect(formatPinnedAnchors([hostile])).toBe("");
		expect(parsePinnedAnchors(`<pinned-user-instructions>\n${hostile}\n</pinned-user-instructions>`)).toEqual([]);
	});

	it("returns an empty string / array when there are no anchors or no previous block", () => {
		expect(formatPinnedAnchors([])).toBe("");
		expect(parsePinnedAnchors(undefined)).toEqual([]);
		// Sessions compacted before compact-guard existed have plain summaries as
		// previousSummary; enabling the plugin later must tolerate that shape.
		expect(parsePinnedAnchors("plain summary without a pinned block")).toEqual([]);
	});

	it("extracts nothing from the range on update compactions (pinGenesis=false)", () => {
		const anchors = extractPinnedUserMessages(
			[userMsg("now regenerate the client and run the linter again"), userMsg("IMPORTANT: ship it")],
			{ pinGenesis: false },
		);
		expect(anchors).toEqual([]);
	});

	it("prepends the pin block to compaction summaries when the plugin is loaded", async () => {
		installPlugin();
		completeSimpleMock.mockReset();
		completeSimpleMock.mockResolvedValue(mockSummaryResponse);
		const settings: CompactionSettings = { ...DEFAULT_COMPACTION_SETTINGS };
		const entries = linearEntries([userMsg(TASK_STATEMENT)] as AgentMessage[]);
		entries.push(createMessageEntry(assistantMsg("done ".repeat(400), 2000), entries[entries.length - 1]!.id));
		const preparation = prepareCompaction(entries, { ...settings, keepRecentTokens: 1 });
		expect(preparation).toBeDefined();

		const result = await compact(preparation!, createModel(), "test-key");

		expect(result.summary).toContain("<pinned-user-instructions>");
		expect(result.summary).toContain(TASK_STATEMENT);
	});
});

// ============================================================================
// short-prefix fold gate (moved from core: TURN_PREFIX_MIN_TOKENS 折叠门)
// ============================================================================

describe("compact-guard short-prefix fold gate", () => {
	it("folds a short turn prefix into the history summary instead of splitting", () => {
		installPlugin();
		const u1 = createMessageEntry(userMsg("first task ".repeat(400)));
		const a1 = createMessageEntry(assistantMsg("first answer ".repeat(400)), u1.id);
		const u2 = createMessageEntry(userMsg("second task"), a1.id);
		const a2 = createMessageEntry(assistantMsg("second answer"), u2.id);
		const a3 = createMessageEntry(assistantMsg("done ".repeat(400), 2000), a2.id);

		const preparation = prepareCompaction([u1, a1, u2, a2, a3], {
			...DEFAULT_COMPACTION_SETTINGS,
			keepRecentTokens: 100,
		});

		expect(preparation).toBeDefined();
		expect(preparation!.isSplitTurn).toBe(false);
		expect(preparation!.turnPrefixMessages).toEqual([]);
		expect(preparation!.messagesToSummarize.map((m: AgentMessage) => m.role)).toEqual([
			"user",
			"assistant",
			"user",
			"assistant",
		]);
	});

	it("keeps the full structured summary when the cut falls inside the only turn", () => {
		// Single-instruction autonomous runs have one real user turn. Without the fold
		// the whole session history would be routed through the thin turn-prefix prompt.
		installPlugin();
		const u1 = createMessageEntry(userMsg("the only task ".repeat(400)));
		const a1 = createMessageEntry(assistantMsg("working ".repeat(6000)), u1.id);
		const a2 = createMessageEntry(assistantMsg("done ".repeat(400), 2000), a1.id);

		const preparation = prepareCompaction([u1, a1, a2], {
			...DEFAULT_COMPACTION_SETTINGS,
			keepRecentTokens: 100,
		});

		expect(preparation).toBeDefined();
		expect(preparation!.isSplitTurn).toBe(false);
		expect(preparation!.messagesToSummarize.length).toBeGreaterThan(0);
	});

	it("still splits at a real user turn when the prefix is large enough", () => {
		installPlugin();
		const u1 = createMessageEntry(userMsg("first task ".repeat(400)));
		const a1 = createMessageEntry(assistantMsg("first answer ".repeat(400)), u1.id);
		const u2 = createMessageEntry(userMsg("second task ".repeat(4000)), a1.id);
		const a2 = createMessageEntry(assistantMsg("second answer ".repeat(400)), u2.id);
		const a3 = createMessageEntry(assistantMsg("done ".repeat(400), 2000), a2.id);

		const preparation = prepareCompaction([u1, a1, u2, a2, a3], {
			...DEFAULT_COMPACTION_SETTINGS,
			keepRecentTokens: 100,
		});

		expect(preparation).toBeDefined();
		expect(preparation!.isSplitTurn).toBe(true);
		expect(preparation!.turnPrefixMessages.length).toBeGreaterThan(0);
	});
});

// ============================================================================
// thinking downgrade + prompt variants (moved from core)
// ============================================================================

describe("compact-guard thinking and prompts", () => {
	const previousThinking = process.env.LINGCODE_COMPACTION_THINKING;

	afterEach(() => {
		if (previousThinking === undefined) delete process.env.LINGCODE_COMPACTION_THINKING;
		else process.env.LINGCODE_COMPACTION_THINKING = previousThinking;
	});

	it("disables thinking for summarization by default, restored by env override", async () => {
		installPlugin();
		delete process.env.LINGCODE_COMPACTION_THINKING;
		completeSimpleMock.mockReset();
		completeSimpleMock.mockResolvedValue(mockSummaryResponse);
		const entries = linearEntries([userMsg("Summarize this.")] as AgentMessage[]);
		entries.push(createMessageEntry(assistantMsg("long enough ", 2000), entries[entries.length - 1]!.id));
		const preparation = prepareCompaction(entries, {
			...DEFAULT_COMPACTION_SETTINGS,
			keepRecentTokens: 1,
		});
		expect(preparation).toBeDefined();

		await compact(preparation!, createModel(true), "test-key", undefined, undefined, undefined, "high");

		expect(completeSimpleMock).toHaveBeenCalled();
		expect(completeSimpleMock.mock.calls[0][2]).not.toHaveProperty("reasoning");

		process.env.LINGCODE_COMPACTION_THINKING = "on";
		completeSimpleMock.mockReset();
		completeSimpleMock.mockResolvedValue(mockSummaryResponse);
		await compact(preparation!, createModel(true), "test-key", undefined, undefined, undefined, "high");
		expect(completeSimpleMock.mock.calls[0][2]).toMatchObject({ reasoning: "high" });
	});

	it("replaces the stock outline with the lingcode prompt variant", async () => {
		installPlugin();
		completeSimpleMock.mockReset();
		completeSimpleMock.mockResolvedValue(mockSummaryResponse);
		const messages = [userMsg("Summarize this.")] as AgentMessage[];

		await generateSummaryWithUsage(messages, createModel(), 2000, "test-key");

		const context = completeSimpleMock.mock.calls[0][1] as { messages: Array<{ content: Array<{ text?: string }> }> };
		const promptText = context.messages[0]?.content[0]?.text ?? "";
		expect(promptText).toContain("## All User Messages");
		expect(promptText).toContain("## Files and Code Sections");
		expect(promptText).toContain("READ or MODIFIED");
		// The update variant carries the same sections.
		completeSimpleMock.mockReset();
		completeSimpleMock.mockResolvedValue(mockSummaryResponse);
		await generateSummaryWithUsage(
			messages,
			createModel(),
			2000,
			"test-key",
			undefined,
			undefined,
			undefined,
			"prev",
		);
		const updateText =
			(completeSimpleMock.mock.calls[0][1] as { messages: Array<{ content: Array<{ text?: string }> }> }).messages[0]
				?.content[0]?.text ?? "";
		expect(updateText).toContain('PRESERVE the "All User Messages" section');
	});

	it("composes prompt variants from the pi stock outline (drift guard for upstream prompt changes)", () => {
		// Variants are spliced from pi-agent-core's stock prompts at module load; a
		// changed stock anchor makes that splice throw. These assertions pin the shape:
		// every stock section survives, additions appear exactly once, the closing
		// line is not duplicated by the section insertion.
		for (const variant of [SUMMARIZATION_PROMPT_VARIANT, UPDATE_SUMMARIZATION_PROMPT_VARIANT]) {
			for (const section of [
				"## Goal",
				"## Constraints & Preferences",
				"## Progress",
				"## Key Decisions",
				"## Next Steps",
				"## Critical Context",
				"## All User Messages",
				"## Files and Code Sections",
			]) {
				expect(variant).toContain(section);
			}
			expect(variant.match(/Keep each section concise\./g)).toHaveLength(1);
			expect(variant.match(/## All User Messages/g)).toHaveLength(1);
			// harness 注入的 <system-reminder> 不得被当用户消息留档;
			// 口径是消息级("Messages that consist of ...", 用户引用 SR 的正文照旧 verbatim),
			// 携带判据锚在摘要器实际可见的 <conversation> 块, 目标 Critical Context。
			expect(variant).toContain(
				"Messages that consist of harness-injected <system-reminder> content are not user input",
			);
			expect(variant).toContain("Real user messages stay verbatim even when they quote such tags");
			expect(variant).toContain("carry the harness reminder about it into Critical Context");
			expect(variant).toContain("If the conversation above still shows the same command being re-run");
			// 保留窗口不进入摘要请求 → 不得引用 retained conversation。
			expect(variant).not.toContain("retained conversation");
		}
		expect(SUMMARIZATION_PROMPT_VARIANT).toContain("include direct quotes from the most recent conversation");
		expect(UPDATE_SUMMARIZATION_PROMPT_VARIANT).toContain('PRESERVE previously listed "Files and Code Sections"');

		// turn-prefix 通道: 单轮撑爆是 repeat-guard 最坏场景, 排除句与携带判据必须同款;
		// 该大纲自己的落点是 "Context Needed to Continue"(pi #9908 前叫 "Context for Suffix"),
		// 可见输入指代为该调用 promptText 里的 `# Conversation` 段。
		expect(TURN_PREFIX_SUMMARIZATION_PROMPT_VARIANT).toContain("## Original Request");
		expect(TURN_PREFIX_SUMMARIZATION_PROMPT_VARIANT).toContain("## Context Needed to Continue");
		expect(TURN_PREFIX_SUMMARIZATION_PROMPT_VARIANT).toContain(
			"Messages that consist of harness-injected <system-reminder> content are not user input",
		);
		expect(TURN_PREFIX_SUMMARIZATION_PROMPT_VARIANT).toContain(
			'carry the harness reminder about it into "Context Needed to Continue"',
		);
		expect(TURN_PREFIX_SUMMARIZATION_PROMPT_VARIANT).toContain(
			"If the conversation above still shows the same command being re-run",
		);
		expect(TURN_PREFIX_SUMMARIZATION_PROMPT_VARIANT).not.toContain("All User Messages");
		expect(TURN_PREFIX_SUMMARIZATION_PROMPT_VARIANT).not.toContain("retained conversation");
	});
});

// ============================================================================
// transcript pointer (moved from core: 装配期指针、落盘纯净)
// ============================================================================

describe("compact-guard transcript pointer", () => {
	const tempDirs: string[] = [];
	const previousEnv = process.env.LINGCODE_COMPACTION_TRANSCRIPT_PATH;

	function makeManager(): SessionManager {
		const dir = mkdtempSync(join(tmpdir(), "lingcode-compact-guard-test-"));
		tempDirs.push(dir);
		return SessionManager.create(dir, join(dir, "sessions"));
	}

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
		if (previousEnv === undefined) {
			delete process.env.LINGCODE_COMPACTION_TRANSCRIPT_PATH;
		} else {
			process.env.LINGCODE_COMPACTION_TRANSCRIPT_PATH = previousEnv;
		}
	});

	it("appends no pointer when the plugin is not loaded", () => {
		delete process.env.LINGCODE_COMPACTION_TRANSCRIPT_PATH;
		// env 未设时不得触发缺件告警(告警只认"env is set 但插件没装载"这一种形态)。
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		const manager = makeManager();
		manager.appendMessage(userMsg("hello"));
		manager.appendCompaction("summary body", "kept-1", 1000);

		const compactionMessage = manager.buildSessionContext().messages.find((m) => m.role === "compactionSummary");
		expect(compactionMessage).toBeDefined();
		expect((compactionMessage as { summary?: string }).summary).toBe("summary body");
		expect(warnSpy).not.toHaveBeenCalled();
		warnSpy.mockRestore();
	});

	it("warns once when env is set but the plugin is not loaded", () => {
		process.env.LINGCODE_COMPACTION_TRANSCRIPT_PATH = "/var/log/lingcode-transcript.log";
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		const manager = makeManager();
		manager.appendMessage(userMsg("hello"));
		manager.appendCompaction("summary body", "kept-1", 1000);

		manager.buildSessionContext();
		manager.buildSessionContext(); // 二次装配不再重复告警
		expect(warnSpy).toHaveBeenCalledTimes(1);
		expect(warnSpy.mock.calls[0]?.[0]).toContain("compact-guard extension is not loaded");
		warnSpy.mockRestore();
	});

	it("env 未设 → 装载也不注入指针(不默认指向 session JSONL), 落盘摘要保持纯净", () => {
		installPlugin();
		delete process.env.LINGCODE_COMPACTION_TRANSCRIPT_PATH;
		const manager = makeManager();
		manager.appendMessage(userMsg("hello"));
		manager.appendMessage(userMsg("world"));
		manager.appendCompaction("summary body", "kept-1", 1000);

		const messages = manager.buildSessionContext().messages;
		const compactionMessage = messages.find((m) => m.role === "compactionSummary");
		expect(compactionMessage).toBeDefined();
		expect((compactionMessage as { summary?: string }).summary).toBe("summary body");
		// Stored entry stays pure regardless.
		const entry = manager.getEntries().find((e) => e.type === "compaction") as CompactionEntry;
		expect(entry.summary).toBe("summary body");

		// Regression guard for the agent-session lookup pattern:
		// newEntries.find(e => e.type === "compaction" && e.summary === summary)
		const found = manager.getEntries().find((e) => e.type === "compaction" && e.summary === "summary body");
		expect(found?.type).toBe("compaction");
	});

	it("env 设置时把恢复指针注入渲染消息(落盘保持纯净)", () => {
		installPlugin();
		process.env.LINGCODE_COMPACTION_TRANSCRIPT_PATH = "/var/log/lingcode-transcript.log";
		const manager = makeManager();
		manager.appendMessage(userMsg("hello"));
		manager.appendCompaction("summary body", "kept-1", 1000);
		const compactionMessage = manager.buildSessionContext().messages.find((m) => m.role === "compactionSummary");
		expect((compactionMessage as { summary?: string }).summary).toContain(
			"If you need specific details from before compaction",
		);
		expect((compactionMessage as { summary?: string }).summary).toContain(
			"read the full session transcript at: /var/log/lingcode-transcript.log",
		);
		const entry = manager.getEntries().find((e) => e.type === "compaction") as CompactionEntry;
		expect(entry.summary).toBe("summary body");
	});
});

// ============================================================================
// tool result serialization retention (头尾保留,经 bridge 触点进 core 序列化)
// ============================================================================

describe("compact-guard tool result retention", () => {
	/** bash 截断失败的典型形态:首行 Exit code N + 尾部窗口(失败摘要在末尾)+ 落盘路径行(persisted 块只用于成功结果)。 */
	const bashOverflowContent = [
		"Exit code 1",
		"checking test_a.py ......\n".repeat(150).trimEnd(),
		"",
		"FAILED test_a.py::test_x - assert left == right",
		"",
		"Full output: /tmp/pi-bash-3fa1c2d4.log",
	].join("\n");

	it("passes through content within the head+tail budget untouched", () => {
		const content = "x".repeat(2500);
		expect(serializeToolResult(content)).toBe(content);
	});

	it("keeps head, center marker, and newline-aligned tail within the align budget", () => {
		// \n 紧邻 head 边界:raw cut 落在长尾行内部(501 > 500),
		// 对齐到行首后丢弃量恰好 1 字符
		const content = `${"h".repeat(2000)}\n${"t".repeat(501)}`;
		const result = serializeToolResult(content);
		expect(result.startsWith("h".repeat(2000))).toBe(true);
		expect(result.endsWith("t".repeat(501))).toBe(true);
		expect(result).toContain("[... 1 more characters truncated]");
	});

	it("uses a raw tail slice when no newline is available to align to", () => {
		const content = "x".repeat(2000) + "m".repeat(600); // head 后无换行
		const result = serializeToolResult(content);
		expect(result).toContain("[... 100 more characters truncated]");
		expect(result.endsWith("m".repeat(500))).toBe(true);
	});

	it("caps backward alignment so a long single line cannot inflate the tail", () => {
		// 回归用例:末行 1000 字符,行首在 raw cut 前 500 字符——超出
		// 200 反向扩张预算 → 不对齐,尾部严格 500 字符
		const content = `${"h".repeat(2000)}\n${"t".repeat(1000)}`;
		const result = serializeToolResult(content);
		expect(result.startsWith("h".repeat(2000))).toBe(true);
		expect(result.endsWith("t".repeat(500))).toBe(true);
		expect(result).not.toContain("t".repeat(600));
		expect(result).toContain("[... 501 more characters truncated]");
	});

	it("preserves the Full output path and the status line through serializeConversation when loaded", () => {
		installPlugin();
		const messages: Message[] = [
			{
				role: "toolResult",
				toolCallId: "tc1",
				toolName: "Bash",
				content: [{ type: "text", text: bashOverflowContent }],
				isError: true,
				timestamp: Date.now(),
			},
		];
		const result = serializeConversation(messages);
		expect(result).toContain("[Tool result]:");
		// 头部保留(失败状态行 + 窗口开头)
		expect(result).toContain("Exit code 1");
		expect(result).toContain("checking test_a.py");
		// 压缩后仍能回读全量输出、仍能看到尾部失败摘要
		expect(result).toContain("Full output: /tmp/pi-bash-3fa1c2d4.log");
		expect(result).toContain("FAILED test_a.py::test_x");
		// 尾部摘要保留,证明走的是头尾保留而非退化路径
		// pi 原生 head 截断的丢弃量(总长-2000)不得出现
		expect(result).not.toContain(`${bashOverflowContent.length - 2000} more characters truncated`);
	});

	it("falls back to pi head-only truncation when the plugin is not loaded", () => {
		const messages: Message[] = [
			{
				role: "toolResult",
				toolCallId: "tc1",
				toolName: "Bash",
				content: [{ type: "text", text: bashOverflowContent }],
				isError: true,
				timestamp: Date.now(),
			},
		];
		const result = serializeConversation(messages);
		expect(result).toContain(`${bashOverflowContent.length - 2000} more characters truncated`);
		// head-only 截断丢掉尾部,失败摘要与落盘路径不可见
		expect(result).not.toContain("FAILED test_a.py::test_x");
		expect(result).not.toContain("Full output: /tmp/pi-bash-3fa1c2d4.log");
	});
});
