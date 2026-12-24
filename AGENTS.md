# Development Rules

> ling-harness is a fork of pi (`earendil-works/pi`, formerly `pi-mono`). These rules cover working in this repository.
> The brand name is Ling-Harness; the product's identity identifiers — bin, `configDir`, package name,
> log names, env prefix — stay `lingcode` and are not renamed with the brand. Upstream merges can
> revert the fork identity; `npm run check:lingcode-identity` reports what a merge dropped. Reapply the
> rename changes the check reports as missing, then re-run it.

## Conversational Style

- Keep answers short and concise
- No emojis in commits, issues, PR comments, or code
- No fluff or cheerful filler text (e.g., "Thanks @user" not "Thanks so much @user!")
- Technical prose only, be direct
- Use concise, clear, simple language. Define unavoidable jargon before using it.
- Explain non-trivial designs and problems as: problem, concrete example or short trace, then solution. State why the solution is necessary and distinguish it from optional complexity.
- Prefer concrete behavior and small illustrations over abstract summaries, dense terminology, or unexplained lists of changes.
- When the user asks a question, answer it first before making edits or running implementation commands.
- When responding to user feedback or an analysis, explicitly say whether you agree or disagree before saying what you changed.

## Code Quality

- Read files in full before wide-ranging changes, before editing files you have not fully inspected, and when asked to investigate or audit. Do not rely on search snippets for broad changes.
- No `any` unless absolutely necessary.
- Inline single-line helpers that have only one call site.
- Check node_modules for external API types; don't guess.
- **No inline imports** (`await import()`, `import("pkg").Type`, dynamic type imports). Top-level imports only.
- Never remove or downgrade code to fix type errors from outdated deps; upgrade the dep instead.
- Use only erasable TypeScript syntax (Node strip-only mode) in code checked by the root config (`packages/*/src`, `packages/*/test`, `packages/coding-agent/examples`) and by `tsconfig.extensions.json` (`packages/coding-agent/extensions`): no parameter properties, `enum`, `namespace`/`module`, `import =`, `export =`, or other constructs needing JS emit. Use explicit fields with constructor assignments.
- Always ask before removing functionality or code that appears intentional.
- Do not preserve backward compatibility unless the user asks for it.
- Never hardcode key checks (e.g. `matchesKey(keyData, "ctrl+x")`). Add defaults to `DEFAULT_EDITOR_KEYBINDINGS` or `DEFAULT_APP_KEYBINDINGS` so they stay configurable.
- Never modify `packages/ai/src/models.generated.ts` directly; update `packages/ai/scripts/generate-models.ts` instead, then regenerate. Including the resulting `models.generated.ts` diff is always OK, even if regeneration includes unrelated upstream model metadata changes.

## Commands

- After code changes (not docs): `npm run check` (full output, no tail). Fix all errors, warnings, and infos before committing. Does not run tests.
- Never run `npm run build` or `npm test` unless requested by the user.
- Never run the full vitest suite directly: it includes e2e tests that activate when endpoint/auth env vars are present. For all non-e2e tests, run `./test.sh` from the repo root. Otherwise run specific tests from the package root:
  - Vitest: `node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/specific.test.ts`
  - `packages/tui` (`node:test`): `node --test test/specific.test.ts`
- If you create or modify a test file, run it and iterate on test or implementation until it passes.
- For `packages/coding-agent/test/suite/`, use `test/suite/harness.ts` + the faux provider. No real provider APIs, keys, or paid tokens.
- Put issue-specific regressions under `packages/coding-agent/test/suite/regressions/` named `<issue-number>-<short-slug>.test.ts`.
- For ad-hoc scripts, `write` them to a temp file (e.g. `/tmp`), run, edit if needed, remove when done. Don't embed multi-line scripts in `bash` commands.
- Never commit unless the user asks.

## Dependency and Install Security

- Treat npm dep and lockfile changes as reviewed code. Direct external deps stay pinned to exact versions.
- When updating `undici`, you MUST read its changelog/release notes for the target version and evaluate whether any changes may affect functionality before applying the update.
- Hydrate/update locally with `npm install --ignore-scripts`; clean/CI-style with `npm ci --ignore-scripts`. Don't run lifecycle scripts unless the user asks.
- If dep metadata changes, refresh `package-lock.json` with `npm install --package-lock-only --ignore-scripts`.
- If `packages/coding-agent/npm-shrinkwrap.json` needs regen, run `node scripts/generate-coding-agent-shrinkwrap.mjs` (verify with `--check` or `npm run check`). New deps with lifecycle scripts require review and an explicit allowlist entry in that script; never add one silently.
- Pre-commit blocks lockfile commits unless `PI_ALLOW_LOCKFILE_CHANGE=1`. Don't bypass unless the user wants the lockfile change committed.

## Git

Multiple ling-harness sessions may be running in this cwd at the same time, each modifying different files. Git operations that touch unstaged, staged, or untracked files outside your own changes will stomp on other sessions' work. Follow these rules:

Committing:

- Only commit files YOU changed in THIS session.
- Stage explicit paths (`git add <path1> <path2>`); never `git add -A` / `git add .`.
- Before committing, run `git status` and verify you are only staging your files.
- `packages/ai/src/models.generated.ts` may always be included alongside your files.
- Message format: `{feat,fix,perf,docs,refactor,test,chore}[(ai,tui,agent,coding-agent)]: <commit message> (optionally multiple lines)`. Message is informative and concise.

Never run (destroys other agents' work or bypasses checks):

- `git reset --hard`, `git checkout .`, `git clean -fd`, `git stash`, `git add -A`, `git add .`, `git commit --no-verify`.

If rebase conflicts occur:

- Resolve conflicts only in files you modified.
- If a conflict is in a file you did not modify, abort and ask the user.
- Never force push.

## Naming boundary (pi vs lingcode)

The boundary is **by package**, not by line. It keeps upstream text upstream, which is what keeps merges cheap: every upstream line we rewrite is a line that conflicts again on the next merge.

- **Upstream-named packages** (`packages/{ai,agent,tui,codemode,evals,telemetry,session-backends}`): keep the upstream package name, `configDir`, paths, docs, and comments as `pi` / `Pi`. Do not rewrite upstream prose to say lingcode — add new code instead.
- **`packages/coding-agent`** (`@inclusionAI/lingcode`, the product package): use `lingcode`.
- **Shared API concepts** stated in upstream comments that appear in both an upstream package and `coding-agent` (e.g. the `thinkingLevelMap` doc comment) follow the upstream package — write `pi` in both, so the same sentence does not read two ways.
- **Functional identity values are always lingcode**, wherever they live: `configDir` `.lingcode`, `~/.lingcode/agent/*`, `lingcode-*.log` log names, the User-Agent string, `X-OpenRouter-Title`, bundle/archive names, `repo.url`, the `lingcode` bin.
- **Mark fork additions** inside upstream files with `// LingCode: <why>` so a merge shows what is ours at a glance.
- **Name the upstream project "pi"** when referring to it; say so explicitly in outward-facing docs (`README.md` → Acknowledgements).

To classify a line: diff it against the same path in the upstream baseline (see [docs/lingcode-upstream.md](docs/lingcode-upstream.md)). If it differs only by the product word, it is upstream text — restore `pi`. If the sentence was written for lingcode, it is ours.

## Issues and PRs

When reviewing PRs:

- Do not move the worktree to the PR branch unless the user explicitly asks.
- Inspect metadata, commits, and patches with `git show` / `git diff` against fetched refs, without switching branches.
- Keep comments concise, technical, in the user's tone.

When creating issues:

- Add `pkg:*` labels for affected packages (`pkg:agent`, `pkg:ai`, `pkg:coding-agent`, `pkg:tui`); use all that apply.

When closing issues via commit:

- Include `fixes #<number>` or `closes #<number>` in the message so merging auto-closes the issue. For multiple issues, repeat the keyword per issue (`closes #1, closes #2`); a shared keyword (`closes #1, #2`) only closes the first.

Contributions are accepted under the Ant Group Individual Contributor License Agreement (CLA), signed once through the project's CLA assistant on your first pull request. There is no contributor gate — issues and PRs are reviewed as maintainer time allows.

## Testing the Interactive Mode with tmux

Run the TUI in a controlled terminal (from the repo root):

```bash
tmux new-session -d -s lingcode-test -x 80 -y 24
tmux send-keys -t lingcode-test "./lingcode-test.sh" Enter
sleep 3 && tmux capture-pane -t lingcode-test -p     # capture after startup
tmux send-keys -t lingcode-test "your prompt here" Enter
tmux send-keys -t lingcode-test Escape               # special keys (also C-o for ctrl+o, etc.)
tmux kill-session -t lingcode-test
```

`lingcode-test.sh` launches the TUI via tsx directly from the working tree's TypeScript sources (no build step), so edits take effect on the next launch. Unaffected by the `pi`→`lingcode` bin rename.

## Changelog

Do not edit `CHANGELOG.md` — the project's developers add entries themselves. The conventions below document the format they use.

Location: `packages/*/CHANGELOG.md` (one per package).

Sections under `## [Unreleased]`: `### Breaking Changes` (API changes requiring migration), `### Added`, `### Changed`, `### Fixed`, `### Removed`.

Rules:

- All new entries go under `## [Unreleased]`. Read the full section first and append to existing subsections; never duplicate them.
- Released version sections (e.g. `## [0.12.2]`) are immutable; never modify them.
- Work branches are the working baseline: record entries under `## [Unreleased]` there too. Upstream's "no changelog entries outside `master` or a pull request" rule does not apply to ling-harness, which does not release through upstream's pipeline (see Releasing).

Attribution:

- Internal (from issues): `Fixed foo bar (#123)`
- External contributions: `Added feature X (#456 by @username)`

## Releasing

ling-harness releases binaries only and never publishes to npm — the npm chain is deleted (`scripts/publish.mjs` is gone and every workspace package is `private`; guarded by `scripts/check-lingcode-identity.mjs`). Releases are cut by pushing a `v*` tag: GitHub Actions `build-binaries.yml` builds from a source archive in a clean environment and publishes the binary plus a source-archive Release. That tag push is the only release path — never build or upload release artifacts by hand. Upstream's npm trusted publishing, pi.dev/R2 announcement, bun binary channel, and `/cl` prompt stay unused.

Versioning: packages stay lockstep. The version lives in `packages/coding-agent/package.json`; bump it with `npm run version:major` / `version:minor` / `version:patch`, which syncs the internal dependency ranges and lockfiles.

## User Override

If the user's instructions conflict with any rule in this document, ask for explicit confirmation before overriding. Only then execute their instructions.
