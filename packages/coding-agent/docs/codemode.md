# Codemode

`codemode` is an opt-in tool where the model writes JavaScript that calls other tools. The script
runs in a QuickJS (WASM) sandbox in a worker thread; it has no file system, network, process, or
timer access. Everything it can do is calling the tools the session allows it to call (see
[Allowed tools](#callable-tools)).

Only the script's output reaches the conversation. Nested tool calls and their results do not, so a
script that reads twenty files and prints one summary adds one tool result, not twenty.

Activate it with `--tools +codemode`, or add `codemode` to the `defaultTools` setting.

To force a mode regardless of the tool selection, set `LINGCODE_CODEMODE` to `off`, `on`, or
`only`: `off` forces the tool off, `on` forces it on with the default presentation, and `only`
forces it on and hides the direct tool declarations, regardless of `--tools`, `--exclude-tools`,
`--no-tools`, and `defaultTools`. `on` and `only` also override the `codemode.mode` setting.
Unset (the default) keeps the normal selection, which is off unless `defaultTools` or `--tools`
activates the tool. The switch is read when a session is created (not on reload), so changing it
requires a new process; it only takes effect where the `codemode` extension is loaded, which the
CLI always does.

An unrecognized value fails session creation instead of silently running a different mode, as does an
exclude pattern such as `code*` that matches `codemode` while the switch forces it on (dropping it
would re-enable the other tools it covers). With the switch off, `codemode.mode: "only"` has no
effect because the tool is not active.

## Script API

The input is raw JavaScript (not JSON, no code fence), run as an async function body: top-level
`await` and `return` work.

```js
const files = ["README.md", "AGENTS.md"];
const sources = await Promise.all(files.map((path) => tools.Read({ file_path: path })));
for (let i = 0; i < files.length; i++) text(`${files[i]}:\n${sources[i].slice(0, 200)}`);
return files.length;
```

- `await tools.<name>({ ...args })` calls a tool. It resolves to the tool's text output and rejects
  with an `Error` carrying the tool's error text when the call fails or is blocked.
- `text(value)` appends output text (non-strings are JSON-stringified). `console.log/info/warn/error`
  work too and are grouped into one console block in the result.
- `image(dataUrlOrImageBlock)` appends an image to the result.
- `exit()` ends the script successfully; otherwise the script ends when it returns or throws.
- `store(key, value)` and `load(key)` keep JSON values across codemode calls in a session (stored as
  custom session entries, so each branch sees its own writes).
- `settled([tools.A(...), tools.B(...)])` waits for every call and resolves to one
  `{ ok: true, value }` or `{ ok: false, error }` entry per call, in order; it never rejects, so a
  call that is expected to fail (a test command, a `grep` with no match) does not end the script. A
  call made without it rejects and ends the script unless the script catches it.
- `ALL_TOOLS` lists the callable tools.

The first line may set limits:

```js
// @options: {"max_output_tokens": 10000, "timeout_ms": 60000}
```

`max_output_tokens` caps the output size (default 10000); a truncated result keeps the start and
end and writes the full text to a temp file the result names. `timeout_ms` sets the script's own
deadline, including the time its nested calls take; it defaults to 10 minutes, the same deadline
the `Bash` tool allows one command, so a long command is not cancelled by the script that wrapped
it. A nested call that needs longer than that needs both a larger `timeout_ms` here and its own
`timeout` at or below it. Output is also hard-capped by the sandbox at 16 Mi characters and
100000 items.

## Callable tools

A script can call the session's **callable** tools: the active `direct` tools (so `Read`, `Bash`,
`Edit`, `Write`, and any active `grep`/`find`/`ls`), plus every registered tool with `codemode` or
`deferred` exposure, whether it is active or not. `model-only` and `hidden` tools are never
callable. The codemode tool itself is never callable from a script.

Long-running tools are `model-only` for that reason: `AuditSpec` (a review session) and `Agent` (a
subagent) run for minutes, and a script's deadline would kill them mid-run and lose the work. Call
them directly instead.

The description the model sees always matches that set: in the default `codemode.mode` of `on`,
each active direct tool's own description gains a line saying how scripts call it
(`Codemode: tools.Bash(args) resolves to a string.`), and the codemode description adds a section
only for callable tools without direct exposure (for example MCP tools). In `mode: "only"`, the
direct tools' declarations are left out and the codemode description lists every non-deferred
callable tool.

Listing every tool is the default because it is close to free: in `mode: "only"` the listed
section replaces the tool's own declaration, so the listing costs roughly the same tokens as the
declarations it replaces. `codemode.inlineBudget` is the opt-out: a cap trades
visibility for context, and a direct tool the cap leaves out is neither declared nor listed. Either
way a tool the description does not list (a `deferred` tool, or one a cap left out) stays callable:
find it with `ALL_TOOLS`, `await searchTools("query")`, or `await describeTool("name")`.

The set is snapshotted when the script starts: a tool registered or activated while the script runs
(there is no tool that does so today) joins `ALL_TOOLS` on the next codemode call.

Nested calls go through the same tool pipeline as direct calls, so argument validation and
`tool_call` / `tool_result` hooks apply, and several scripts can run in one turn without racing each
other (the tool is sequential).

## Result

The tool result starts with `Script completed` or `Script failed`, the wall time, and the script's
output; a failure also keeps the output produced before the error and lists the nested calls made
up to that point. The result details carry one record per nested call (name, status, duration,
truncated arguments/error), capped at 256 calls (`callsTruncated` marks a longer run).

## TUI display

The row shows the script (syntax-highlighted, collapsed to the first lines) while it runs, with an
`Elapsed` timer; the result replaces it with the nested tool calls and their status (the last 8
when collapsed), the script output without the `Script ...` header, and `Took` (the recorded
duration once final). Collapsed previews limit **wrapped** lines, so a single long JSON line
cannot fill the screen; expand (`app.tools.expand`) shows everything. When the output was
truncated, the full text's temp-file path is named under the preview.

## Limits and safety

- A fresh QuickJS VM per call, in its own worker thread; the host kills the worker on timeout,
  abort, or when the script finishes. The VM heap is capped at 256 MiB, and at most two scripts run
  process-wide at once (further calls fail until a worker exits).
- Built-ins are frozen before the script runs, so `Array.prototype.toJSON = ...` cannot corrupt the
  host bridge.
- Nested calls emit no `tool_execution_*` events and are not persisted individually; the session
  sees one `codemode` tool call. `ctx.executeTool()` only reaches callable tools (see above).
- A failed script is an error tool result (`isError`), so the model sees a normal failed call while
  the output produced before the failure stays in the result.

## Settings

| Setting | Type | Default | Description |
|:--|:--|:--|:--|
| `codemode.mode` | `"on"` \| `"only"` | `"on"` | How callable tools are presented; see [Callable tools](#callable-tools). Overridden by `LINGCODE_CODEMODE=on`/`only` |
| `codemode.inlineBudget` | number | unset (no cap) | Optional cap in estimated tokens for the tool sections in the codemode description; the core built-ins are listed either way |
