// Step 2/3 投影结构与 ContextEditEntry(pi 0.87.0 466db0fec 的 lingcode 适配)的行为钉子:
// - 保留区间内的旧 compaction 只保留最新一份摘要(泄漏修复)
// - role:"system" 提醒是对话事实,投影不按 pi 的 prompt-state 口径过滤
// - tokensBefore 走投影且不信任压缩/context_edit 之前捕获的 stale usage
// - 追加式省略/替换进入投影,raw 历史不动;恢复省略见 test/suite/context-edit-recovery。
// 不覆盖 pi 的 systemMessage 重放:本仓无持久化 prompt 状态,该字段不落地。
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai/compat";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describe, expect, it } from "vitest";
import {
	DEFAULT_COMPACTION_SETTINGS,
	estimateProjectedContextTokens,
	estimateTokens,
	prepareCompaction,
} from "../src/core/compaction/index.ts";
import {
	buildSessionContext,
	buildSessionProjection,
	type CompactionEntry,
	type ContextEditableContent,
	type ContextEditEntry,
	type SessionEntry,
	SessionManager,
	type SessionMessageEntry,
} from "../src/core/session-manager.ts";

// ============================================================================
// Fixtures
// ============================================================================

let counter = 0;

function msgEntry(message: AgentMessage, parentId: string | null): SessionMessageEntry {
	return { type: "message", id: `e${counter++}`, parentId, timestamp: new Date().toISOString(), message };
}

function userMsg(text: string): Extract<AgentMessage, { role: "user" }> {
	return { role: "user", content: text, timestamp: Date.now() };
}

function assistantMsg(text: string, parentId: string | null, usage: Usage = mockUsage(0)): SessionMessageEntry {
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text }],
		stopReason: "stop",
		timestamp: Date.now(),
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage,
	};
	return msgEntry(message, parentId);
}

function compactionEntry(parentId: string | null, summary: string, firstKeptEntryId: string): CompactionEntry {
	return {
		type: "compaction",
		id: `e${counter++}`,
		parentId,
		timestamp: new Date().toISOString(),
		summary,
		firstKeptEntryId,
		tokensBefore: 100,
	};
}

function mockUsage(totalTokens: number): Usage {
	return {
		input: totalTokens / 2,
		output: totalTokens / 2,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

// ============================================================================
// Projection suppression
// ============================================================================

describe("session projection structure (pi 466db0fec adaptation)", () => {
	it("suppresses older compaction summaries inside the newest retained range", () => {
		// cmp2.firstKeptEntryId = cmp1.id -> cmp1 lies inside the retained range,
		// both raw compaction entries reach the context builder.
		const u1 = msgEntry(userMsg("original task"), null);
		const a1 = assistantMsg("kept answer", u1.id);
		const cmp1 = compactionEntry(a1.id, "first summary (stale)", u1.id);
		const u2 = msgEntry(userMsg("second prompt"), cmp1.id);
		const cmp2 = compactionEntry(u2.id, "second summary", cmp1.id);
		const u3 = msgEntry(userMsg("third prompt"), cmp2.id);
		const entries: SessionEntry[] = [u1, a1, cmp1, u2, cmp2, u3];

		const context = buildSessionContext(entries).messages;
		const summaries = context.filter((message) => message.role === "compactionSummary");
		expect(summaries).toHaveLength(1);
		expect((summaries[0] as { summary: string }).summary).toBe("second summary");

		// Provenance survives: the suppressed stop still pairs with its raw entry.
		const suppressed = buildSessionProjection(entries).entries.find((entry) => entry.sourceEntry.id === cmp1.id);
		expect(suppressed).toBeDefined();
		expect(suppressed?.messages).toHaveLength(0);
	});

	it("keeps role:'system' reminders in the projection (alignment, not pi filtering)", () => {
		const u1 = msgEntry(userMsg("original task"), null);
		const reminder = msgEntry({ role: "system", content: "task reminder text", timestamp: Date.now() }, u1.id);
		const a1 = assistantMsg("answer", reminder.id, mockUsage(80000));
		const cmp = compactionEntry(a1.id, "summary text", reminder.id);
		const u2 = msgEntry(userMsg("next prompt"), cmp.id);
		const entries: SessionEntry[] = [u1, reminder, a1, cmp, u2];

		const context = buildSessionContext(entries).messages;
		const systemMessage = context.find((message): message is Extract<AgentMessage, { role: "system" }> => {
			return message.role === "system";
		});
		expect(systemMessage).toMatchObject({ role: "system", content: "task reminder text" });
	});
});

// ============================================================================
// tokensBefore via projection (stale usage invalidation)
// ============================================================================

describe("estimateProjectedContextTokens (prepareCompaction tokensBefore)", () => {
	// keepRecentTokens is lowered so the cut lands mid-session and the
	// preparation actually exists (a tiny session has nothing to summarize).
	const compactableSettings = { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 30 };

	it("discards usage captured before the newest compaction and falls back to a pure estimate", () => {
		// a1 is retained by the compaction but was generated pre-compaction: its
		// usage reflects the old (larger) context. The tail a2 reports all-zero
		// usage (the zero-usage form getAssistantUsage already ignores, pi #5526),
		// so the newest usable usage in context is the stale one.
		const u1 = msgEntry(userMsg("original task"), null);
		const a1 = assistantMsg("kept answer", u1.id, mockUsage(80000));
		const cmp = compactionEntry(a1.id, "summary of old", a1.id);
		const u2 = msgEntry(userMsg("second prompt"), cmp.id);
		const a2 = assistantMsg("x".repeat(200), u2.id, mockUsage(0));
		const entries: SessionEntry[] = [u1, a1, cmp, u2, a2];

		const projection = buildSessionProjection(entries);
		const estimate = estimateProjectedContextTokens(projection, entries);
		expect(estimate.tokens).toBeLessThan(5000); // not the stale 80k-class figure
		expect(estimate.lastUsageIndex).toBeNull();

		// Pure estimate must cover exactly what the projection sends.
		const expected = projection.messages.reduce((sum, message) => sum + estimateTokens(message), 0);
		expect(estimate.tokens).toBe(expected);

		// prepareCompaction must agree with the projection-based estimate.
		const preparation = prepareCompaction(entries, compactableSettings);
		expect(preparation?.tokensBefore).toBe(expected);
	});

	it("still trusts usage captured after the newest compaction", () => {
		const u1 = msgEntry(userMsg("original task"), null);
		const a1 = assistantMsg("kept answer", u1.id, mockUsage(80000));
		const cmp = compactionEntry(a1.id, "summary of old", a1.id);
		const u2 = msgEntry(userMsg("second prompt"), cmp.id);
		const a2 = assistantMsg("x".repeat(200), u2.id, mockUsage(5000));
		const entries: SessionEntry[] = [u1, a1, cmp, u2, a2];

		const estimate = estimateProjectedContextTokens(buildSessionProjection(entries), entries);
		expect(estimate.tokens).toBe(5000);
		expect(estimate.usageTokens).toBe(5000);

		const preparation = prepareCompaction(entries, compactableSettings);
		expect(preparation?.tokensBefore).toBe(5000);
	});
});

// ============================================================================
// ContextEditEntry (step 3, pi 466db0fec)
// ============================================================================

function contextEditEntry(
	parentId: string | null,
	targetId: string,
	replacement: { content: ContextEditableContent } | null,
): ContextEditEntry {
	return {
		type: "context_edit",
		id: `e${counter++}`,
		parentId,
		timestamp: new Date().toISOString(),
		targetId,
		replacement,
	};
}

/** Assistant message for manager-level fixtures (appendMessage-compatible). */
function managerAssistant(text: string, usage: Usage = mockUsage(0)): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		usage,
		stopReason: "stop",
		timestamp: Date.now(),
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
	};
}

describe("context edits in the projection", () => {
	it("omits durably while keeping the raw entry", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage(userMsg("original task"));
		const assistantId = manager.appendMessage(managerAssistant("doomed response", mockUsage(100)));

		manager.appendContextEdit(assistantId, null);

		const contextMessages = manager.buildSessionContext().messages.filter((m) => m.role === "assistant");
		expect(contextMessages).toHaveLength(0);
		// Provenance retained: the omitted source pairs with an empty contribution.
		const projected = manager.buildSessionProjection().entries.find((entry) => entry.sourceEntry.id === assistantId);
		expect(projected?.messages).toHaveLength(0);
		// Raw history untouched.
		const raw = manager.getEntry(assistantId);
		expect(raw?.type).toBe("message");
	});

	it("replaces user content without touching metadata, and normalizes assistant strings to text blocks", () => {
		const manager = SessionManager.inMemory();
		const userId = manager.appendMessage(userMsg("original task"));
		const assistantId = manager.appendMessage(managerAssistant("long reasoning"));

		manager.appendContextEdit(userId, { content: "replaced instruction" });
		manager.appendContextEdit(assistantId, { content: "trimmed reply" });

		const context = manager.buildSessionContext().messages;
		const user = context.find((m): m is Extract<AgentMessage, { role: "user" }> => m.role === "user");
		expect(user?.content).toBe("replaced instruction");
		const assistant = context.find((m): m is Extract<AgentMessage, { role: "assistant" }> => m.role === "assistant");
		expect(assistant?.content).toEqual([{ type: "text", text: "trimmed reply" }]);
	});

	it("lets the last edit for a target win", () => {
		const manager = SessionManager.inMemory();
		const userId = manager.appendMessage(userMsg("original task"));
		manager.appendContextEdit(userId, { content: "replaced instruction" });
		manager.appendContextEdit(userId, null);

		expect(manager.buildSessionContext().messages.some((m) => m.role === "user")).toBe(false);
	});

	it("rejects edits off the branch or against non-editable targets", () => {
		const manager = SessionManager.inMemory();
		const userId = manager.appendMessage(userMsg("original task"));
		const assistantId = manager.appendMessage(managerAssistant("answer"));
		const leafId = manager.appendMessage(userMsg("next"));

		const labelId = manager.appendLabelChange(leafId, "mark");
		expect(() => manager.appendContextEdit(labelId, null)).toThrow(/does not contribute editable/);
		expect(() => manager.appendContextEdit(userId, "not an object" as unknown as null)).toThrow(
			/replacement must be null or contain/,
		);
		// Both message entries stay editable while on the branch.
		expect(() => manager.appendContextEdit(assistantId, null)).not.toThrow();
		expect(() => manager.appendContextEdit("missing-entry", null)).toThrow(/not found/);
	});

	it("rejects array content blocks whose type is not permitted for the target role", () => {
		const manager = SessionManager.inMemory();
		const userId = manager.appendMessage(userMsg("original task"));
		const assistantId = manager.appendMessage(managerAssistant("answer"));

		// user 允许 text/image,但 toolCall 不可出现:拒绝
		expect(() =>
			manager.appendContextEdit(userId, {
				content: [
					{ type: "toolCall", toolCallId: "x", toolName: "Bash", input: {} },
				] as unknown as ContextEditableContent,
			}),
		).toThrow(/not permitted for role user/);
		// assistant 允许 text/thinking/toolCall,但 image 不可出现:拒绝
		expect(() =>
			manager.appendContextEdit(assistantId, {
				content: [{ type: "image", data: "x", mimeType: "image/png" }] as unknown as ContextEditableContent,
			}),
		).toThrow(/not permitted for role assistant/);
		// 非块对象(字符串数组元素):拒绝
		expect(() =>
			manager.appendContextEdit(userId, { content: ["raw-string"] as unknown as ContextEditableContent }),
		).toThrow(/must be a block object/);
		// 合法块通过(数组生效:assistant 的 text 块原样落用)
		expect(() => manager.appendContextEdit(assistantId, { content: [{ type: "text", text: "ok" }] })).not.toThrow();
		// 合法块通过(user 的 image 块):投影后 content 为该数组
		manager.appendContextEdit(userId, { content: [{ type: "image", data: "x", mimeType: "image/png" }] });
		const user = manager
			.buildSessionContext()
			.messages.find((m): m is Extract<AgentMessage, { role: "user" }> => m.role === "user");
		expect(Array.isArray(user?.content)).toBe(true);
	});

	it("excludes omitted attempts from the summarization input", () => {
		const u1 = msgEntry(userMsg("original task"), null);
		const a1 = assistantMsg("abandoned attempt text", u1.id, mockUsage(100));
		const edit = contextEditEntry(a1.id, a1.id, null);
		const u2 = msgEntry(userMsg("second prompt"), edit.id);
		const a2 = assistantMsg("x".repeat(200), u2.id, mockUsage(0));
		const entries: SessionEntry[] = [u1, a1, edit, u2, a2];

		const preparation = prepareCompaction(entries, {
			...DEFAULT_COMPACTION_SETTINGS,
			keepRecentTokens: 30,
		});
		expect(preparation).toBeDefined();
		const input = [...(preparation?.messagesToSummarize ?? []), ...(preparation?.turnPrefixMessages ?? [])];
		const texts = input.map((m) => JSON.stringify(m));
		expect(texts.some((t) => t.includes("abandoned attempt text"))).toBe(false);
		expect(texts.some((t) => t.includes("x".repeat(200)))).toBe(false);
	});

	it("invalidates usage captured before a context edit, and honors usage after it", () => {
		const u0 = msgEntry(userMsg("zeroth prompt"), null);

		// STALE: the edit sits after the usage-bearing assistant in raw order, so
		// the captured usage describes a context the projection no longer sends.
		const su0 = u0;
		const sa0 = assistantMsg("stale old answer", su0.id, mockUsage(0));
		const su1 = msgEntry(userMsg("first prompt"), sa0.id);
		const sa1 = assistantMsg("usage source", su1.id, mockUsage(5000));
		const staleEdit = contextEditEntry(sa1.id, sa0.id, null);
		const staleEntries: SessionEntry[] = [su0, sa0, su1, sa1, staleEdit];
		const staleEstimate = estimateProjectedContextTokens(buildSessionProjection(staleEntries), staleEntries);
		expect(staleEstimate.tokens).toBeLessThan(5000);
		expect(staleEstimate.lastUsageIndex).toBeNull();

		// FRESH: the same edit precedes the usage, so the usage still describes
		// the post-edit context.
		const fa0 = assistantMsg("fresh old answer", u0.id, mockUsage(0));
		const freshEdit = contextEditEntry(fa0.id, fa0.id, null);
		const fu1 = msgEntry(userMsg("first prompt"), freshEdit.id);
		const fa1 = assistantMsg("usage source", fu1.id, mockUsage(5000));
		const freshEntries: SessionEntry[] = [u0, fa0, freshEdit, fu1, fa1];
		const freshEstimate = estimateProjectedContextTokens(buildSessionProjection(freshEntries), freshEntries);
		expect(freshEstimate.tokens).toBe(5000);
	});

	it("persists omissions to the session file and honors them after reopen", () => {
		const dir = mkdtempSync(join(tmpdir(), "lc-ctxedit-"));
		const manager = SessionManager.create(dir, dir);
		manager.appendMessage(userMsg("original task"));
		const assistantId = manager.appendMessage(managerAssistant("doomed response", mockUsage(100)));
		manager.appendContextEdit(assistantId, null);
		const sessionFile = manager.getSessionFile();
		expect(sessionFile).toBeDefined();

		const reopened = SessionManager.open(sessionFile!);
		const contextMessages = reopened.buildSessionContext().messages;
		expect(contextMessages.filter((m) => m.role === "assistant")).toHaveLength(0);
		const raw = reopened.getEntries().find((entry) => entry.type === "message" && entry.id === assistantId);
		expect(raw).toBeDefined();
	});
});

// ============================================================================
// Projected cut point (step 4: budget walk + recovery-omission advancement)
// ============================================================================

describe("projected cut point with recovery omissions", () => {
	it("advances the kept boundary into a closed omission suffix (pi semantics)", () => {
		// Post-omission session state: an over-budget recovered input followed by
		// the abandoned length attempt and its omission edit, nothing else visible.
		const u1 = msgEntry(userMsg("original task"), null);
		const uBig = msgEntry(userMsg("huge recovered input ".repeat(20)), u1.id);
		const aX = assistantMsg("x".repeat(400), uBig.id, mockUsage(0));
		const omit = contextEditEntry(aX.id, aX.id, null);
		const entries: SessionEntry[] = [u1, uBig, aX, omit];

		const preparation = prepareCompaction(entries, {
			...DEFAULT_COMPACTION_SETTINGS,
			keepRecentTokens: 30,
		});

		// The kept boundary moves into the invisible block: firstKept is the
		// omitted attempt itself, the over-budget input rides the turn-prefix
		// summary, and the raw attempt text reaches no summarizer input.
		expect(preparation).toBeDefined();
		const texts = [...(preparation?.messagesToSummarize ?? []), ...(preparation?.turnPrefixMessages ?? [])].map((m) =>
			JSON.stringify(m),
		);
		expect(preparation?.firstKeptEntryId).toBe(aX.id);
		expect(preparation?.isSplitTurn).toBe(true);
		expect(preparation?.turnPrefixMessages).toHaveLength(1);
		expect(texts.some((t) => t.includes("huge recovered input"))).toBe(true);
		expect(texts.some((t) => t.includes("x".repeat(400)))).toBe(false);
	});

	it("does not advance past later visible entries (non-omission suffix)", () => {
		const u1 = msgEntry(userMsg("original task"), null);
		const uBig = msgEntry(userMsg("huge input ".repeat(20)), u1.id);
		const aX = assistantMsg("x".repeat(400), uBig.id, mockUsage(0));
		const omit = contextEditEntry(aX.id, aX.id, null);
		const u2 = msgEntry(userMsg("second prompt"), omit.id);
		const a2 = assistantMsg("done", u2.id, mockUsage(0));
		const entries: SessionEntry[] = [u1, uBig, aX, omit, u2, a2];

		const preparation = prepareCompaction(entries, {
			...DEFAULT_COMPACTION_SETTINGS,
			keepRecentTokens: 30,
		});

		// The budget is exceeded at the huge input (the tail is tiny), so the cut
		// candidate borders the omission block — but the suffix also carries live
		// entries (u2), which blocks the advancement guard.
		expect(preparation?.firstKeptEntryId).toBe(uBig.id);
		expect(preparation?.isSplitTurn).toBe(false);
	});
});

describe("projected cut point fork pins (lingcode system reminder semantics)", () => {
	it("keeps role:'system' reminders as selectable cut points", () => {
		// pi excludes system messages from cut points (prompt state); lingcode
		// keeps them as visible conversation boundaries. A system
		// reminder closer than the budget must be selectable as firstKept.
		const u1 = msgEntry(userMsg("original task"), null);
		const reminder = msgEntry({ role: "system", content: "reminder ".repeat(25), timestamp: Date.now() }, u1.id);
		const a2 = assistantMsg("done", reminder.id, mockUsage(0));
		const entries: SessionEntry[] = [u1, reminder, a2];

		const preparation = prepareCompaction(entries, {
			...DEFAULT_COMPACTION_SETTINGS,
			keepRecentTokens: 30,
		});

		expect(preparation?.firstKeptEntryId).toBe(reminder.id);
		expect(preparation?.isSplitTurn).toBe(true);
		expect(preparation?.turnPrefixMessages).toHaveLength(1);
	});
});
