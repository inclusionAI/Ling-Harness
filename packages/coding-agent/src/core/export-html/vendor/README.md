# vendor — third-party browser bundles

**This directory contains third-party code. Do not edit these files.** Everything else under
`src/core/export-html/` is ours; the files here are upstream browser builds copied in verbatim.

They exist because exported session HTML is a single self-contained file: `index.ts` reads both
bundles and inlines them into the page, so the export works offline with no CDN and no bundler step.
They are not npm dependencies of this package — the build never fetches them.

## Contents

| File | Component | Version | License | Upstream |
|---|---|---|---|---|
| `marked.min.js` | [marked](https://github.com/markedjs/marked) | 18.0.5 | MIT | https://github.com/markedjs/marked |
| `highlight.min.js` | [highlight.js](https://github.com/highlightjs/highlight.js) | 11.12.0 | BSD-3-Clause | https://github.com/highlightjs/highlight.js |

### Copyright notices

`marked.min.js` carries its notice in-band:

> marked v18.0.5 - a markdown parser
> Copyright (c) 2018-2026, MarkedJS. (MIT License)
> Copyright (c) 2011-2018, Christopher Jeffrey. (MIT License)

`highlight.min.js` carries its notice in-band:

> Highlight.js v11.12.0 (git: f7f7d3803b)
> (c) 2006-2026 Josh Goebel <hello@joshgoebel.com> and other contributors
> License: BSD-3-Clause

The full MIT and BSD 3-Clause license texts are in this package's
[THIRD_PARTY_NOTICES.md](../../../../THIRD_PARTY_NOTICES.md) under *Vendored source*.

These components are also listed in the repository's `THIRD_PARTY_NOTICES.md`, which is generated
from the production dependency tree. That list and this directory are independent: `marked` also
ships as a dependency of `@earendil-works/pi-tui`, and `highlight.js` also ships as a dependency of
`@earendil-works/coding-agent`, but neither dependency provides the browser build used here.

## Regenerating

Fetch the browser build for the **exact version** recorded above, from the upstream project's own
distribution, and replace the file. Then update the checksum table below in the same change.

`highlight.js` does not publish the browser build in its npm tarball; it is published to CDNs:

```bash
curl -fsSL -o highlight.min.js \
  https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.12.0/highlight.min.js
```

`marked` likewise publishes the browser build outside npm. Take `marked.min.js` for the pinned
version from the upstream project's release, and verify the checksum below before committing.

## Checksums

Recording these makes silent drift visible — a bump that forgets to update this file, or a file
edited by hand, will not match.

```
d5487edc7258b404bfa74c393d74a6393155f02517bd5e7e77cd64f8187f39a0  marked.min.js
8ab71eb09c51f501e5e25157d9cff100e46cc29bcbfc744d0b746d451fca7f53  highlight.min.js
```

Verify with:

```bash
cd packages/coding-agent/src/core/export-html/vendor && shasum -a 256 -c <<'EOF'
d5487edc7258b404bfa74c393d74a6393155f02517bd5e7e77cd64f8187f39a0  marked.min.js
8ab71eb09c51f501e5e25157d9cff100e46cc29bcbfc744d0b746d451fca7f53  highlight.min.js
EOF
```