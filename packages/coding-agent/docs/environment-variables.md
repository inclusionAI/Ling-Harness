# Environment Variables

Ling-Harness uses environment variables in three ways:

- Variables such as `PI_OFFLINE` configure the Ling-Harness process.
- Ling-Harness sets process markers so child processes and tooling can identify the launching agent.
- Commands run by the LLM-callable bash tool receive `PI_*` variables describing the current session.

Provider API-key variables are documented separately in [Providers](providers.md#environment-variables-or-auth-file).

## Process Marker

The CLI and RPC entry points set two process markers:

- `AI_AGENT=pi` is a generic agent-attribution marker: tooling reads the value to learn which agent launched the process.
- `PI_CODING_AGENT=true` is Pi-specific and lets child processes detect that they run inside Ling-Harness.

Child processes inherit both markers. They are not session-specific and are not set automatically when Ling-Harness is embedded through the SDK.

## Bash Tool Session Environment

Commands run by the bash tool receive the current Ling-Harness session state:

| Variable | Description |
|----------|-------------|
| `PI_SESSION_ID` | Current session ID |
| `PI_SESSION_FILE` | Absolute path to the current session JSONL file; unset for ephemeral sessions |
| `PI_PROVIDER` | Currently selected model provider |
| `PI_MODEL` | Currently selected model ID |
| `PI_REASONING_LEVEL` | Current effective reasoning level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` |

The values are resolved when each command starts. Switching models or changing the reasoning level therefore affects the next bash command without restarting Ling-Harness. `PI_PROVIDER` and `PI_MODEL` identify the selected Ling-Harness model, not a different upstream model that a router may choose internally.

When asked which model or provider is running, inspect these variables instead of inferring the answer from the system prompt:

```bash
printf '%s/%s\n' "$PI_PROVIDER" "$PI_MODEL"
printf 'reasoning=%s session=%s\n' "$PI_REASONING_LEVEL" "$PI_SESSION_ID"
```

The session file can be inspected directly when the session is persistent:

```bash
if [ -n "$PI_SESSION_FILE" ]; then
  tail -n 1 "$PI_SESSION_FILE"
fi
```

These variables are injected into the LLM-callable bash tool. They are not injected into user-entered `!` or `!!` commands.

### Custom Bash Tools

Bash tools created with `createBashTool()` expose the session environment by default when registered with Ling-Harness. Injection happens before `spawnHook`, so a hook receives the variables in `ctx.env`:

```typescript
const bashTool = createBashTool(cwd, {
  spawnHook: (ctx) => ({
    ...ctx,
    env: { ...ctx.env, CI: "1" },
  }),
});
```

Disable session metadata independently of the spawn hook:

```typescript
const bashTool = createBashTool(cwd, {
  exposeSessionEnvironment: false,
  spawnHook: (ctx) => ctx,
});
```

When disabled, Ling-Harness removes inherited values for these variables so nested Ling-Harness processes do not expose stale parent-session metadata.

## Ling-Harness Process Configuration

These variables are read by Ling-Harness itself:

| Variable | Description |
|----------|-------------|
| `PI_CODING_AGENT_DIR` | Override the config directory; default is `~/.lingcode/agent` |
| `PI_CODING_AGENT_SESSION_DIR` | Override session storage; overridden by `--session-dir` |
| `PI_PACKAGE_DIR` | Override the package directory, useful for Nix/Guix store paths |
| `PI_OFFLINE` | Disable startup network operations, including update checks, package updates, model catalog refresh, and tool downloads |
| `PI_SKIP_VERSION_CHECK` | Disable the version update check at startup |
| `LINGCODE_VERSION_CHECK_URL` | Release endpoint used for update checks and `lingcode update --self`. Unset in this build, which disables both; point it at a release source to enable them |
| `PI_TELEMETRY` | Override provider attribution headers (`enableInstallTelemetry`, off by default): `1`/`true`/`yes` or `0`/`false`/`no` |
| `PI_CACHE_RETENTION` | Set to `long` for extended provider prompt caching where supported |
| `PI_BASH_MAINTAIN_PROJECT_WORKING_DIR` | When truthy, the bash tool pins the working directory to the session directory before every call and never carries a `cd` forward |
| `PI_SHARE_VIEWER_URL` | Override the base URL used by `/share` |
| `LINGCODE_CODEMODE` | Select the `codemode` mode after `defaultTools`, `--tools`, `--exclude-tools`, and `--no-tools` are resolved: `off` forces the tool off, `on` forces it on with the default presentation, and `only` forces it on and hides the direct tool declarations (`codemode.mode: "only"`). `on` and `only` override the `codemode.mode` setting. The three words are strict: the earlier `1`/`0`/boolean spellings are rejected rather than mapped to a mode. Read when a session is created. Unset or empty keeps the normal selection, which is off unless `defaultTools` or `--tools` activates the tool. An unrecognized value, or an exclude pattern matching `codemode` while forcing it on, fails session creation instead of silently running another mode |
| `PI_HARDWARE_CURSOR` | Set to `1` to show the hardware cursor; see [Terminal setup](terminal-setup.md) |
| `PI_TUI_ESC_TIMEOUT` | How long to wait after a lone ESC before treating it as Escape, in milliseconds; defaults to `100` over SSH and `10` otherwise. Increase if Alt-key input is misread as Escape |
| `VISUAL`, `EDITOR` | External editor fallback when `externalEditor` is unset |
| `HTTP_PROXY`, `HTTPS_PROXY` | Proxy outbound HTTP requests |

## Compaction

Both variables take effect with the `compact-guard` extension, which is loaded by default; disable it with `--disable-extensions compact-guard` (core compaction then follows upstream pi behavior, see [Compaction](compaction.md#ling-harness-compaction-customizations-compact-guard)).

| Variable | Description |
|----------|-------------|
| `LINGCODE_COMPACTION_TRANSCRIPT_PATH` | Path a compacted session can read to recover pre-compaction detail. Only used when set (no session-file fallback: the JSONL transcript is large and mostly irrelevant). If your environment keeps a full transcript log, point this at it |
| `LINGCODE_COMPACTION_THINKING` | Set to `on` to let summarization requests use the session's thinking level. Off by default: summarization is a transform, and its reasoning tokens are discarded while competing with the summary for the output budget |

Provider credentials such as `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and cloud-provider configuration are listed in [Providers](providers.md#environment-variables-or-auth-file).
