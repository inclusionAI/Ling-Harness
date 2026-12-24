# Divergence from upstream

What ling-harness changes relative to the upstream points recorded in [docs/lingcode-upstream.md](lingcode-upstream.md), by package — so a reader (or a future merge) can tell at a glance which files are ours.

Counts below are file counts against upstream `v0.84.2`. **Untouched** means byte-identical, or differing only in comments, TypeScript types, or string literals — i.e. no runtime change.

| Package | Upstream files | Untouched | Runtime logic changed | Added | Removed |
|---|---:|---:|---:|---:|---:|
| `packages/coding-agent` | 649 | 436 (67%) | 146 (+43 docs/config) | 208 | 24 |
| `packages/ai` | 327 | 286 (87%) | 38 (+3 docs/config) | 12 | 0 |
| `packages/agent` | 86 | 61 (71%) | 22 (+3 docs/config) | 7 | 0 |
| `packages/tui` | 92 | 76 (83%) | 14 (+2 docs/config) | 4 | 0 |
| `packages/evals` | 19 | 13 (68%) | 2 (+2 docs/config) | 2 | 2 |
| `packages/telemetry` | 12 | 9 (75%) | 0 (+3 docs/config) | 0 | 0 |
| `packages/session-backends` | 37 | 36 (97%) | 0 (+1 docs/config) | 0 | 0 |
| `packages/codemode` | — | — | — | 25 | — |

`packages/codemode` has no upstream counterpart in this baseline; see [lingcode-upstream.md](lingcode-upstream.md#not-from-this-baseline).

## packages/coding-agent — the product

The fork's own package (`@inclusionAI/lingcode`). Identity lives here: the `lingcode` bin, `piConfig.configDir: ".lingcode"`, appName, repo URL, and the User-Agent string. Renames in this package are intentional.

- **`extensions/lingcode/`** — 44 new files, the built-in plugin set: `bg-shell`, `compact-guard`, `output-anomaly-guard`, `subagent`, `task`, `verification-v2`, `workflow-prompt`, plus `shared`. Mechanically documented in [docs/lingcode.md](lingcode.md).
- **`src/core/`** — 44 changed files + 12 new: the harness-side hooks the extensions ride on (output-hook bridge covering sub-agent and summarisation calls, compaction pipeline, session transcript recovery pointer, tool semantics).
- **`test/suite/`** — 21 new regression cases pinning the harness behaviours.
- **`docs/`** — rewritten for ling-harness; upstream docs for dropped features went with them.

## packages/agent — harness core

Changes are marked inline with `// LingCode: <why>`, which is the convention recorded in [AGENTS.md](../AGENTS.md).

- New: `src/harness/compaction/compact-guard-bridge.ts`, `src/harness/utils/bash-utils.ts`.
- Changed: `src/agent-loop.ts` (+352/−59) — thinking-off fallback turn, length-resume that keeps the truncated attempt, re-sample salt, provisional-preview retraction; `src/harness/session/context.ts` — transcript recovery pointer.
- Why: the loop-level behaviours that long-horizon runs need. These are generic enough to be upstreamable.

## packages/ai — provider and API layer

- New: `src/api/system-reminder.ts`, `packages/ai/scripts/openrouter-reasoning-options.ts`, 9 tests.
- `packages/ai/scripts/generate-models.ts` fetches `https://models.dev/api.json` (the same source upstream uses); it can also read a local `packages/ai/scripts/models-dev-snapshot.json` when present, but no snapshot is distributed here, so a normal run takes the fetch path. Unlike upstream, the generated catalog under `src/providers/data/` is committed (MIT, attributed in [NOTICE](../NOTICE)): it is what the build and the tests expect, so a checkout needs neither network nor a generation step. Regenerate it deliberately with `npm run generate-models` and review the diff — upstream's catalog changes under us, and the tests pin model ids that it has since dropped.
- Changed (38 code files): API adapters (`anthropic-messages`, `bedrock-converse-stream`, `mistral-conversations`, `openai-completions`, `lazy`, `simple-options`), `src/models.ts`, `src/index.ts`, and the `src/utils/` helpers (`retry`, `provider-retry`, `event-stream`, `json-parse`, `estimate`), plus the `faux` / `radius` providers.
- Why: mid-history `system` messages with a fallback for providers that lack that branch, provider-specific reasoning and tool-choice handling, offline-first catalog generation.

## packages/tui — terminal layer

Mostly identity wiring: the `.lingcode` config directory, `lingcode-debug.log` / `lingcode-crash.log` log names. Three new render tests. 83% of the package is untouched.

## packages/evals, telemetry, session-backends

- **`evals`** — renames the harness to `createLingcodeHarness` (`src/lingcode-harness.ts`) and drops two upstream cases.
- **`telemetry`** — code untouched; changes are packaging only (`private: true`, no `prepublishOnly`, repo URL). Its README keeps upstream wording.
- **`session-backends`** — effectively upstream verbatim.

## Recording a new entry

Add an entry when a change lands on upstream-tracked files, and re-check the counts after a merge:

```markdown
### YYYY-MM-DD — <one-line title>

- **Package:** `packages/<pkg>` (`@<package-name>`), <area>
- **Reason:** <what was wrong or missing>
- **Change:** <what changed, and what upstream behaviour is retained when the option is off>
- **Upstreamable:** yes / no — <why>
- **Validation:** <tests that pin it>
```