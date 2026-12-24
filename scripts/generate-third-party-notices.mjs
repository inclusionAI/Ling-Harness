#!/usr/bin/env node
// Generate THIRD_PARTY_NOTICES.md from the production dependency tree.
//
// Rationale: both distribution channels bundle third-party code —
// the binary channel compiles everything into a single executable and the
// npm channel inlines dependencies into one JS file. Neither preserves the
// LICENSE/NOTICE files that ship inside node_modules, so the attributions
// must be reproduced here and distributed alongside the artifact.
//
// Source of truth is the root package-lock.json (see README: "package-lock.json
// is the dependency ground truth"). Entries flagged dev/devOptional are skipped
// so the output covers shipped code only, and every installed node_modules entry
// is read regardless of depth: npm nests a package under a workspace whenever
// two workspaces need conflicting versions of it, and a nested entry is as
// shipped as a hoisted one. Reading only the root node_modules/ level silently
// dropped those. The file is a superset by design — attributing a package an
// archive happens not to bundle costs nothing, omitting one it does bundle does.
//
// The file is host-independent: its component set and every cell come out the
// same whether it is generated on darwin-arm64 or linux-x64, so `--check` means
// the same thing on a developer machine and in CI. Two rules hold that:
// platform-conditional entries (npm's `os`/`cpu`-gated binaries) are read from
// the lock rather than from disk, and every other production package must be
// installed — a missing one aborts instead of quietly shrinking the file.
//
// Usage:
//   node scripts/generate-third-party-notices.mjs            # write the file
//   node scripts/generate-third-party-notices.mjs --check     # fail if stale

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const lockPath = join(repoRoot, "package-lock.json");
// The root copy documents the repository; the package copy is what npm and the
// binary channel actually distribute (npm only packs files inside the package
// directory). Both are written so they cannot drift apart.
const outputPaths = [
	join(repoRoot, "THIRD_PARTY_NOTICES.md"),
	join(repoRoot, "packages/coding-agent/THIRD_PARTY_NOTICES.md"),
];

const checkOnly = process.argv.includes("--check");

function readJson(path) {
	return JSON.parse(readFileSync(path, "utf8"));
}

function normalizeLicense(manifest) {
	if (typeof manifest.license === "string" && manifest.license.length > 0) {
		return manifest.license;
	}
	const legacy = manifest.licenses;
	if (Array.isArray(legacy)) {
		const types = legacy.map((entry) => (typeof entry === "string" ? entry : entry?.type)).filter(Boolean);
		if (types.length > 0) return types.join(" OR ");
	}
	return "UNKNOWN";
}

function normalizeCopyright(manifest) {
	const author = manifest.author;
	const value = typeof author === "string" ? author : author?.name;
	if (typeof value === "string" && value.trim().length > 0) {
		return `Copyright (c) ${value.trim()}`;
	}
	return "—";
}

const lock = readJson(lockPath);
const entries = lock.packages ?? {};

// Upstream NOTICE files are not always named exactly "NOTICE".
const NOTICE_FILENAMES = ["NOTICE", "NOTICE.txt", "NOTICE.md"];

function readNotice(diskPath) {
	for (const filename of NOTICE_FILENAMES) {
		const candidate = join(diskPath, filename);
		if (existsSync(candidate)) return readFileSync(candidate, "utf8").trim();
	}
	return undefined;
}

/**
 * A dependency npm installs only on a matching host, and therefore the one kind
 * of entry whose on-disk presence says more about this machine than about what
 * ships (`@earendil-works/gondolin-krun-runner-darwin-arm64` and its linux-x64
 * sibling are both production deps; a darwin box has one, a linux box the
 * other). Rendering these from the lock keeps the file and `--check` identical
 * on every platform; the notices cover what the platform archives ship, not
 * what happens to be installed here.
 */
function isHostConditional(meta) {
	return meta.optional === true && (Array.isArray(meta.os) || Array.isArray(meta.cpu));
}

/**
 * npm keeps entries for paths it resolved at some point but no longer materializes.
 * The visible case is a package nested under a workspace's own copy of another
 * workspace (`packages/agent/node_modules/@earendil-works/pi-ai/node_modules/typebox`),
 * which has no files because the intermediate directory was never created — the
 * workspace is a single root-level link. Such a path reads as "package missing from
 * node_modules" to the disk check below, which would reject a correctly installed
 * tree. Requiring every entry's containing directory to be either the repo root or a
 * package the lock still records drops the stale ones while keeping real nesting
 * (`packages/coding-agent/node_modules/undici`) intact.
 */
function hasRecordedContainer(lockPathKey) {
	const container = lockPathKey.slice(0, lockPathKey.lastIndexOf("node_modules/")).replace(/\/$/, "");
	if (container === "") return true;
	return entries[container] !== undefined && entries[container].link !== true;
}

const components = new Map();
const notInstalled = [];
for (const [lockPathKey, meta] of Object.entries(entries)) {
	// Workspace source directories ("packages/ai") have no node_modules segment; the
	// root entry ("") has none either, so this skips both without naming them.
	if (!lockPathKey.includes("node_modules/")) continue;
	if (meta.dev === true || meta.devOptional === true) continue;
	if (!hasRecordedContainer(lockPathKey)) continue;
	// Workspace packages (this repo's own code and the bundled example
	// extensions) are first-party — they are covered by the repo's own
	// LICENSE/NOTICE, not by a third-party notice.
	if (meta.link === true || String(meta.resolved ?? "").startsWith("packages/")) continue;

	const diskPath = join(repoRoot, lockPathKey);
	const hostConditional = isHostConditional(meta);
	const manifestPath = join(diskPath, "package.json");
	const manifest = hostConditional || !existsSync(manifestPath) ? undefined : readJson(manifestPath);
	// Skipping a missing manifest costs its license, its copyright line and any
	// NOTICE it ships, which would under-report what the archives bundle and
	// would let `--check` certify an uninstalled tree. Refuse instead.
	if (!manifest && !hostConditional) {
		notInstalled.push(lockPathKey);
		continue;
	}

	const name = manifest?.name ?? lockPathKey.replace(/^.*node_modules\//, "");
	const version = manifest?.version ?? meta.version ?? "?";
	const key = `${name}@${version}`;

	if (components.has(key)) continue;
	components.set(key, {
		name,
		version,
		license: manifest ? normalizeLicense(manifest) : (meta.license ?? "UNKNOWN"),
		copyright: manifest ? normalizeCopyright(manifest) : "—",
		notice: manifest ? readNotice(diskPath) : undefined,
	});
}

if (notInstalled.length > 0) {
	console.error(
		`Cannot generate THIRD_PARTY_NOTICES.md: ${notInstalled.length} production package(s) are missing from node_modules.`,
	);
	for (const lockPathKey of notInstalled) console.error(`  ${lockPathKey}`);
	console.error("Run npm install first — the file must cover the whole production tree, not what happens to be installed.");
	process.exit(1);
}

const sorted = [...components.values()].sort((a, b) => a.name.localeCompare(b.name));

const licenseCounts = new Map();
for (const component of sorted) {
	licenseCounts.set(component.license, (licenseCounts.get(component.license) ?? 0) + 1);
}

const withNotice = sorted.filter((component) => component.notice !== undefined);

const lines = [];
lines.push("# Third-Party Notices");
lines.push("");
lines.push("ling-harness bundles the open source components listed below. Each is distributed under");
lines.push("its own license, reproduced or referenced here as that license requires.");
lines.push("");
lines.push("This file is generated from the production dependency tree. Regenerate it with:");
lines.push("");
lines.push("```bash");
lines.push("node scripts/generate-third-party-notices.mjs");
lines.push("```");
lines.push("");
lines.push(`Summary: ${sorted.length} components across ${licenseCounts.size} distinct licenses.`);
lines.push("");
lines.push("| License | Components |");
lines.push("|---|---|");
for (const [license, count] of [...licenseCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
	lines.push(`| ${license} | ${count} |`);
}
lines.push("");
lines.push("## Components");
lines.push("");
lines.push("| Package | Version | License | Copyright |");
lines.push("|---|---|---|---|");
for (const component of sorted) {
	lines.push(`| ${component.name} | ${component.version} | ${component.license} | ${component.copyright} |`);
}

// Third-party code copied into this repository instead of installed as a dependency.
// The table above comes from the production dependency tree, so without this section
// these components would be missing from the inventory. Keep the version in step with
// the vendored file (and with its README) whenever the copy is refreshed.
const vendoredComponents = [
	{
		name: "Chart.js",
		version: "4.4.9",
		license: "MIT",
		copyright: "Copyright (c) 2025 Chart.js Contributors",
		path: "scripts/vendor/chart.umd.js",
	},
	{
		name: "highlight.js",
		version: "11.12.0",
		license: "BSD-3-Clause",
		copyright: "Copyright (c) 2006, Ivan Sagalaev",
		path: "packages/coding-agent/src/core/export-html/vendor/highlight.min.js",
	},
	{
		name: "marked",
		version: "18.0.5",
		license: "MIT",
		copyright: "Copyright (c) 2018-2026, MarkedJS; Copyright (c) 2011-2018, Christopher Jeffrey",
		path: "packages/coding-agent/src/core/export-html/vendor/marked.min.js",
	},
	{
		name: "OpenTUI",
		version: "n/a",
		license: "MIT",
		copyright: "Copyright (c) 2025 opentui",
		path: "packages/tui/src/stdin-buffer.ts (derived)",
	},
	{
		name: "ansi-regex / strip-ansi",
		version: "n/a",
		license: "MIT",
		copyright: "Copyright (c) Sindre Sorhus <sindresorhus@gmail.com>",
		path: "packages/coding-agent/src/utils/ansi.ts (derived)",
	},
];

const MIT_LICENSE_TEXT = `MIT License

Copyright (c) the copyright holders listed above

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

const BSD_3_CLAUSE_LICENSE_TEXT = `BSD 3-Clause License

Copyright (c) 2006, Ivan Sagalaev
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its
   contributors may be used to endorse or promote products derived from
   this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.`;

lines.push("");
lines.push("## Vendored source");
lines.push("");
lines.push("The following third-party code is copied into this repository rather than installed as");
lines.push("a dependency, so it does not appear in the table above. Each entry keeps the copyright");
lines.push("notice its license requires; the full license texts follow.");
lines.push("");
lines.push("| Component | Version | License | Copyright | Path |");
lines.push("|---|---|---|---|---|");
for (const component of vendoredComponents) {
	lines.push(
		`| ${component.name} | ${component.version} | ${component.license} | ${component.copyright} | \`${component.path}\` |`,
	);
}
lines.push("");
lines.push("### License texts");
lines.push("");
lines.push("**MIT**");
lines.push("");
lines.push("```");
lines.push(MIT_LICENSE_TEXT);
lines.push("```");
lines.push("");
lines.push("**BSD 3-Clause**");
lines.push("");
lines.push("```");
lines.push(BSD_3_CLAUSE_LICENSE_TEXT);
lines.push("```");

if (withNotice.length > 0) {
	lines.push("");
	lines.push("## Upstream NOTICE files");
	lines.push("");
	lines.push("The following components ship a NOTICE file. Apache-2.0 section 4(d) requires these");
	lines.push("attribution notices to be reproduced in distributions of derivative works.");
	lines.push("");
	for (const component of withNotice) {
		lines.push(`### ${component.name}@${component.version}`);
		lines.push("");
		lines.push("```");
		lines.push(component.notice);
		lines.push("```");
		lines.push("");
	}
}

const output = `${lines.join("\n").trimEnd()}\n`;

if (checkOnly) {
	const stale = outputPaths.filter((path) => (existsSync(path) ? readFileSync(path, "utf8") : "") !== output);
	if (stale.length > 0) {
		console.error("THIRD_PARTY_NOTICES.md is out of date at:");
		for (const path of stale) console.error(`  ${path}`);
		console.error("Run: node scripts/generate-third-party-notices.mjs");
		process.exit(1);
	}
	console.log("THIRD_PARTY_NOTICES.md is up to date.");
} else {
	for (const path of outputPaths) {
		writeFileSync(path, output);
		console.log(`Wrote ${path}`);
	}
	console.log(`  ${sorted.length} components, ${licenseCounts.size} distinct licenses, ${withNotice.length} NOTICE files`);
}
