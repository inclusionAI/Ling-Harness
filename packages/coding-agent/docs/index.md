# Ling-Harness Documentation

Ling-Harness is a minimal terminal coding harness. It is designed to stay small at the core while being extended through TypeScript extensions, skills, prompt templates, themes, and ling-harness packages.

## Quick start

Download the archive for your platform from the [latest release](https://github.com/inclusionAI/ling-harness/releases/latest), unpack it, and put the binary on your `PATH`:

```bash
mkdir -p ~/apps
tar -xzf lingcode-<platform>.tar.gz -C ~/apps
export PATH="$HOME/apps/lingcode:$PATH"   # add this line to your shell profile
```

The `tar.gz` archives unpack into a `lingcode/` directory; the Windows `.zip` archives hold their
contents at the top level, so unzip one into its own folder before adding it to `PATH`.

Archives cover **macOS arm64/x64**, **Linux x64/arm64**, and **Windows x64/arm64**. Each bundles its runtime, so Node.js is not required. There is no npm package and no installer script; this build has no self-update, so upgrading means downloading a newer release.

To uninstall:

```bash
rm -rf ~/apps/lingcode
```

Your settings, credentials, sessions, and installed ling-harness packages stay in `~/.lingcode/agent/`.

Then run it in a project directory:

```bash
lingcode
```

To use a model, run `/login` (subscriptions such as ChatGPT Plus/Pro, GitHub Copilot, xAI, or OpenRouter, or an API-key provider), or add it to `~/.lingcode/agent/models.json` and set the matching `defaultModel` in `settings.json`. Built-in providers also read their standard environment variables such as `ANTHROPIC_API_KEY`.

For the full first-run flow, see [Quickstart](quickstart.md).

## Start here

- [Quickstart](quickstart.md) - install, authenticate, and run a first session.
- [Using Ling-Harness](usage.md) - interactive mode, slash commands, context files, and CLI reference.
- [Providers](providers.md) - subscription and API-key setup for built-in providers.
- [llama.cpp](llama-cpp.md) - run a local router and manage models with `/llama`.
- [Security](security.md) - project trust, sandbox boundaries, and vulnerability reporting.
- [Settings](settings.md) - global and project settings.
- [Keybindings](keybindings.md) - default shortcuts and custom keybindings.
- [Sessions](sessions.md) - session management, branching, and tree navigation.
- [Compaction](compaction.md) - context compaction and branch summarization.

## Customization

- [Extensions](extensions.md) - TypeScript modules for tools, commands, events, and custom UI.
- [Skills](skills.md) - Agent Skills for reusable on-demand capabilities.
- [Prompt templates](prompt-templates.md) - reusable prompts that expand from slash commands.
- [Themes](themes.md) - built-in and custom terminal themes.
- [Ling-Harness packages](packages.md) - bundle and share extensions, skills, prompts, and themes.
- [Custom models](models.md) - add model entries for supported provider APIs.
- [Custom providers](custom-provider.md) - implement custom APIs and OAuth flows.

## Programmatic usage

- [SDK](sdk.md) - embed ling-harness in Node.js applications.
- [RPC mode](rpc.md) - integrate over stdin/stdout JSONL.
- [JSON event stream mode](json.md) - print mode with structured events.
- [TUI components](tui.md) - build custom terminal UI for extensions.

## Reference

- [Environment variables](environment-variables.md) - Ling-Harness process configuration and session metadata available to bash tools.
- [Session format](session-format.md) - JSONL session file format, entry types, and SessionManager API.

## Platform setup

- [Windows](windows.md)
- [tmux](tmux.md)
- [Terminal setup](terminal-setup.md)
- [Shell aliases](shell-aliases.md)

## Development

- [Development](development.md) - local setup, project structure, and debugging.
