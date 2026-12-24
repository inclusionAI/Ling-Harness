# vendor — third-party browser bundles for repo scripts

**This directory contains third-party code. Do not edit these files.**

They exist because the HTML reports our scripts generate are single self-contained files:
`scripts/tool-stats.ts` reads the bundle here and inlines it into the page, so the report works
offline with no CDN request and no bundler step. Nothing in this repository loads these from a
network URL, and no package depends on them.

Same rationale and the same layout as `packages/coding-agent/src/core/export-html/vendor/`.

## Contents

| File | Component | Version | License | Upstream |
|---|---|---|---|---|
| `chart.umd.js` | [Chart.js](https://www.chartjs.org) | 4.4.9 | MIT | https://github.com/chartjs/Chart.js |

### Copyright notice

Carried in-band at the top of the bundle:

> Chart.js v4.4.9
> https://www.chartjs.org
> (c) 2025 Chart.js Contributors
> Released under the MIT License

The full MIT license text is in the repository's [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md)
under *Vendored source*.

## Regenerating

The file is the browser build shipped in the official npm tarball, copied verbatim. It is already
minified upstream (`dist/chart.umd.js`, 14 lines); the `.min.js` name is not used because the
tarball does not contain a file by that name. Fetch the pinned version:

```bash
curl -fsSL -o chart.js-4.4.9.tgz https://registry.npmjs.org/chart.js/-/chart.js-4.4.9.tgz
tar xzf chart.js-4.4.9.tgz package/dist/chart.umd.js
cp package/dist/chart.umd.js chart.umd.js
```

### Inlining constraint

`scripts/tool-stats.ts` interpolates the bundle verbatim inside a `<script>` element, so the file
must not contain `</script>` (the HTML tokenizer matches tag names case-insensitively) or `<!--`,
either of which would end the element early and leave the rest of the bundle in the page as markup.
The script checks for both when it reads the file, and fails with a pointer back here instead of
emitting a half-broken report. Chart.js 4.4.9 contains neither. If a future bump trips that check,
decide deliberately: prefer a build without the sequence, and escape it only after confirming the
escape is value-preserving in the bundle's own context — a blanket `\` insertion is not, because a
leading `<!--` is valid JavaScript (Annex B) and would become a syntax error.

## Checksums

Recording these makes silent drift visible — a bump that forgets to update this file, or a file
edited by hand, will not match.

```
2af62960ba6c9a8b459be41e7911a030eb68f4375ea6a3e0f513ef5dbb0f0aca  chart.js-4.4.9.tgz
de315773454b6076b63990bfa05ce5155a37f71992c87d7bb5f9a2ea698697ef  chart.umd.js
```

Verify the extracted bundle against the value above with:

```bash
cd scripts/vendor && shasum -a 256 -c <<'EOF'
de315773454b6076b63990bfa05ce5155a37f71992c87d7bb5f9a2ea698697ef  chart.umd.js
EOF
```

## Attribution

Chart.js is not an npm dependency of this repository, so `THIRD_PARTY_NOTICES.md` — which is
generated from the production dependency tree — does not list it. The table and copyright notice
above are the attribution for this copy.
