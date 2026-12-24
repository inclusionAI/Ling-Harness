# Changelog

> Ling-Harness keeps its own changelog from the fork point onward. Release history
> before that belongs to the upstream project this is derived from and is not
> published with this repository or package.


## [Unreleased]

## [1.0.0] - 2026-12-23

### Added

- First public release of Ling-Harness: a terminal coding agent for long-horizon work, shipped as self-contained binaries for macOS, Linux, and Windows (x64 and arm64), with bundled `fd` and `ripgrep`.

## [0.84.2] - 2026-08-14

### Added

- Release archives can ship prebuilt `fd` and `rg` under `bin/`; the tool lookup checks that directory before `PATH`, so `find`/`grep` work without a network download, and a system copy still wins when present.
- Added the `LINGCODE_CODEMODE` switch (`on` / `only` / `off`) to force the codemode presentation mode from one settings file. An unrecognized value fails session creation instead of silently selecting a different mode.
- Added the tool exposure model and finished the `codemode` port on top of it: `ToolDefinition.exposure` (`direct` / `model-only` / `codemode` / `deferred` / `hidden`) decides whether a tool is declared and whether scripts may call it, `ctx.tools` is the callable set, `prepareLoadout` may rewrite or hide declarations, and `codemode` builds its description from that set so it never advertises a tool a script cannot reach. MCP and the Cloudflare/remote sandboxes are still not ported.
- Added `outputSchema` / `structuredContent` to the tool contract: a result may carry machine-readable content, which nested codemode calls resolve instead of the text, without it being sent to the model.
- Added state-projection task notifications to `subagent`: a background task's `<task-notification>` is a live projection of the task registry rather than a one-shot message, so an undelivered notification survives an Esc, a failed injection, or a restart. A result is consumed by `MessageAgent` or by reading the task's output file.
- Added a round lifecycle to the task panel: a 5s all-completed window clears the list and records a `taskRoundReset` entry, so resume and branch switches replay the same round boundary. Id allocation uses a high-water mark so a deleted id is never reused.
- Bare `exit` / `quit` now leave the REPL instead of being sent as a prompt. Near-misses (`Exit`, `exit please`, `;exit`) are still ordinary prompts.
- Added a TUI surface to the `task` extension: compact single-line renderers for `TaskCreate` / `TaskGet` / `TaskUpdate` / `TaskList`, plus a persistent panel above the editor.
- Added a TUI surface to the `subagent` extension: a footer status line, an `/agents` overlay listing background tasks, and a collapsed renderer for merged task notifications.
- Added an output-anomaly-guard bridge so verification and file-search sub-agent sessions, and compaction summarisation calls, run the same guard as the main session.
- Added task-to-test coverage hooks to the verification workflow: locate the feature's tests, run them explicitly, fix the source rather than the test, then run the affected package's suite.
- Added a `targeted_tests` section to verification-v2 audit reports; `SubmitReport` re-runs each command and reconciles the reported outcome against the real exit code.
- Added literal tool-call leak reconstruction to the output-anomaly guard: a response whose text contains complete `<tool_call>` frames is deterministically rebuilt into executable structured calls instead of being retried.
- Added `durationMs` to `ToolRenderContext` and `tool_execution_end`; the bash renderer shows `Took` from it, which also works for a result restored from a transcript.
- Added `aborted` to `agent_settled`, distinguishing a run cut off by cancellation from one the model stopped on its own.
- Added `messageType` to `before_agent_start`; custom-message runs now emit the event at all, so a handler's system prompt is applied for the rest of the run.
- Added the opt-in `codemode` tool and the `packages/codemode` QuickJS sandbox: the model writes JavaScript that calls other tools, and nested calls go through `ctx.executeTool()` so argument validation and the `tool_call` / `tool_result` hooks still apply.
- Added `ReadToolDetails.moreLines`, so a `tool_result` consumer can tell a complete read from one whose tail was never returned without parsing the continuation notice.
- Added `BashBgStop` to the `bg-shell` extension (SIGKILL to the process group, no completion notification), complementing the subagent `TaskStop`; `BashBgStatus` renamed its parameter to `task_id`.
- Added `ctx.executeTool()`, `ctx.getActiveTools()`, and `ToolDefinition.defaultActive` to the extension API.
- Added a codemode TUI renderer showing the syntax-highlighted script while it runs, the nested calls, and the output; an unfinished minified-JSON result can no longer fill the screen.
- Added a collapsed-by-default renderer for `bg-shell` notifications, folding each task into one summary line.
- Added a single-line deep-collapse for historical `codemode` rows, keeping a short output preview so a failure reason stays visible without ctrl+O.
- Bundle installs support self-update: `lingcode update` verifies and switches to a new build, `--rollback` returns to the previous one, and the switch happens last so an interrupted update leaves the previous build working.
- Added `summary` to the `codemode` tool result details (`status`, `nestedCalls`, `nestedDurationMs`), because a row's wall time hides the time its nested calls took.

### Changed

- `enableInstallTelemetry` now defaults to `false`: attribution headers naming lingcode on OpenRouter, Cloudflare, and direct NVIDIA NIM requests are opt-in, matching the first-time-setup copy and the default-off posture of the other mechanisms.
- `AuditSpec` and `Agent` are now `model-only`: the model still calls them directly, but a codemode script can no longer reach them, because both can run for minutes and a script deadline would kill them mid-run.
- The `codemode` description lists every non-deferred callable tool by default; `codemode.inlineBudget` is now an opt-in cap. Bounded size comes from `deferred` exposure plus `tool_search`.
- When a budget is set, the catalog keeps the core built-ins (`Read`, `Bash`, `Edit`, `Write`, active `grep`/`find`/`ls`) and round-robins the rest across namespaces, instead of filling the budget cheapest-first. Omitted tools are named in one line.
- The `codemode` description's discovery line now states that a tool exposed only for direct calls is not callable from a script.
- The `codemode` timeout result says what to change: raise `timeout_ms` on the first line and keep the nested call's timeout at or below it. Its default budget derives from Bash's own default deadline, so the two cannot drift.
- The `verification-v2` gate nudge no longer fires for an identity where an audit already failed; the suppression lasts for the session and does not consume the once-per-session nudge budget.
- `tool_search` runs sequentially: it reads the active set and writes it back, so two calls in one message could otherwise lose a load.
- The `codemode` extension reads `codemode.mode` / `codemode.inlineBudget` once per loadout rebuild and takes its prompt guidelines from the loadout.
- The `bg-shell` completion notification and the `BashBgStatus` terminal read share one tail reader and the core `formatSize`.
- Environment boolean flags now use one vocabulary (`1`/`true`/`on`/`yes`, `0`/`false`/`off`/`no`, case-insensitive and trimmed). The strict `LINGCODE_CODEMODE` mode switch keeps its own parser on purpose: an unknown value must fail the run.
- `bg-shell` output is now Read-first: the tool description, start result, notification footer, and `BashBgStatus` all point at the log file, and a Read of a finished task's log no longer consumes the task, so the notification still carries the exit code.
- Read no longer loads oversized text files into memory: text reads go through one streaming line-range engine, so memory stays bounded by the output limit while it still scans to EOF for an exact line count. A 300 MB file drops from roughly 1.3 GB peak RSS to about 7 MB. Blocked device paths and binary files are refused before being read or decoded.
- A tool can now report a failure by returning `isError: true`; the `tool_result` hook may override the flag.
- Compaction, tool-result-GC, and output-floor estimates now use pi-ai's characters-per-token ratio (3.5) instead of a local `chars / 4`, which was making those gates read about 14% more room than the request clamp grants.
- Raised the verification-v2 audit turn cap 30 → 100 and removed the report size cap; byte count is recorded as `reportBytes` telemetry and rendering truncates at the edges.
- The output-anomaly guard's toollike retry budget now defaults to 2 and records the leaked content's fingerprint, so a guided retry that reproduces the leak byte-for-byte is not retried again.
- The task extension's verification nudge and re-mark counters are now per round instead of per session, since the task list can be cleared several times within one session.
- The task panel projects its rows at render width instead of the width captured when the widget was created, so a resize no longer leaves rows truncated or wrapped.
- Rebalanced verification-v2 for long-running sessions and then rolled back the audit-depth tightening: hard audit timeout 30 → 45 min with the soft deadline as a wrap-up tier, the per-task stop-loss became a cumulative wall-clock budget, and `SubmitReport` re-runs ALIGNED check witnesses again.
- The collapsed `codemode` history row now keeps a 3-line output preview under its summary instead of collapsing to the summary line alone.

### Fixed

- Fixed the repeat-guard extension polluting the interactive TUI: its telemetry now goes to `~/.lingcode/logs/lingcode-<date>.log` when stderr is a terminal, while a redirected stderr still gets raw lines for offline log and CI collection.
- Fixed a flaky `agent-session-compaction` characterization test that asserted an exact event list the first pass legitimately invalidates.
- Fixed a same-build reinstall pruning the recorded rollback target, which made a later `lingcode update --rollback` fail with "Previous build directory is missing".
- Fixed `lingcode --version` truncating a build id at the first `+`, which hid which build was installed.
- Fixed the update notice dropping its changelog link: the URL was declared and rendered but never populated.
- Fixed a discarded preview attempt leaving the tool row before it permanently deep-collapsed.
- Fixed `/share` failing when the temporary JSONL export could not be written; only the HTML export is published.
- Fixed source-archive builds stamping `gitSha: "unknown"` into `build-source.json`.
- Fixed the first-time setup and settings copy promising data collection that does not exist, and advertising a `/privacy` command that is not registered.
- Fixed the identity scan covering only `src`: the built-in extensions ship inside the package and render user-visible text too.
- Fixed `install.json` field validation: `previousBuildId` and `binDir` were only type-checked before being used in a path or handed to the install step.
- Fixed user-visible upstream identity left in the fork — the system prompt, `auth` help, share titles, trust and tmux warnings, the first-time-setup copy, and the version-check install hint all now interpolate the product name, and the identity check pins the wording.
- Fixed the BM25 tool ranker dropping every CJK term, which made `tool_search` answer "No matching tools found" for Chinese and Japanese queries.
- Fixed Read refusing text files by `.dat` / `.data` / `.idx` extension alone; those three now let an 8 KB sample decide.
- Fixed Read's image-path failure mode decoding a binary into U+FFFD garbage when the header sample cannot be read; a failed `stat` also no longer falls back to reading the whole file.
- Fixed `bg-shell` treating any successful Read of a finished task's log as "tail seen", so a limit-truncated Read still delivers the tail.
- Fixed Edit silently corrupting non-UTF-8 files: the file is now decoded with a fatal UTF-8 decoder and the edit is refused instead of writing replacement characters over the original bytes.
- Fixed `subagent` waking the session after a user abort or an error-ended run; pending notifications are parked for the user's next interaction instead of auto-starting a model run.
- Fixed subagent notification-consumption and finalization edges: reading a task's output file after a `cd` now counts as consumption, a failed output write no longer leaves the model polling a placeholder, and the three hand-copied kill sequences are one helper.
- Fixed startup aborting for configurations naming a removed built-in extension; known-removed names now warn with migration guidance instead of failing.
- Restored Cloudflare AI Gateway compat-endpoint coverage in the ModelRuntime tests.
- Fixed the subagent extension's notification suppression staying permanently set after a same-process session switch.
- Fixed `-p` / `--mode json` silently succeeding on a truncated answer: print mode still prints the partial text but now writes a stderr note and exits 1.
- Fixed `-p` text mode dropping the answer when a deferred context-only message landed after the final assistant response.
- Fixed an output-anomaly guard coverage gap where degenerate output went undetected in verification and file-search sub-agent sessions and in compaction summarisation calls.
- Fixed mid-run `pi.sendSystemMessage()` never reaching subsequent requests in long-loop sessions; the loop now rebases its context messages at every turn boundary.
- Fixed Z.AI Coding Plan defaults referencing a removed model.
- Fixed `TaskUpdate` reporting a phantom subject change when the value differed only in whitespace.
- Fixed the task extension's 5s all-completed timer surviving an in-session branch switch and clearing the wrong branch.
- Fixed replay materializing a `TaskUpdate` the live session had rejected.
- Fixed task-panel subject truncation splitting ZWJ emoji and doing quadratic width work per row.
- Fixed `getShareViewerUrl` stripping the trailing slash from `PI_SHARE_VIEWER_URL`, which 404s on static hosts.
- Fixed `lingcode update --self` blaming the configuration for every failed release lookup; the lookup now reports whether it was offline, unconfigured, unreachable, or invalid.
- Fixed stale radius OAuth credentials disappearing without a word: the runtime now warns once and names both ways out.
- Fixed the provider attribution headers hardcoding the product name, so a rename cannot leave them behind.
- Fixed `THIRD_PARTY_NOTICES.md` depending on the machine that generated it: platform-conditional packages are now rendered from `package-lock.json`, and a production package missing from `node_modules` aborts the generator instead of silently dropping its license.
- Fixed `npm run build` (and everything downstream of it: `build:binary`, `build:offline`, `build-binaries.sh`) failing on an unmatched glob after the clankolas easter-egg removal deleted the only file in `src/modes/interactive/assets/`: the asset copies and the helpers that resolved them are gone.
- Fixed extensions importing the advertised `@inclusionAI/lingcode` name failing with "Cannot find module" from a published binary: the name appeared in the docs and resolved through the in-repo workspace symlink, but none of the three resolution tables extensions go through (the binary's `virtualModules`, jiti's alias map for source runs, the root `tsconfig` paths) carried it. All three now map it to the same bundled module as `@earendil-works/pi-coding-agent`.
- Fixed the published install-lock template describing itself as "the Pi installer": the description is minted by `generate-coding-agent-install-lock.mjs` and copied verbatim into the release asset, so both the generator and the checked-in artifact now say lingcode.

### Removed

- `/changelog` is temporarily disabled: the built-in list no longer advertises it and the submit handler no longer dispatches it, so typing it falls through as a normal prompt. The startup "What's New" panel is untouched.
- Removed the one-liner `scripts/install.sh`: under `bash -c` / `sh -c` it reported success on every failure, and it deleted the previous install before moving the new one into place. The docs now describe unpacking a release archive directly instead.
