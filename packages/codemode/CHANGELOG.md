# Changelog

## [Unreleased]

### Added

- Ported from pi (`8562bcf66` and follow-up fixes, upstream `@earendil-works/pi-codemode` 1.2.0): `CodemodeSandbox` runs model-written JavaScript in a QuickJS (WASI) VM in a worker thread, where the only capability is calling injected tools. Includes the prelude API (`tools`, `ALL_TOOLS`, `text`, `image`, `exit`, `store`/`load`, `console.*`), output quotas (16 Mi characters / 100000 items), frozen built-ins, `// @options:` parsing, the interrupt budget for in-thread VMs, declaration rendering, and worker admission/lifetime hooks.
- `InlineCodemodeSandbox` runs the VM on the calling thread for runtimes without worker threads.
- Added `settled([...])` to the script prelude: it waits for every call and resolves to one `{ ok, value }` or `{ ok, error }` entry per call instead of rejecting on the first failure, so a script that runs a command expected to fail (a test command, a `grep` with no match) continues. A single call is accepted and still yields the array form, and it is `Promise.allSettled` underneath, so a thenable whose `then` throws is reported as a rejected entry; each element is assimilated behind its own try/catch, so a throwing `constructor` getter on an element cannot reject the aggregate either. Formatting the reason cannot throw either (a hostile `name`/`message`/`stack` getter reports a placeholder), because a throw there would leave the promise pending and the script waiting until its deadline. `settled` is reserved like the other prelude globals, so a declared global may not shadow it.

### Changed

- The `codemode` tool now passes the script deadline instead of taking the sandbox default: it uses `Bash`'s own default command deadline (10 minutes) so a 300 s script no longer kills the long command it wrapped and loses its output. `CodemodeSandbox`'s library default stays 300000 ms — a caller that knows its tool table passes the deadline that table needs. A nested call that needs longer than the script's budget needs both a larger `// @options: {"timeout_ms": ...}` and its own `timeout` at or below it.

### Fixed

- A script may declare its own `tools` or `console` binding again: the script wrapper takes no parameters, so `const tools = ...` no longer fails with `SyntaxError: invalid redefinition of parameter name`. Both names come from the globals the prelude defines, so the parameters were redundant. Reported line numbers still match the script as written.

### Removed

- Fork-specific: the Cloudflare Worker / Durable Object sandboxes (`RemoteCodemodeSandbox`, `CodemodeSandboxDurableObject`, the `portable` and `cloudflare` entries) are not ported.
