# Quickstart

This page gets you from install to a useful first ling-harness session.

## Install

ling-harness ships as prebuilt archives attached to [GitHub releases](https://github.com/inclusionAI/ling-harness/releases). There is no npm package and no installer script.

Download the archive for your platform from the [latest release](https://github.com/inclusionAI/ling-harness/releases/latest):

| Platform | Archive |
|---|---|
| macOS, Apple silicon | `lingcode-darwin-arm64.tar.gz` |
| macOS, Intel | `lingcode-darwin-x64.tar.gz` |
| Linux, x64 | `lingcode-linux-x64.tar.gz` |
| Linux, arm64 | `lingcode-linux-arm64.tar.gz` |
| Windows, x64 | `lingcode-windows-x64.zip` |
| Windows, arm64 | `lingcode-windows-arm64.zip` |

**macOS and Linux.** The archive unpacks into a `lingcode/` directory holding the binary and its runtime assets.

```bash
mkdir -p ~/apps
tar -xzf lingcode-<platform>.tar.gz -C ~/apps
export PATH="$HOME/apps/lingcode:$PATH"   # add this line to your shell profile
```

**Windows.** The zip unpacks its contents directly, so extract it anywhere and run `lingcode.exe` from that directory.

The binary bundles its runtime, so **Node.js is not required**. Optionally verify the download against the release's `SHA256SUMS`:

```bash
shasum -a 256 -c SHA256SUMS --ignore-missing
```

The macOS binaries carry an ad-hoc signature rather than a notarized one. If Gatekeeper refuses the first run, clear the download quarantine with `xattr -d com.apple.quarantine ~/apps/lingcode/lingcode`, or allow it under System Settings → Privacy & Security.

Upgrading means downloading a newer release: this build has no self-update, and there is no `lingcode update` command to run.

Then start ling-harness in the project directory you want it to work on:

```bash
cd /path/to/project
lingcode
```

### Uninstall

```bash
rm -rf ~/apps/lingcode
```

Your settings, credentials, sessions, and installed ling-harness packages stay in `~/.lingcode/agent/`. Delete `~/.lingcode/` as well if you want those gone too.

## Authenticate

Start ling-harness and run:

```text
/login
```

Then select a provider. Built-in subscription logins include ChatGPT Plus/Pro (Codex), GitHub Copilot, and xAI; API-key providers store their key in `~/.lingcode/agent/auth.json`.

Built-in providers also pick up their standard environment variables (for example `ANTHROPIC_API_KEY`) without any config, so exporting one is enough to start without `/login`.

To use a provider that is not built in, give it a name plus `baseUrl`, `api`, and `models` in `~/.lingcode/agent/models.json`, and point `defaultProvider` / `defaultModel` in `settings.json` at it. The two files must agree: if `settings.json` names a provider or model id that `models.json` does not define, ling-harness falls back to the first provider that has a key, which may be an unrelated service. `/model` switches at runtime and does not need an edit.

See [Providers](providers.md) for all supported providers, environment variables, and cloud-provider setup.

## First session

Once ling-harness starts, type a request and press Enter:

```text
Summarize this repository and tell me how to run its checks.
```

By default, ling-harness gives the model four tools:

- `read` - read files
- `write` - create or overwrite files
- `edit` - patch files
- `bash` - run shell commands

Additional built-in read-only tools (`grep`, `find`, `ls`) are available through tool options. Ling-Harness runs in your current working directory and can modify files there. Use git or another checkpointing workflow if you want easy rollback.

## Give ling-harness project instructions

Ling-Harness loads context files at startup. Add an `AGENTS.md` file to tell it how to work in a project:

```markdown
# Project Instructions

- Run `npm run check` after code changes.
- Do not run production migrations locally.
- Keep responses concise.
```

Ling-Harness loads:

- `~/.lingcode/agent/AGENTS.md` for global instructions
- `AGENTS.md` or `CLAUDE.md` from parent directories and the current directory

If a directory contains `AGENTS.override.md`, Ling-Harness loads it instead of `AGENTS.md` or `CLAUDE.md` from that directory.

Restart ling-harness, or run `/reload`, after changing context files.

## Common things to try

### Reference files

Type `@` in the editor to fuzzy-search files, or pass files on the command line:

```bash
lingcode @README.md "Summarize this"
lingcode @src/app.ts @src/app.test.ts "Review these together"
```

Images or text can be pasted with Ctrl+V (Alt+V on Windows); images can also be dragged into supported terminals.

### Run shell commands

In interactive mode:

```text
!npm run lint
```

The command output is sent to the model. Use `!!command` to run a command without adding its output to the model context.

### Switch models

Use `/model` or Ctrl+L to choose a model. Use Shift+Tab to cycle thinking level. Use Ctrl+P / Shift+Ctrl+P to cycle through scoped models.

### Continue later

Sessions are saved automatically:

```bash
lingcode -c                  # Continue most recent session
lingcode -r                  # Browse previous sessions
lingcode --name "my task"    # Set session display name at startup
lingcode --session <path|id> # Open a specific session
```

Inside ling-harness, use `/resume`, `/new`, `/tree`, `/fork`, and `/clone` to manage sessions.

### Non-interactive mode

For one-shot prompts:

```bash
lingcode -p "Summarize this codebase"
cat README.md | lingcode -p "Summarize this text"
lingcode -p @screenshot.png "What's in this image?"
```

Use `--mode json` for JSON event output or `--mode rpc` for process integration.

## Next steps

- [Using Ling-Harness](usage.md) - interactive mode, slash commands, sessions, context files, and CLI reference.
- [Providers](providers.md) - authentication and model setup.
- [Settings](settings.md) - global and project configuration.
- [Keybindings](keybindings.md) - shortcuts and customization.
- [Ling-Harness Packages](packages.md) - install shared extensions, skills, prompts, and themes.

Platform notes: [Windows](windows.md), [tmux](tmux.md), [Terminal setup](terminal-setup.md), [Shell aliases](shell-aliases.md).
