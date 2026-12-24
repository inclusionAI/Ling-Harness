# Changelog

> Ling-Harness keeps its own changelog from the fork point onward. Release history
> before that belongs to the upstream project this is derived from and is not
> published with this repository or package.


## [Unreleased]

### Added

- Added `AssistantMessage.durationMs`, set by `AssistantMessageEventStream` on the final message of a response it saw start (monotonic clock, absent for legacy messages and fetched deferred results), and `ToolResultMessage.durationMs` ([#10549](https://github.com/earendil-works/pi/issues/10549)).
- Added the exported `estimateCharsTokens(chars)`, the characters-to-tokens conversion this module's estimates use, so callers that count characters of message shapes the estimator cannot see (Ling-Harness's `custom` / `bashExecution` / `branchSummary` / `compactionSummary`) reach the same number instead of mirroring the ratio.

### Changed

- Changed the input token estimate to 3.5 characters per token (was 4), so a request is reserved slightly more room and no longer overflows the context window on large text inputs ([#10497](https://github.com/earendil-works/pi/issues/10497)).

### Fixed

- Fixed the `cloudflare-ai-gateway` provider's `openai-completions` (/compat) stream registration having been pruned to match a models.dev snapshot with no `workers-ai/*` entries: the api map is now pinned to all three APIs (upstream shape), so a catalog regain cannot land on a dead dispatch path that would throw "no API implementation" for compat models.
- Fixed tool-call argument parsing dropping fields when a string contains an invalid `\u` escape such as `\usepackage`: the escape is now kept as literal text like other invalid escapes ([#10868](https://github.com/earendil-works/pi/issues/10868)).
- Fixed Anthropic requests failing with a 400 when an error tool result contains images; the images are now replaced with a text note ([#10794](https://github.com/earendil-works/pi/issues/10794)).
- Fixed transient provider errors ending the turn instead of being retried: `server_busy` / `servers are currently busy` ([#10543](https://github.com/earendil-works/pi/issues/10543)), `The upstream provider returned an error` ([#10842](https://github.com/earendil-works/pi/issues/10842)), `model is at capacity` / `currently experiencing high demand`, HTTP 520, and `The pending stream has been canceled` ([#10379](https://github.com/earendil-works/pi/issues/10379)).
- Fixed an unparseable `Retry-After` date retrying immediately with a zero delay; it now falls back to the exponential backoff.
- Fixed negative placeholder prices (OpenRouter router models such as `openrouter/auto` report -1,000,000 per 1M tokens) turning a session's cost negative: `calculateCost()` treats a negative rate as 0, and the OpenRouter catalog generator no longer stores negative prices ([#10672](https://github.com/earendil-works/pi/pull/10672)).
- Fixed 1-hour cache writes being priced at the 5-minute rate when the TTL breakdown arrives in a streaming delta (Vercel AI Gateway) or through Bedrock's per-write `cacheDetails`; the 1h portion is billed at 2x base input ([#9210](https://github.com/earendil-works/pi/issues/9210)).
