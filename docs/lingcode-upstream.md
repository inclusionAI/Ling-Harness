# Upstream baseline

Ling-Harness is a fork of [pi](https://github.com/earendil-works/pi) (MIT, by Mario Zechner). This file records which upstream points the tree came from, so any line can be classified as upstream's or ours without git archaeology. For how that classification is applied, see [AGENTS.md](../AGENTS.md) → *Naming boundary*.

## How ling-harness tracks upstream

Ling-Harness **keeps merging upstream**. It does not freeze a vendored copy under `third_party/`, and it does not sever the upstream history — the tree is periodically re-imported from a pi release.

That choice is what makes the naming rule load-bearing. Every upstream line we rewrite comes back as a merge conflict, and every re-import has to re-apply the fork's in-place edits. Keeping upstream text upstream — and marking our own additions — is what keeps sync cheap.

## Baseline points

| Upstream point | Taken | Notes |
|---|---|---|
| `earendil-works/pi` main | 2026-07-27 | Repository initialized from pi main. Single squashed commit; the tree carries no upstream history. |
| `earendil-works/pi` v0.84.2 (`086c32e74`) | 2026-08-15 | Re-import of a pi release, keeping the ling-harness guards below. |

## Guards kept across a re-import

A re-import overwrites upstream-tracked files, so the fork's in-place edits have to survive it. At the v0.84.2 re-import, measured as the file-level diff against upstream `v0.84.2`:

| Package | Files |
|---|---:|
| `packages/coding-agent` | 44 |
| `packages/ai` | 8 |
| `packages/agent` | 5 |
| `packages/tui` | 1 |
| `packages/telemetry` | 1 |
| `packages/evals` | 0 |

The identity subset of these edits is asserted by `scripts/check-lingcode-identity.mjs`. Run it after every merge:

```bash
npm run check:lingcode-identity
```

## Not from this baseline

- **`packages/codemode`** — ported in on 2026-10-15 from upstream pi starting at `8562bcf66`, keeping only the Node/Bun sandbox (the Cloudflare Worker / Durable Object sandboxes are not ported). Upstream-derived, but it entered after the `v0.84.2` import, so it has no entry in the table above.
- **Removed upstream packages** — `packages/{server,client,protocol}`, upstream's experimental server/client/plugin stack, were dropped. `packages/storage` disappeared upstream before `v0.84.2` and is gone here too.
- **Renamed identity carriers** — upstream's `.pi/` directory and `pi-test.{sh,bat,ps1}` scripts ship here as `.lingcode/` and `lingcode-test.*`.

## Where the divergence is recorded

[docs/lingcode-divergence.md](lingcode-divergence.md) lists what each package changes relative to these baselines, and why.