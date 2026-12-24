# Changelog

> Ling-Harness keeps its own changelog from the fork point onward. Release history
> before that belongs to the upstream project this is derived from and is not
> published with this repository or package.


## [Unreleased]

### Fixed

- Fixed memory retained per rendered message: `Markdown`, `Text`, and `Box` now flatten their cached lines, so a line built by concatenation is no longer kept as a tree of its parts (measured 4.2x less retained heap for cached lines in the benchmark test). This matters for long transcripts, where every rendered message holds its lines until it is invalidated.
