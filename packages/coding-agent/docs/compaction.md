# Compaction & Branch Summarization

LLMs have limited context windows. When conversations grow too long, Ling-Harness uses compaction to summarize older content while preserving recent work. This page covers both auto-compaction and branch summarization.

**Source files** ([pi-mono](https://github.com/earendil-works/pi-mono)):
- [`packages/coding-agent/src/core/compaction/compaction.ts`](https://github.com/earendil-works/pi-mono/blob/main/packages/coding-agent/src/core/compaction/compaction.ts) - Auto-compaction logic
- [`packages/coding-agent/src/core/compaction/branch-summarization.ts`](https://github.com/earendil-works/pi-mono/blob/main/packages/coding-agent/src/core/compaction/branch-summarization.ts) - Branch summarization
- [`packages/coding-agent/src/core/compaction/utils.ts`](https://github.com/earendil-works/pi-mono/blob/main/packages/coding-agent/src/core/compaction/utils.ts) - Shared utilities (file tracking, serialization)
- [`packages/coding-agent/src/core/session-manager.ts`](https://github.com/earendil-works/pi-mono/blob/main/packages/coding-agent/src/core/session-manager.ts) - Entry types (`CompactionEntry`, `BranchSummaryEntry`)
- [`packages/coding-agent/src/core/extensions/types.ts`](https://github.com/earendil-works/pi-mono/blob/main/packages/coding-agent/src/core/extensions/types.ts) - Extension event types

For TypeScript definitions in your project, inspect `node_modules/@inclusionAI/lingcode/dist/`.

## Overview

Ling-Harness has two summarization mechanisms:

| Mechanism | Trigger | Purpose |
|-----------|---------|---------|
| Tool result collection | A tool-result message exceeds its budget, or the context exceeds the threshold | Drop or spill large tool results with no LLM call |
| Compaction | Context exceeds threshold, or `/compact` | Summarize old messages to free up context |
| Branch summarization | `/tree` navigation | Preserve context when switching branches |

Both use the same structured summary format. Compaction and branch-summary requests use fresh routing session IDs and, where supported by the provider, disable prompt-cache writes because these one-off prompts are unlikely to be reused.

## Compaction

### When It Triggers

Auto-compaction triggers when either of these holds:

```
contextTokens > contextWindow - reserveTokens            # threshold
contextWindow - contextTokens - 4096 < 4096              # output floor
```

The second check is a floor on the answer room. The provider-side request clamp
keeps every request legal by cutting `max_tokens`, so a context can be under the
threshold and still get a few hundred tokens of answer — a stub, followed by
truncation recovery that pays for a summary anyway. Compacting first costs the
same summary and leaves a usable answer. The floor is a small constant rather
than the model's output budget: reserving the full budget is the threshold's job,
and gating on it would compact from a third of the window on models with a very
large output cap. The floor trigger is suppressed when compacting could not
actually restore room (`keepRecentTokens` plus the summary cap still leaves less
than the current room), so a window too small for the floor cannot compact on
every turn.

Run order at each point where the context can be prepared — a turn boundary, or
the first request of a prompt:

1. tool-result collection (spill/evict, no LLM call) — see below;
2. re-check the floor and the threshold against the projection;
3. auto-compaction, reported with reason `threshold` or `output-floor` according
   to the check that fired (the same value reaches `session_before_compact`,
   `compaction_start`/`compaction_end` and `session_compact_failed`).

A prompt's first request is the only request with no turn boundary in front of
it, and the earlier check there only sees the previous assistant's usage, so the
prompt itself is included in the estimate for that request: a large paste is
compacted before it is sent. A custom message that triggers a turn
(`sendCustomMessage(..., { triggerTurn: true })`) starts a run the same way and
runs the same preflight. That preflight checks the floor only — a prompt that
pushes the context just past the threshold still has a usable answer budget, and
the turn boundary right after the response re-evaluates the threshold with the
same messages included. `compaction_start` carries the numbers the decision was
made from (`tokensBefore`, `limitTokens`, `reserveTokens`, `reserveSource`).

Setting `reserveTokens` is the room the next answer needs, so an unset reserve is
derived from the model's own output budget instead of being a fixed count:

```
unset:  reserveTokens = min(max(0, model.maxTokens) + 2048, floor(contextWindow * 0.25))
set:    reserveTokens = min(configuredReserveTokens, floor(contextWindow * 0.5))
```

Setting `compaction.reserveTokens` (or a per-model override) replaces the derived
value entirely — it is not a floor, and it is only capped by the half-window
invariant below. The 0.25 ratio cap keeps a 1M-context model with a large output
budget from compacting continuously, and the safety margin covers
prompt-estimation error.

| Model | Derived reserve | Threshold | Answer room at the threshold |
|-------|-----------------|-----------|------------------------------|
| 200K window / 32K output | 34,048 | 165,952 (83.0%) | ~29.9K (with a 16K thinking budget: ~13.5K) |
| 1M window / 64K output | 67,584 | 980,992 (93.6%) | ~63.5K |
| 200K window / 128K output | 50,000 (capped) | 150,000 (75.0%) | ~45.9K |

The fixed `16384` default is only right for a 16k-output model: at 91.8% the
request clamp (`contextWindow - input - 4096`) cuts `max_tokens` to ~12.3K, and a
16K thinking budget leaves ~1K of visible text, which turns into repeated
truncate-and-recover cycles.

Two invariants are enforced on top of whatever is resolved. They are not
preferences and are reported to stderr once per model + configuration (see the
`[compaction] window guard` line), with the configured value preserved for
reporting in the `/compact` events and `getContextUsage()`:

- `reserveTokens` is capped at half the context window. A reserve at or above the
  window makes the threshold unreachable, so every turn would compact.
- `keepRecentTokens` is capped at `threshold - summaryOutputCap`. A retained tail
  that cannot fit under the threshold re-triggers compaction on every turn, each
  pass paying for an LLM summary.

Summary requests use their own output cap, decoupled from the reserve:
`min(16384, 0.8 * reserveTokens, model.maxTokens)` for history summaries and half
that share for split-turn prefixes. A summary is carried in every later request,
so letting a raised reserve inflate it would defeat the purpose. A split turn
concatenates both summaries into one compaction entry, so every bound that has to
hold for all compactions (the retained tail above, and whether compaction can
restore the floor) uses the sum of the two caps as the worst case.

Per-model overrides: `compaction.modelOverrides["provider/modelId"]` in settings sets `reserveTokens`/`keepRecentTokens` for a specific model only — useful to give a 1M-context model a larger budget without changing the default. The active session model resolves its override first, then the ordinary setting, then the derived default.

You can also trigger manually with `/compact [instructions]`, where optional instructions focus the summary.

### Tool Result Collection

Before compaction is considered, each turn boundary runs a zero-token pass over the
projected context. Two layers, in order:

| Layer | Fires when | Effect |
|-------|-----------|--------|
| Per-message budget | Tool results sharing one wire user message exceed 200,000 characters (parallel calls in one turn, or one large result) | The largest results are spilled to disk and replaced with a preview plus the file path |
| Stale eviction | The projected context is over the compaction threshold | The largest stale results outside the protected tail are replaced with `[Old tool result content cleared]`, at most 3 per pass and only when they save at least 20,000 tokens |

The point of the first layer is that a single burst is handled in the turn that produced
it; the point of the second is that clearing is cheaper than summarizing, so it runs
first and often spares the LLM call. Both measure the context with the same estimated
token count compaction uses, so the two cannot disagree about whether the threshold was
crossed.

Cheap passes cannot re-decide a result: each collection is written as an append-only
context edit, and a result that carries a marker is never a candidate again. The
projection is therefore the state — a reloaded, resumed or forked session replays the
same decisions, and the provider's prompt cache stays warm because the prefix that was
already sent is never rewritten.

What is never touched: user, assistant and mid-history system messages; results carrying
images or documents; results from the current turn and the protected tail before it; and
anything already collected by an earlier pass.

Spilled output lives in the session directory, next to the session file:

```
~/.lingcode/agent/sessions/--<project>--/tool-results/pi-tool-result-<id>.txt
```

Keeping it there rather than in the process temp directory is what makes a path from
history still readable: a resumed session runs in a NEW process, and `/fork`, `/resume`
and `/new` all replay history that names these files. They are pruned by age (30 days),
not when the session that wrote them ends — a fork reads its parent's files, so session
lifetime is the wrong bound. A session with no directory (in-memory, `--no-session`) has
nothing for a later process to read, so it falls back to the temp directory and is swept
when the runtime quits.

### How It Works

1. **Find cut point**: Walk backwards from newest message, accumulating token estimates until `keepRecentTokens` (default 20k, configurable in `~/.lingcode/agent/settings.json` or `<project-dir>/.lingcode/settings.json`) is reached
2. **Extract messages**: Collect messages from the previous kept boundary (or session start) up to the cut point
3. **Generate summary**: Call LLM to summarize with structured format, passing the previous summary as iterative context when present
4. **Append entry**: Save `CompactionEntry` with summary and `firstKeptEntryId`
5. **Rebuilds context**: Session rebuilds the context for the next request, using summary + messages from `firstKeptEntryId` onwards

```
Before compaction:

  entry:  0     1     2     3      4     5     6      7      8     9
        ┌─────┬─────┬─────┬──────┬─────┬─────┬──────┬──────┬─────┬─────┐
        │ hdr │ usr │ ass │ tool │ usr │ ass │ tool │ tool │ ass │ tool│
        └─────┴─────┴─────┴──────┴─────┴─────┴──────┴──────┴─────┴─────┘
                └────────┬───────┘ └──────────────┬──────────────┘
               messagesToSummarize            kept messages
                                   ↑
                          firstKeptEntryId (entry 4)

After compaction (new entry appended):

  entry:  0     1     2     3      4     5     6      7      8     9     10
        ┌─────┬─────┬─────┬──────┬─────┬─────┬──────┬──────┬─────┬─────┬─────┐
        │ hdr │ usr │ ass │ tool │ usr │ ass │ tool │ tool │ ass │ tool│ cmp │
        └─────┴─────┴─────┴──────┴─────┴─────┴──────┴──────┴─────┴─────┴─────┘
               └──────────┬──────┘ └──────────────────────┬───────────────────┘
                 not sent to LLM                    sent to LLM
                                                         ↑
                                              starts from firstKeptEntryId

What the LLM sees:

  ┌────────┬─────────┬─────┬─────┬──────┬──────┬─────┬──────┐
  │ system │ summary │ usr │ ass │ tool │ tool │ ass │ tool │
  └────────┴─────────┴─────┴─────┴──────┴──────┴─────┴──────┘
       ↑         ↑      └─────────────────┬────────────────┘
    prompt   from cmp          messages from firstKeptEntryId
```

On repeated compactions, the summarized span starts at the previous compaction's kept boundary (`firstKeptEntryId`), not at the compaction entry itself, falling back to the entry after the previous compaction if that kept entry cannot be found in the path. This preserves messages that survived the earlier compaction by including them in the next summarization pass as well. Ling-Harness also recalculates `tokensBefore` from the rebuilt session context before writing the new `CompactionEntry`, so the token count reflects the actual pre-compaction context being replaced.

### Split Turns

A "turn" starts with a user message and includes all assistant responses and tool calls until the next user message. Normally, compaction cuts at turn boundaries.

When a single turn exceeds `keepRecentTokens`, the cut point lands mid-turn at an assistant message. This is a "split turn":

```
Split turn (one huge turn exceeds budget):

  entry:  0     1     2      3     4      5      6     7      8
        ┌─────┬─────┬─────┬──────┬─────┬──────┬──────┬─────┬──────┐
        │ hdr │ usr │ ass │ tool │ ass │ tool │ tool │ ass │ tool │
        └─────┴─────┴─────┴──────┴─────┴──────┴──────┴─────┴──────┘
                ↑                                     ↑
         turnStartIndex = 1                  firstKeptEntryId = 7
                │                                     │
                └──── turnPrefixMessages (1-6) ───────┘
                                                      └── kept (7-8)

  isSplitTurn = true
  messagesToSummarize = []  (no complete turns before)
  turnPrefixMessages = [usr, ass, tool, ass, tool, tool]
```

For split turns, Ling-Harness generates two summaries and merges them:
1. **History summary**: Previous context (if any)
2. **Turn prefix summary**: The early part of the split turn

### Cut Point Rules

Valid cut points are:
- User messages
- Assistant messages
- BashExecution messages
- Custom messages (custom_message, branch_summary)

Never cut at tool results (they must stay with their tool call).

### CompactionEntry Structure

Defined in [`session-manager.ts`](https://github.com/earendil-works/pi-mono/blob/main/packages/coding-agent/src/core/session-manager.ts):

```typescript
interface CompactionEntry<T = unknown> {
  type: "compaction";
  id: string;
  parentId: string;
  timestamp: number;
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  usage?: Usage;       // LLM usage that generated the summary
  fromHook?: boolean;  // true if provided by extension (legacy field name)
  details?: T;         // extension-specific data
}
```

`details` is an extension channel: extensions can store any JSON-serializable data there. The default compaction leaves it unset — it previously stored file lists derived from `Read`/`Write`/`Edit` tool calls, which missed the many edits made through shell commands, so that tracking was removed in favor of the summary's `## Files and Code Sections` section. Generated and extension-provided summaries store their LLM `usage` when available so session totals include summarization work.

See [`prepareCompaction()`](https://github.com/earendil-works/pi-mono/blob/main/packages/coding-agent/src/core/compaction/compaction.ts) and [`compact()`](https://github.com/earendil-works/pi-mono/blob/main/packages/coding-agent/src/core/compaction/compaction.ts) for the implementation. For direct programmatic summarization, `generateSummary()` returns the summary text and `generateSummaryWithUsage()` returns `{ text, usage }`.

## Branch Summarization

### When It Triggers

When you use `/tree` to navigate to a different branch, Ling-Harness offers to summarize the work you're leaving. This injects context from the left branch into the new branch.

### How It Works

1. **Find common ancestor**: Deepest node shared by old and new positions
2. **Collect entries**: Walk from old leaf back to common ancestor
3. **Prepare with budget**: Include messages up to token budget (newest first)
4. **Generate summary**: Call LLM with structured format
5. **Append entry**: Save `BranchSummaryEntry` at navigation point

```
Tree before navigation:

         ┌─ B ─ C ─ D (old leaf, being abandoned)
    A ───┤
         └─ E ─ F (target)

Common ancestor: A
Entries to summarize: B, C, D

After navigation with summary:

         ┌─ B ─ C ─ D
    A ───┤
         └─ E ─ F ─ [summary of B,C,D] (new leaf)
```

### File Tracking

Ling-Harness removed ling-harness's machine `<read-files>`/`<modified-files>` lists (upstream keeps them): they tracked only `Read`/`Write`/`Edit` tool calls, silently missed edits made through shell commands, and read as an authoritative list that was not. Files are reported in the summary body instead — by the `## Files and Code Sections` section of the compact-guard summary outline (loaded by default; see below).

### BranchSummaryEntry Structure

Defined in [`session-manager.ts`](https://github.com/earendil-works/pi-mono/blob/main/packages/coding-agent/src/core/session-manager.ts):

```typescript
interface BranchSummaryEntry<T = unknown> {
  type: "branch_summary";
  id: string;
  parentId: string;
  timestamp: number;
  summary: string;
  fromId: string;      // Entry we navigated from
  usage?: Usage;       // LLM usage that generated the summary
  fromHook?: boolean;  // true if provided by extension (legacy field name)
  details?: T;         // extension-specific data
}
```

Same as compaction: `details` is for extensions; the default branch summarization leaves it unset.

See [`collectEntriesForBranchSummary()`](https://github.com/earendil-works/pi-mono/blob/main/packages/coding-agent/src/core/compaction/branch-summarization.ts), [`prepareBranchEntries()`](https://github.com/earendil-works/pi-mono/blob/main/packages/coding-agent/src/core/compaction/branch-summarization.ts), and [`generateBranchSummary()`](https://github.com/earendil-works/pi-mono/blob/main/packages/coding-agent/src/core/compaction/branch-summarization.ts) for the implementation.

## Summary Format

Both compaction and branch summarization use the same structured format:

```markdown
## Goal
[What the user is trying to accomplish]

## Constraints & Preferences
- [Requirements mentioned by user]

## Progress
### Done
- [x] [Completed tasks]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues, if any]

## Key Decisions
- **[Decision]**: [Rationale]

## Next Steps
1. [What should happen next]

## Critical Context
- [Data needed to continue]
```

With `compact-guard` (loaded by default) this outline is extended (see [Ling-Harness compaction customizations](#ling-harness-compaction-customizations-compact-guard)): the `## Next Steps` last item asks for verbatim quotes of the most recent task, and two extra sections are appended:

```markdown
## All User Messages
[User messages, verbatim]

## Files and Code Sections
[Files examined, modified, or created, each labelled READ or MODIFIED. MODIFIED
entries state how the file was changed (Edit/Write tool, shell command, new file).
This section is the only record of which files were touched.]
```

### Message Serialization

Before summarization, messages are serialized to text via [`serializeConversation()`](https://github.com/earendil-works/pi-mono/blob/main/packages/coding-agent/src/core/compaction/utils.ts):

```
[User]: What they said
[Assistant thinking]: Internal reasoning
[Assistant]: Response text
[Assistant tool calls]: read(path="foo.ts"); edit(path="bar.ts", ...)
[Tool result]: Output from tool
```

This prevents the model from treating it as a conversation to continue.

Tool results are truncated to 2000 characters during serialization. Content beyond that limit is replaced with a marker indicating how many characters were truncated. This keeps summarization requests within reasonable token budgets, since tool results (especially from `read` and `bash`) are typically the largest contributors to context size. When the `compact-guard` extension is loaded, its `serializeToolResult` bridge hook replaces this head-only truncation with head+tail retention (2000 head + 500 tail), so trailing tool result content (the `</persisted-output>` closing tag and timeout/abort status lines, pytest summaries, compiler errors) survives into the summary input; bash failure status (`Exit code N`) and the persisted-output file path sit in the head.

## Custom Summarization via Extensions

Extensions can intercept and customize both compaction and branch summarization. See [`extensions/types.ts`](https://github.com/earendil-works/pi-mono/blob/main/packages/coding-agent/src/core/extensions/types.ts) for event type definitions.

### session_before_compact

Fired before auto-compaction or `/compact`. Can cancel or provide custom summary. See `SessionBeforeCompactEvent` and `CompactionPreparation` in the types file.

```typescript
pi.on("session_before_compact", async (event, ctx) => {
  const { preparation, branchEntries, customInstructions, reason, willRetry, signal } = event;

  // preparation.messagesToSummarize - messages to summarize
  // preparation.turnPrefixMessages - split turn prefix (if isSplitTurn)
  // preparation.previousSummary - previous compaction summary
  // preparation.tokensBefore - context tokens before compaction
  // preparation.firstKeptEntryId - where kept messages start
  // preparation.settings - compaction settings

  // branchEntries - all entries on current branch (for custom state)
  // reason - "manual" (/compact), "threshold", or "overflow"
  // willRetry - whether the aborted turn is retried after compaction (overflow recovery)
  // signal - AbortSignal (pass to LLM calls)

  // Cancel:
  return { cancel: true };

  // Custom summary:
  return {
    compaction: {
      summary: "Your summary...",
      firstKeptEntryId: preparation.firstKeptEntryId,
      tokensBefore: preparation.tokensBefore,
      // usage: summaryResponse.usage, // Optional; included in session totals
      details: { /* custom data */ },
    }
  };
});
```

#### Converting Messages to Text

To generate a summary with your own model, convert messages to text using `serializeConversation`:

```typescript
import { convertToLlm, serializeConversation } from "@inclusionAI/lingcode";

pi.on("session_before_compact", async (event, ctx) => {
  const { preparation } = event;
  
  // Convert AgentMessage[] to Message[], then serialize to text
  const conversationText = serializeConversation(
    convertToLlm(preparation.messagesToSummarize)
  );
  // Returns:
  // [User]: message text
  // [Assistant thinking]: thinking content
  // [Assistant]: response text
  // [Assistant tool calls]: read(path="..."); bash(command="...")
  // [Tool result]: output text

  // Now send to your model for summarization
  const { summary, usage } = await myModel.summarize(conversationText);
  
  return {
    compaction: {
      summary,
      firstKeptEntryId: preparation.firstKeptEntryId,
      tokensBefore: preparation.tokensBefore,
      usage,
    }
  };
});
```

See [custom-compaction.ts](../examples/extensions/custom-compaction.ts) for a complete example using a different model.

### session_before_tree

Fired before `/tree` navigation. Always fires regardless of whether user chose to summarize. Can cancel navigation or provide custom summary.

```typescript
pi.on("session_before_tree", async (event, ctx) => {
  const { preparation, signal } = event;

  // preparation.targetId - where we're navigating to
  // preparation.oldLeafId - current position (being abandoned)
  // preparation.commonAncestorId - shared ancestor
  // preparation.entriesToSummarize - entries that would be summarized
  // preparation.userWantsSummary - whether user chose to summarize

  // Cancel navigation entirely:
  return { cancel: true };

  // Provide custom summary (only used if userWantsSummary is true):
  if (preparation.userWantsSummary) {
    return {
      summary: {
        summary: "Your summary...",
        // usage: summaryResponse.usage, // Optional; included in session totals
        details: { /* custom data */ },
      }
    };
  }
});
```

See `SessionBeforeTreeEvent` and `TreePreparation` in the types file.

## Settings

Configure compaction in `~/.lingcode/agent/settings.json` or `<project-dir>/.lingcode/settings.json`:

```json
{
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384,
    "keepRecentTokens": 20000
  }
}
```

| Setting | Default | Description |
|---------|---------|-------------|
| `enabled` | `true` | Enable auto-compaction |
| `reserveTokens` | derived | Tokens reserved for the next answer. Unset: derived from the model as `min(maxTokens + 2048, 25% of the window)`. Set: used as written, then capped at half the window |
| `keepRecentTokens` | `20000` | Recent tokens to keep (not summarized), capped at `threshold - summaryOutputCap` so a compacted context fits back under the threshold |
| `modelOverrides` | `{}` | Per-model `reserveTokens`/`keepRecentTokens`, keyed by exact `"provider/modelId"` (case-sensitive — copy the id as the model picker shows it) |

Disable auto-compaction with `"enabled": false`. You can still compact manually with `/compact`.

Invalid token values in the file (negative numbers, non-integers, strings) are reported as settings errors at load time and ignored — resolution falls back to the next level (override → ordinary → default). The per-turn compaction check never throws on a bad settings value.

## Ling-Harness Compaction Customizations (compact-guard)

Core compaction follows upstream pi semantics. All Ling-Harness-specific compaction behaviour lives in the `compact-guard` extension (`extensions/lingcode/compact-guard/`), which is **part of the default built-in set** (loaded with no flags). Disable it per run with `--disable-extensions compact-guard` or `LINGCODE_DISABLE_EXTENSIONS=compact-guard`, or load no built-ins at all with `--no-lingcode-extensions`. Disabled, every touchpoint below degrades to the ling-harness behavior: split turns always run the two-request flow (a sole-turn session summarizes through the thin turn-prefix outline), summaries carry no dedicated file/user-message record sections, no transcript pointer is appended, and a `length`-stopped summary always fails. Configurations that use `--no-lingcode-extensions --enable-extensions <names>` must include `compact-guard` in that list to keep Ling-Harness compaction semantics; a configuration without it uses ling-harness semantics.

The extension registers itself through the compact-guard bridge (`registerCompactGuardBridge` from `@earendil-works/pi-agent-core`), a process-global, model-agnostic touch registry. Because it is process-global it also covers compaction in subagent sessions (`noExtensions`) and one-shot summarization calls that never pass the extension runner.

| Touchpoint | ling-harness behavior (compact-guard off) | compact-guard behavior (default) |
|------------|--------------------------|-------------------------------------|
| `resolveSummarization` | Layer-split as in ling-harness: the coding-agent core rejects a `length` stop ("must not become a session checkpoint") and stray tool calls at call sites; the pi-agent-core harness does not adjudicate content at all (aborted/error only) and passes responses through | Salvages a `length`-stopped summary by dropping the trailing partial section (≥500 chars); only an unusable fragment fails. Failing summarization leaves the session stuck against the context wall, which is worse than a summary that lost its last section. Stray tool calls still rejected (both layers) |
| `shouldFoldTurnPrefix` | A split turn always runs the two-request history + turn-prefix flow | Folds the prefix back into the history input when splitting does not pay off: no history before the turn start (the prefix is the whole compactable range) or an estimated prefix < 8000 tokens — one round trip instead of two |
| `summarizationThinkingLevel` | Summarization uses the session's thinking level | Summarization thinking off by default (a transform, not a reasoning task; its reasoning tokens are discarded while competing for the output budget). `LINGCODE_COMPACTION_THINKING=on` restores the session level |
| `enhanceSummary` | Fresh summaries stored as generated | Prepends pinned verbatim anchors: the session's genesis task statement is persisted in a `<pinned-user-instructions>` block and re-pinned every generation, independent of model compliance |
| `getSummarizationPrompt` | Stock ling-harness outline | Extended outline: `## All User Messages` (verbatim mid-session user feedback) and `## Files and Code Sections` with READ/MODIFIED labels; turn-prefix prompt stays stock |
| `serializeToolResult` | Head-only truncation in `serializeConversation` (first 2000 chars, rest dropped) | Head+tail retention (2000 head + 500 tail, truncation marker in the middle): the bash `</persisted-output>` closing tag and timeout/abort status lines, pytest summaries, and compiler errors sit in the tail and otherwise never reach the summary input; `Exit code N` and the persisted-output path sit in the head |
| `appendTranscriptPointer` | Compact summaries render as stored | Adds a transcript-recovery pointer at message-assembly time (the stored entry stays pure) when `LINGCODE_COMPACTION_TRANSCRIPT_PATH` is set; env-only, the session JSONL is not used as a fallback |

Intentional core divergences kept regardless of the plugin (fork decisions, see `AGENTS.md` and `docs/lingcode-divergence.md`):

- Machine file lists (`<read-files>`/`<modified-files>` + `CompactionEntry.details`) stay removed; upstream still ships them.
- `role:"system"` messages (persisted task reminders) remain conversation content — counted by cut-point estimation and folded into summaries (providers differ: mid-conversation `system` is passed through where supported, and Anthropic uses a user message plus a `<system-reminder>` fallback) — instead of pi's #9548 snapshot-replay design.
