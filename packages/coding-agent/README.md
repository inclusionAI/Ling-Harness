Ling-Harness is a minimal terminal coding harness. Adapt ling-harness to your workflows, not the other way around, without having to fork and modify ling-harness internals. Extend it with TypeScript [Extensions](#extensions), [Skills](#skills), [Prompt Templates](#prompt-templates), and [Themes](#themes). Put your extensions, skills, prompt templates, and themes in [Ling-Harness Packages](#ling-harness-packages) and share them with others via npm or git.

Ling-Harness ships with powerful defaults but skips features like plan mode. Instead, you can ask ling-harness to build what you want or install a third party ling-harness package that matches your workflow.

Ling-Harness runs in four modes: interactive, print or JSON, RPC for process integration, and an SDK for embedding in your own apps.

## Table of Contents

- [Quick Start](#quick-start)
- [Providers & Models](#providers--models)
- [Interactive Mode](#interactive-mode)
  - [Editor](#editor)
  - [Commands](#commands)
  - [Keyboard Shortcuts](#keyboard-shortcuts)
  - [Message Queue](#message-queue)
- [Sessions](#sessions)
  - [Branching](#branching)
  - [Compaction](#compaction)
- [Settings](#settings)
- [Context Files](#context-files)
- [Customization](#customization)
  - [Prompt Templates](#prompt-templates)
  - [Skills](#skills)
  - [Extensions](#extensions)
  - [Themes](#themes)
  - [Ling-Harness Packages](#ling-harness-packages)
- [Programmatic Usage](#programmatic-usage)
- [Philosophy](#philosophy)
- [CLI Reference](#cli-reference)

---

## Quick Start

Download the archive for your platform from the [latest release](https://github.com/inclusionAI/ling-harness/releases/latest), unpack it, and put the binary on your `PATH`:

```bash
mkdir -p ~/apps
tar -xzf lingcode-<platform>.tar.gz -C ~/apps
export PATH="$HOME/apps/lingcode:$PATH"   # add this line to your shell profile
```

The `tar.gz` archives are for macOS and Linux and unpack into a `lingcode/` directory. Windows ships `.zip`
archives whose contents sit at the top level — unzip one into its own folder (for example
`%USERPROFILE%\apps\lingcode`) and add that folder to `PATH`.

Archives cover **macOS arm64/x64**, **Linux x64/arm64**, and **Windows x64/arm64**. Each bundles its runtime, so Node.js is not required. There is no npm package and no installer script; this build has no self-update, so upgrading means downloading a newer release.

Then start ling-harness in the project you want it to work on:

```bash
cd /path/to/project
lingcode
```

To use a model, run `/login` inside ling-harness (subscriptions such as ChatGPT Plus/Pro, GitHub Copilot, xAI, or OpenRouter, or an API-key provider), or add it to `~/.lingcode/agent/models.json` and set the matching `defaultModel` in `settings.json`. Built-in providers also pick up their standard environment variables (for example `ANTHROPIC_API_KEY`) with no config.

See [Quickstart](docs/quickstart.md) for details.

Then just talk to ling-harness. By default, ling-harness gives the model four tools: `read`, `write`, `edit`, and `bash`. The model uses these to fulfill your requests. Add capabilities via [skills](#skills), [prompt templates](#prompt-templates), [extensions](#extensions), or [ling-harness packages](#ling-harness-packages).

**Platform notes:** [Windows](docs/windows.md) | [tmux](docs/tmux.md) | [Terminal setup](docs/terminal-setup.md) | [Shell aliases](docs/shell-aliases.md)

---

## Providers & Models

For each built-in provider, ling-harness maintains a list of tool-capable models. Configured provider catalogs refresh automatically; run `lingcode update --models` to force an immediate refresh. Authenticate via subscription (`/login`) or API key, then select any model from that provider via `/model` (or Ctrl+L).

**Subscriptions:**
- OpenAI ChatGPT Plus/Pro (Codex)
- GitHub Copilot

**API keys:**
- Anthropic
- Ant Ling
- OpenAI
- Azure OpenAI
- DeepSeek
- NVIDIA NIM
- Google Gemini
- Google Vertex
- Amazon Bedrock
- Mistral
- Groq
- Cerebras
- Cloudflare AI Gateway
- Cloudflare Workers AI
- xAI
- OpenRouter
- Vercel AI Gateway
- ZAI Coding Plan (Global)
- ZAI Coding Plan (China)
- OpenCode Zen
- OpenCode Go
- Hugging Face
- Fireworks
- Together AI
- Baseten
- Kimi For Coding
- MiniMax
- Xiaomi MiMo
- Xiaomi MiMo Token Plan (China)
- Xiaomi MiMo Token Plan (Amsterdam)
- Xiaomi MiMo Token Plan (Singapore)

Ling-Harness also supports the llama.cpp router server. Configure it with `/login llama.cpp`, manage downloads and loaded models with `/llama`, then select a loaded model with `/model`. See [docs/llama-cpp.md](docs/llama-cpp.md) for setup and usage.

See [docs/providers.md](docs/providers.md) for other provider setup instructions.

**Custom providers & models:** Add providers via `~/.lingcode/agent/models.json` if they speak a supported API (OpenAI, Anthropic, Google). For custom APIs or OAuth, use extensions. See [docs/models.md](docs/models.md) and [docs/custom-provider.md](docs/custom-provider.md).

---

## Interactive Mode

The interface from top to bottom:

- **Startup header** - Shows shortcuts (`/hotkeys` for all), loaded AGENTS.md files, prompt templates, skills, and extensions
- **Messages** - Your messages, assistant responses, tool calls and results, notifications, errors, and extension UI
- **Editor** - Where you type; border color indicates thinking level
- **Footer** - Working directory, session name, total token/cache usage (`↑` input, `↓` output, `R` cache read, `W` cache write, `CH` latest cache hit rate), cost, context usage, current model. Totals include assistant responses, usage reported by tools, and summary generation.

The editor can be temporarily replaced by other UI, like built-in `/settings` or custom UI from extensions (e.g., a Q&A tool that lets the user answer model questions in a structured format). [Extensions](#extensions) can also replace the editor, add widgets above/below it, a status line, custom footer, or overlays.

### Editor

| Feature | How |
|---------|-----|
| File reference | Type `@` to fuzzy-search project files |
| Path completion | Tab to complete paths |
| Multi-line | Shift+Enter (or Ctrl+Enter on Windows Terminal) |
| External editor | Ctrl+G opens `externalEditor`, `$VISUAL`, `$EDITOR`, Notepad on Windows, or `nano` elsewhere |
| Clipboard | Ctrl+V to paste an image or text (Alt+V on Windows), or drag images onto terminal |
| Bash commands | `!command` runs and sends output to LLM, `!!command` runs without sending |

Standard editing keybindings for delete word, undo, etc. See [docs/keybindings.md](docs/keybindings.md).

### Commands

Type `/` in the editor to trigger commands. [Extensions](#extensions) can register custom commands, [skills](#skills) are available as `/skill:name`, and [prompt templates](#prompt-templates) expand via `/templatename`.

| Command | Description |
|---------|-------------|
| `/login`, `/logout` | Manage provider credentials |
| [`/llama`](docs/llama-cpp.md) | Download, load, and unload llama.cpp router models |
| `/model` | Switch models |
| `/scoped-models` | Enable/disable models for Ctrl+P cycling |
| `/settings` | Thinking level, theme, message delivery, transport |
| `/resume` | Pick from previous sessions |
| `/new` | Start a new session |
| `/name <name>` | Set session display name |
| `/session` | Show session info (file, ID, messages, tokens, cost) |
| `/tree` | Jump to any point in the session and continue from there |
| `/trust` | Save project trust decision for future sessions (restart required) |
| `/fork` | Create a new session from a previous user message |
| `/clone` | Duplicate the current active branch into a new session |
| `/compact [prompt]` | Manually compact context, optional custom instructions |
| `/copy` | Copy last assistant message to clipboard |
| `/export [file]` | Export session to HTML or JSONL file |
| `/import <file>` | Import and resume a session from a JSONL file |
| `/share` | Upload as private GitHub gist with shareable HTML link |
| `/reload` | Reload keybindings, extensions, skills, prompts, themes, and context files |
| `/hotkeys` | Show all keyboard shortcuts |
| `/changelog` | Display version history |
| `/quit` | Quit ling-harness |

### Keyboard Shortcuts

See `/hotkeys` for the full list. Customize via `~/.lingcode/agent/keybindings.json`. See [docs/keybindings.md](docs/keybindings.md).

**Commonly used:**

| Key | Action |
|-----|--------|
| Ctrl+C | Clear editor |
| Ctrl+C twice | Quit |
| Escape | Cancel/abort |
| Escape twice | Open `/tree` |
| Ctrl+L | Open model selector |
| Ctrl+P / Shift+Ctrl+P | Cycle scoped models forward/backward |
| Shift+Tab | Cycle thinking level |
| Ctrl+O | Collapse/expand tool output |
| Ctrl+T | Collapse/expand thinking blocks |
| Ctrl+X | Copy the last assistant message |

### Message Queue

Submit messages while the agent is working:

- **Enter** queues a *steering* message, delivered after the current assistant turn finishes executing its tool calls
- **Alt+Enter** queues a *follow-up* message, delivered only after the agent finishes all work
- **Escape** aborts and restores queued messages to editor
- **Alt+Up** retrieves queued messages back to editor

On Windows Terminal, `Alt+Enter` is fullscreen by default. Remap it in [docs/terminal-setup.md](docs/terminal-setup.md) so ling-harness can receive the follow-up shortcut.

Configure delivery in [settings](docs/settings.md): `steeringMode` and `followUpMode` can be `"one-at-a-time"` (default, waits for response) or `"all"` (delivers all queued at once). `transport` selects provider transport preference (`"sse"`, `"websocket"`, or `"auto"`) for providers that support multiple transports.

---

## Sessions

Sessions are stored as JSONL files with a tree structure. Each entry has an `id` and `parentId`, enabling in-place branching without creating new files. See [docs/session-format.md](docs/session-format.md) for file format.

### Management

Sessions auto-save to `~/.lingcode/agent/sessions/` organized by working directory.

```bash
lingcode -c                  # Continue most recent session
lingcode -r                  # Browse and select from past sessions
lingcode --no-session        # Ephemeral mode (don't save)
lingcode --name "my task"    # Set session display name at startup
lingcode --session <path|id> # Use specific session file or ID
lingcode --fork <path|id>    # Fork specific session file or ID into a new session
```

Use `/session` in interactive mode to see the current session ID before reusing it with `--session <id>` or `--fork <id>`.

### Branching

**`/tree`** - Navigate the session tree in-place. Select any previous point, continue from there, and switch between branches. All history preserved in a single file.

- Search by typing, fold/unfold and jump between branches with Ctrl+←/Ctrl+→ or Alt+←/Alt+→, page with ←/→
- Filter modes (Ctrl+O): default → no-tools → user-only → labeled-only → all
- Press Ctrl+X to copy the selected message
- Press Shift+L to label entries as bookmarks and Shift+T to toggle label timestamps

**`/fork`** - Create a new session file from a previous user message on the active branch. Opens a selector, copies the active path up to that point, and places the selected prompt in the editor for modification.

**`/clone`** - Duplicate the current active branch into a new session file at the current position. The new session keeps the full active-path history and opens with an empty editor.

**`--fork <path|id>`** - Fork an existing session file or partial session UUID directly from the CLI. This copies the full source session into a new session file in the current project.

### Compaction

Long sessions can exhaust context windows. Compaction summarizes older messages while keeping recent ones.

**Manual:** `/compact` or `/compact <custom instructions>`

**Automatic:** Enabled by default. Triggers on context overflow (recovers and retries) or when approaching the limit (proactive). Configure via `/settings` or `settings.json`.

Compaction is lossy. The full history remains in the JSONL file; use `/tree` to revisit. Customize compaction behavior via [extensions](#extensions). See [docs/compaction.md](docs/compaction.md) for internals.

---

## Settings

Use `/settings` to modify common options, or edit JSON files directly:

| Location | Scope |
|----------|-------|
| `~/.lingcode/agent/settings.json` | Global (all projects) |
| `.lingcode/settings.json` | Project (overrides global) |

See [docs/settings.md](docs/settings.md) for all options.

### Project Trust

On interactive startup, ling-harness asks before trusting a project folder that contains project-local settings, resources, or project `.agents/skills` and has no saved decision for the folder or a parent folder in `~/.lingcode/agent/trust.json`. Trusting a project allows ling-harness to load `.lingcode/settings.json` and `.lingcode` resources, install missing project packages, and execute project extensions.

Before the trust decision, ling-harness loads only context files, user/global extensions, and CLI `-e` extensions so they can handle the `project_trust` event. Project-local extensions, project package-managed extensions, and project settings are loaded only after the project is trusted. This split also applies when switching to a session from a different cwd whose trust has not been resolved in the current process.

Non-interactive modes (`-p`, `--mode json`, and `--mode rpc`) do not show a trust prompt. Without an applicable saved trust decision, they use `defaultProjectTrust` from global settings: `ask` (default) and `never` ignore those project resources, while `always` trusts them. Pass `--approve`/`-a` or `--no-approve`/`-na` to override project trust for one run.

If no extension or saved decision applies, `defaultProjectTrust` controls the fallback behavior. Set it to `"ask"`, `"always"`, or `"never"` in `~/.lingcode/agent/settings.json`, or change it with `/settings`.

`lingcode config` and package commands use the same project trust flow, except `lingcode update` never prompts. Pass `--approve` to trust project-local settings for one command or `--no-approve` to ignore them.

Use `/trust` in interactive mode to save a project trust decision for future sessions, including trust for the immediate parent folder. It writes `~/.lingcode/agent/trust.json` only; the current session is not reloaded, so restart ling-harness for changes to take effect.

### Network access

Ling-Harness contacts only the model providers you configure. It operates no telemetry,
release, or session-sharing service of its own:

- **Update check:** no release endpoint is configured in this build. Version lookups are
  inert and `lingcode update --self` reports that no update source is available.
- **Provider attribution:** off unless you opt in (`enableInstallTelemetry` in
  `settings.json`, or `PI_TELEMETRY=1`). When enabled, headers identifying `lingcode`
  are attached to OpenRouter, Cloudflare, and direct NVIDIA NIM requests.
- **Session sharing:** `/share` creates a private gist through the GitHub CLI. Session
  content is never uploaded anywhere else.

Use `--offline` or `PI_OFFLINE=1` to disable all startup network operations described here,
including package update checks.

---

## Context Files

Ling-Harness loads `AGENTS.md` (or `CLAUDE.md`) at startup from:
- `~/.lingcode/agent/AGENTS.md` (global)
- Parent directories (walking up from cwd)
- Current directory

If a directory contains `AGENTS.override.md`, Ling-Harness loads it instead of `AGENTS.md` or `CLAUDE.md` from that directory. Context files from other directories are still concatenated.

Use for project instructions (`AGENTS.md`/`CLAUDE.md`), conventions, common commands. All matching files are concatenated.

Disable context file loading with `--no-context-files` (or `-nc`).

### System Prompt

Replace the default system prompt with `.lingcode/SYSTEM.md` (project) or `~/.lingcode/agent/SYSTEM.md` (global). Append without replacing via `APPEND_SYSTEM.md`.

---

## Customization

### Prompt Templates

Reusable prompts as Markdown files. Type `/name` to expand.

```markdown
<!-- ~/.lingcode/agent/prompts/review.md -->
Review this code for bugs, security issues, and performance problems.
Focus on: {{focus}}
```

Place in `~/.lingcode/agent/prompts/`, `.lingcode/prompts/`, or a [ling-harness package](#ling-harness-packages) to share with others. See [docs/prompt-templates.md](docs/prompt-templates.md).

### Skills

On-demand capability packages following the [Agent Skills standard](https://agentskills.io). Invoke via `/skill:name` or let the agent load them automatically.

```markdown
<!-- ~/.lingcode/agent/skills/my-skill/SKILL.md -->
# My Skill
Use this skill when the user asks about X.

## Steps
1. Do this
2. Then that
```

Place in `~/.lingcode/agent/skills/`, `~/.agents/skills/`, `.lingcode/skills/`, or `.agents/skills/` (from `cwd` up through parent directories) or a [ling-harness package](#ling-harness-packages) to share with others. See [docs/skills.md](docs/skills.md).

### Extensions

TypeScript modules that extend ling-harness with custom tools, commands, keyboard shortcuts, event handlers, and UI components.

```typescript
export default function (pi: ExtensionAPI) {
  pi.registerTool({ name: "deploy", ... });
  pi.registerCommand("stats", { ... });
  pi.on("tool_call", async (event, ctx) => { ... });
}
```

The default export can also be `async`. ling-harness waits for async extension factories before startup continues, which is useful for one-time initialization such as fetching remote model lists before calling `pi.registerProvider()`.

**What's possible:**
- Custom tools (or replace built-in tools entirely)
- Sub-agents and plan mode
- Custom compaction and summarization
- Permission gates and path protection
- Custom editors and UI components
- Status lines, headers, footers
- Git checkpointing and auto-commit
- SSH and sandbox execution
- MCP server integration
- Reskin the CLI to look like another agent
- Games while waiting (yes, Doom runs)
- ...anything you can dream up

Place in `~/.lingcode/agent/extensions/`, `.lingcode/extensions/`, or a [ling-harness package](#ling-harness-packages) to share with others. See [docs/extensions.md](docs/extensions.md) and [examples/extensions/](examples/extensions/).

### Themes

Built-in: `dark`, `light`. Themes hot-reload: modify the active theme file and ling-harness immediately applies changes.

Place in `~/.lingcode/agent/themes/`, `.lingcode/themes/`, or a [ling-harness package](#ling-harness-packages) to share with others. See [docs/themes.md](docs/themes.md).

### Ling-Harness Packages

Bundle and share extensions, skills, prompts, and themes via npm or git. Find packages on [npmjs.com](https://www.npmjs.com/search?q=keywords%3Api-package).

> **Security:** Ling-Harness packages run with full system access. Extensions execute arbitrary code, and skills can instruct the model to perform any action including running executables. Review source code before installing third-party packages.

```bash
lingcode install npm:@foo/pi-tools
lingcode install npm:@foo/pi-tools@1.2.3      # pinned version
lingcode install git:github.com/user/repo
lingcode install git:github.com/user/repo@v1  # tag or commit
lingcode install git:git@github.com:user/repo
lingcode install git:git@github.com:user/repo@v1  # tag or commit
lingcode install https://github.com/user/repo
lingcode install https://github.com/user/repo@v1      # tag or commit
lingcode install ssh://git@github.com/user/repo
lingcode install ssh://git@github.com/user/repo@v1    # tag or commit
lingcode remove npm:@foo/pi-tools
lingcode uninstall npm:@foo/pi-tools          # alias for remove
lingcode list
lingcode update --extensions                  # update packages only
lingcode update --models                      # refresh model catalogs only
lingcode update npm:@foo/pi-tools             # update one package
lingcode config                               # enable/disable extensions, skills, prompts, themes
```

`lingcode update` and `lingcode update --self` update ling-harness itself; this build has no update endpoint, so they report that no update source is configured. Install a newer release to upgrade.

Packages install to `~/.lingcode/agent/git/` (git) or `~/.lingcode/agent/npm/` (npm). Use `-l` for project-local installs (`.lingcode/git/`, `.lingcode/npm/`). Git `@ref` values are pinned tags or commits; pinned packages are skipped by `lingcode update --extensions` and `lingcode update --all`, so use `lingcode install git:host/user/repo@new-ref` to move an existing package to a new ref. Git packages install dependencies with `npm install --omit=dev` by default, so runtime deps must be listed under `dependencies`; when `npmCommand` is configured, git packages use plain `install` for compatibility with wrappers. If you use a Node version manager and want package installs to reuse a stable npm context, set `npmCommand` in `settings.json`, for example `["mise", "exec", "node@20", "--", "npm"]`.

Create a package by adding a `pi` key to `package.json`:

```json
{
  "name": "my-pi-package",
  "keywords": ["pi-package"],
  "pi": {
    "extensions": ["./extensions"],
    "skills": ["./skills"],
    "prompts": ["./prompts"],
    "themes": ["./themes"]
  }
}
```

Without a `pi` manifest, ling-harness auto-discovers from conventional directories (`extensions/`, `skills/`, `prompts/`, `themes/`).

See [docs/packages.md](docs/packages.md).

---

## Programmatic Usage

### SDK

```typescript
import { createAgentSession, ModelRuntime, SessionManager } from "@inclusionAI/lingcode";

const modelRuntime = await ModelRuntime.create();
const { session } = await createAgentSession({
  sessionManager: SessionManager.inMemory(),
  modelRuntime,
});

await session.prompt("What files are in the current directory?");
```

For advanced multi-session runtime replacement, use `createAgentSessionRuntime()` and `AgentSessionRuntime`.

See [docs/sdk.md](docs/sdk.md) and [examples/sdk/](examples/sdk/).

### RPC Mode

For non-Node.js integrations, use RPC mode over stdin/stdout:

```bash
lingcode --mode rpc
```

RPC mode uses strict LF-delimited JSONL framing. Clients must split records on `\n` only. Do not use generic line readers like Node `readline`, which also split on Unicode separators inside JSON payloads.

See [docs/rpc.md](docs/rpc.md) for the protocol.

---

## Philosophy

Ling-Harness is aggressively extensible so it doesn't have to dictate your workflow. Features that other tools bake in can be built with [extensions](#extensions), [skills](#skills), or installed from third-party [ling-harness packages](#ling-harness-packages). This keeps the core minimal while letting you shape ling-harness to fit how you work.

**No MCP.** Build CLI tools with READMEs (see [Skills](#skills)), or build an extension that adds MCP support. [Why?](https://mariozechner.at/posts/2025-11-02-what-if-you-dont-need-mcp/)

**No sub-agents, to-dos or background bash in the core.** ling-harness ships them as bundled extensions rather than hard-coding them: `subagent` for delegation, `task` for a task list, `bg-shell` for backgrounded shell commands with completion notifications. They are on by default. Turn one off with `--disable-extensions <name>`, or all of them off with `--no-lingcode-extensions` to get the bare harness. Replace them with your own via [extensions](#extensions) or a third-party [ling-harness package](#ling-harness-packages).

**No permission popups.** Run in a container, or build your own confirmation flow with [extensions](#extensions) inline with your environment and security requirements.

**No plan mode.** Write plans to files, or build it with [extensions](#extensions), or install a package.

Read the [blog post](https://mariozechner.at/posts/2025-11-30-pi-coding-agent/) for why the core stays minimal: ling-harness keeps that property and delivers the opinionated behavior as extensions, so you can always turn it off.

---

## CLI Reference

```bash
lingcode [options] [@files...] [messages...]
```

### Package Commands

```bash
lingcode install <source> [-l]     # Install package, -l for project-local
lingcode remove <source> [-l]      # Remove package
lingcode uninstall <source> [-l]   # Alias for remove
lingcode update [source|self|pi]   # Update lingcode only, or one package source
lingcode update --all              # Update lingcode and packages
lingcode update --extensions       # Update packages only
lingcode update --models           # Refresh model catalogs only
lingcode update --self             # Update lingcode only
lingcode update --self --force     # Reinstall lingcode even if current
lingcode update --extension <src>  # Update one package
lingcode list                      # List installed packages
lingcode config                    # Enable/disable package resources
```

`lingcode config` and project package commands accept `--approve`/`--no-approve` to trust or ignore project-local settings for one command. `lingcode update` never prompts for project trust.

### Modes

| Flag | Description |
|------|-------------|
| (default) | Interactive mode |
| `-p`, `--print` | Print response and exit |
| `--mode json` | Output all events as JSON lines (see [docs/json.md](docs/json.md)) |
| `--mode rpc` | RPC mode for process integration (see [docs/rpc.md](docs/rpc.md)) |
| `--export <in> [out]` | Export session to HTML |

In print mode, ling-harness also reads piped stdin and merges it into the initial prompt:

```bash
cat README.md | lingcode -p "Summarize this text"
```

### Model Options

| Option | Description |
|--------|-------------|
| `--provider <name>` | Provider (anthropic, openai, google, etc.) |
| `--model <pattern>` | Model pattern or ID (supports `provider/id` and optional `:<thinking>`) |
| `--api-key <key>` | API key (overrides env vars) |
| `--thinking <level>` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| `--models <patterns>` | Comma-separated patterns for Ctrl+P cycling |
| `--list-models [search]` | List available models |

### Session Options

| Option | Description |
|--------|-------------|
| `-c`, `--continue` | Continue most recent session |
| `-r`, `--resume` | Browse and select session |
| `--session <path\|id>` | Use specific session file or partial UUID |
| `--fork <path\|id>` | Fork specific session file or partial UUID into a new session |
| `--session-dir <dir>` | Custom session storage directory |
| `--no-session` | Ephemeral mode (don't save) |
| `--name <name>`, `-n <name>` | Set session display name at startup |

### Tool Options

| Option | Description |
|--------|-------------|
| `--tools <list>`, `-t <list>` | Allowlist specific tool names across built-in, extension, and custom tools. Accepts `*` patterns; a list of only `+name`/`-name` entries changes the default selection instead of replacing it |
| `--exclude-tools <list>`, `-xt <list>` | Disable specific tool names across built-in, extension, and custom tools |
| `--no-builtin-tools`, `-nbt` | Disable built-in tools by default but keep extension/custom tools enabled |
| `--no-tools`, `-nt` | Disable all tools by default |

Available built-in tools: `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`

### Resource Options

| Option | Description |
|--------|-------------|
| `-e`, `--extension <source>` | Load extension from path, npm, or git (repeatable) |
| `--no-extensions` | Disable extension discovery |
| `--skill <path>` | Load skill (repeatable) |
| `--no-skills` | Disable skill discovery |
| `--prompt-template <path>` | Load prompt template (repeatable) |
| `--no-prompt-templates` | Disable prompt template discovery |
| `--theme <path>` | Load theme (repeatable) |
| `--no-themes` | Disable theme discovery |
| `--no-context-files`, `-nc` | Disable AGENTS.md and CLAUDE.md context file discovery |

Combine `--no-*` with explicit flags to load exactly what you need, ignoring settings.json (e.g., `--no-extensions -e ./my-ext.ts`).

### Other Options

| Option | Description |
|--------|-------------|
| `--system-prompt <text>` | Replace default prompt (context files and skills still appended) |
| `--append-system-prompt <text>` | Append to system prompt |
| `--tui-mode <mode>` | TUI mode: `regular` (default) or experimental `fullscreen` |
| `--use-theme <name[/name]>` | Set the initial interactive theme for this run without changing settings |
| `--verbose` | Force verbose startup |
| `-a`, `--approve` | Trust project-local files for this run |
| `-na`, `--no-approve` | Ignore project-local files for this run |
| `-h`, `--help` | Show help |
| `-v`, `--version` | Show version |

### File Arguments

Prefix files with `@` to include in the message:

```bash
lingcode @prompt.md "Answer this"
lingcode -p @screenshot.png "What's in this image?"
lingcode @code.ts @test.ts "Review these files"
```

### Examples

```bash
# Interactive with initial prompt
lingcode "List all .ts files in src/"

# Non-interactive
lingcode -p "Summarize this codebase"

# Non-interactive with piped stdin
cat README.md | lingcode -p "Summarize this text"

# Named one-shot session
lingcode --name "release audit" -p "Audit this repository"

# Different model
lingcode --provider openai --model gpt-4o "Help me refactor"

# Model with provider prefix (no --provider needed)
lingcode --model openai/gpt-4o "Help me refactor"

# Model with thinking level shorthand
lingcode --model sonnet:high "Solve this complex problem"

# Limit model cycling
lingcode --models "claude-*,gpt-4o"

# Read-only mode
lingcode --tools read,grep,find,ls -p "Review the code"
lingcode --tools +grep,+find,-Write                # default tools, plus grep/find, without Write

# Disable one extension or built-in tool while keeping the rest available
lingcode --exclude-tools ask_question

# High thinking level
lingcode --thinking high "Solve this complex problem"
```

### Environment Variables

| Variable | Description |
|----------|-------------|
| `AI_AGENT` | Set to `pi` by the CLI and RPC entry points so generic tooling can attribute child processes to the launching agent |
| `PI_CODING_AGENT` | Set to `true` by the CLI and RPC entry points so child processes can detect that they run inside Ling-Harness |
| `PI_CODING_AGENT_DIR` | Override config directory (default: `~/.lingcode/agent`) |
| `PI_CODING_AGENT_SESSION_DIR` | Override session storage directory (overridden by `--session-dir`) |
| `PI_PACKAGE_DIR` | Override package directory (useful for Nix/Guix where store paths tokenize poorly) |
| `PI_OFFLINE` | Disable startup network operations, including update checks, package update checks, model catalog refresh, and tool downloads |
| `PI_SKIP_VERSION_CHECK` | Skip the version update check at startup |
| `PI_TELEMETRY` | Override the provider attribution headers (`enableInstallTelemetry`, off by default). Use `1`/`true`/`yes` to enable or `0`/`false`/`no` to disable. This does not disable update checks |
| `PI_CACHE_RETENTION` | Set to `long` for extended prompt cache (Anthropic: 1h, OpenAI: 24h) |
| `VISUAL`, `EDITOR` | Fallback external editor for Ctrl+G when `externalEditor` is unset; defaults to Notepad on Windows and `nano` elsewhere |

Commands run by the LLM-callable bash tool also receive current session metadata:

| Variable | Description |
|----------|-------------|
| `PI_SESSION_ID` | Current session ID |
| `PI_SESSION_FILE` | Absolute session JSONL path; unset for ephemeral sessions |
| `PI_PROVIDER` | Currently selected model provider |
| `PI_MODEL` | Currently selected model ID |
| `PI_REASONING_LEVEL` | Current effective reasoning level |

These values are resolved when each command starts. See [Environment Variables](docs/environment-variables.md#bash-tool-session-environment) for semantics, examples, and custom-tool opt-out.

---

## Contributing & Development

See [CONTRIBUTING.md](../../CONTRIBUTING.md) for guidelines and [docs/development.md](docs/development.md) for setup, forking, and debugging.

## License

MIT

## See Also

- [@earendil-works/pi-ai](https://www.npmjs.com/package/@earendil-works/pi-ai): Core LLM toolkit
- [@earendil-works/pi-agent-core](https://www.npmjs.com/package/@earendil-works/pi-agent-core): Agent framework
- [@earendil-works/pi-tui](https://www.npmjs.com/package/@earendil-works/pi-tui): Terminal UI components

---

Ling-Harness is a derivative work of [pi](https://github.com/earendil-works/pi) by Mario Zechner,
used under the MIT License. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
