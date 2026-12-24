# Changelog

> Ling-Harness keeps its own changelog from the fork point onward. Release history
> before that belongs to the upstream project this is derived from and is not
> published with this repository or package.


## [Unreleased]

### Added

- Added `isError` and `structuredContent` to `AgentToolResult`, and `outputSchema` to `AgentTool` and `AgentToolResult`: a tool may report a failure without throwing (`isError: true` keeps `details`/`structuredContent` for programmatic callers while the model sees `content` as an error result), and `structuredContent` carries the machine-readable result matching `outputSchema` (replacing `content`; `afterToolCall` may replace it, and replacing `content` without it drops it).
- Added `durationMs` to tool result messages and `tool_execution_end` events: how long `execute()` took, measured with a monotonic clock and excluding hooks. Calls that did not run have none ([#10549](https://github.com/earendil-works/pi/issues/10549)).

### Changed

- `mergeAfterToolCallResult()` is now exported and is the single definition of the `afterToolCall` merge (provided fields replace, omitted fields keep, replacing `content` without `structuredContent` drops it). The agent loop and the coding-agent session's nested `ctx.executeTool()` path both apply it, so the two call paths cannot disagree when a result field is added.
- The length-resume input guard and the harness compaction estimator now use pi-ai's characters-per-token ratio instead of a local `chars / 4`, so their estimate matches the one the request clamp uses (the local one underestimated by ~14% after the input estimate changed to 3.5, beyond what the fixed resume headroom absorbed on long sessions).

### Fixed

- Fixed `streamProxy()` returning a stream type that no longer fits the documented `streamFn` slot after assistant responses became nominally typed: it now returns the real `AssistantMessageEventStream`, so the README example type-checks and proxied responses carry `durationMs` like direct ones ([#10549](https://github.com/earendil-works/pi/issues/10549)).
