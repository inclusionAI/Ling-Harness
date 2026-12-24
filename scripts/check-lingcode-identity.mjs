#!/usr/bin/env node
// LingCode fork-identity invariant guard.
//
// lingcode is a fork of pi (earendil-works/pi-mono) that regularly merges origin/master.
// The identity layer (main package name, bin, configDir/appName,
// official-distribution flag, npm-shrinkwrap root, and the install-lock local-file
// bypass) is implemented as in-place edits to upstream-tracked files, so a merge can
// silently reintroduce pi identity. This script pins those edits as assertions.
//
// It also pins the license-attribution layer: the upstream MIT notice must stay in
// LICENSE, and the attribution files must exist both at the root and inside the
// coding-agent package directory. lingcode publishes binaries only (never to npm) —
// the archive is built by scripts/build-binaries.sh from its own explicit `cp` list,
// so the copy under packages/coding-agent/ is what has to be kept in sync there.
//
// Run after `git merge origin/master` (or via the post-merge hook). On failure, reapply the rename
// changes the check reports as missing. Not wired into the shared `check` script (that line is
// upstream-tracked); invoke explicitly or via hook/CI.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findPackageDirectories } from "./package-workspaces.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const codingAgentPkgPath = resolve(repoRoot, "packages/coding-agent/package.json");
const shrinkwrapPath = resolve(repoRoot, "packages/coding-agent/npm-shrinkwrap.json");
const installLockGenPath = resolve(repoRoot, "scripts/generate-coding-agent-install-lock.mjs");
const licensePath = resolve(repoRoot, "LICENSE");
const noticePath = resolve(repoRoot, "NOTICE");
const thirdPartyNoticesPath = resolve(repoRoot, "THIRD_PARTY_NOTICES.md");
const packageLicensePath = resolve(repoRoot, "packages/coding-agent/LICENSE");

let failures = 0;

function assert(condition, message) {
	if (condition) {
		console.log(`  ok   ${message}`);
	} else {
		console.error(`  FAIL ${message}`);
		failures++;
	}
}

function readJson(path) {
	return JSON.parse(readFileSync(path, "utf8"));
}

// Dirent predicates are lstat-based, so symlinks (dangling or cyclic) are
// skipped instead of crashing the guard with ENOENT/ELOOP.
function* walkTs(dir, extensions = [".ts"]) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "vendor") continue;
		if (entry.isDirectory()) {
			yield* walkTs(join(dir, entry.name), extensions);
		} else if (
			entry.isFile() &&
			extensions.some((extension) => entry.name.endsWith(extension)) &&
			!entry.name.endsWith(".test.ts")
		) {
			yield join(dir, entry.name);
		}
	}
}

const pkg = readJson(codingAgentPkgPath);
const shrinkwrap = readJson(shrinkwrapPath);
const installLockGen = readFileSync(installLockGenPath, "utf8");

const bin = pkg.bin ?? {};
const piConfig = pkg.piConfig ?? {};

assert(
	pkg.name === "@inclusionAI/lingcode",
	`packages/coding-agent name is @inclusionAI/lingcode (got ${pkg.name ?? "<missing>"})`,
);
assert("lingcode" in bin, "bin exports 'lingcode'");
assert(!("pi" in bin), "bin does not export 'pi'");

assert(piConfig.name === "lingcode", `piConfig.name is 'lingcode' (got ${piConfig.name ?? "<missing>"})`);
assert(
	piConfig.configDir === ".lingcode",
	`piConfig.configDir is '.lingcode' (got ${piConfig.configDir ?? "<missing>"})`,
);
assert(piConfig.configDir !== ".pi", "piConfig.configDir is not '.pi' (isOfficialDistribution proxy)");

assert(
	shrinkwrap.name === "@inclusionAI/lingcode",
	`npm-shrinkwrap root name is @inclusionAI/lingcode (got ${shrinkwrap.name ?? "<missing>"})`,
);

// Repository URL. It is duplicated in three places a rename has to touch together:
// package.json (registry metadata), the changelog link builder, and the release-notes
// generator. A half-landed rename leaves them disagreeing — the changelog test catches
// the builder, but nothing catches the generator, and the rest of `check` stays green.
const repoUrl = pkg.repository?.url ?? "";
const expectedRepoUrl = "git+https://github.com/inclusionAI/ling-harness.git";
assert(repoUrl === expectedRepoUrl, `repository.url is ${expectedRepoUrl} (got ${repoUrl || "<missing>"})`);
const changelogSource = readFileSync(resolve(repoRoot, "packages/coding-agent/src/utils/changelog.ts"), "utf8");
const releaseNotesSource = readFileSync(resolve(repoRoot, "scripts/release-notes.mjs"), "utf8");
const gitHubRepo = /const GITHUB_REPO = "([^"]+)"/.exec(changelogSource)?.[1];
const defaultRepo = /const DEFAULT_REPO = "([^"]+)"/.exec(releaseNotesSource)?.[1];
assert(
	gitHubRepo === "inclusionAI/ling-harness",
	`changelog link builder targets inclusionAI/ling-harness (got ${gitHubRepo ?? "<missing>"})`,
);
assert(
	defaultRepo === "inclusionAI/ling-harness",
	`release-notes generator targets inclusionAI/ling-harness (got ${defaultRepo ?? "<missing>"})`,
);

assert(
	/file:\.\./.test(installLockGen),
	"install-lock generator retains the main-package file: bypass (fork patch in generate-coding-agent-install-lock.mjs)",
);

// Binary-only / no-npm-publish invariants. Upstream
// merges can reintroduce npm release machinery or drop a `private` flag while
// resolving a package.json conflict; both would silently re-enable `npm publish`
// while the name/doc invariants above keep passing.
assert(
	!existsSync(join(repoRoot, "scripts/publish.mjs")),
	"scripts/publish.mjs stays deleted (npm publish chain removed; releases are binary-only)",
);
const nonPrivatePackages = findPackageDirectories(resolve(repoRoot, "packages"))
	.map((directory) => relative(repoRoot, join(directory, "package.json")))
	.filter((path) => readJson(join(repoRoot, path)).private !== true);
assert(
	nonPrivatePackages.length === 0,
	`every workspace package under packages/ is private (violations: ${nonPrivatePackages.join(", ") || "none"})`,
);
assert(readJson(join(repoRoot, "package.json")).private === true, "root package.json is private");

// License attribution invariants. The MIT License is the one obligation a
// rebrand cannot drop: the upstream copyright and permission notice must
// survive, and the notices must actually ship inside the published package.
const license = readFileSync(licensePath, "utf8");
assert(
	license.includes("Copyright (c) 2025 Mario Zechner"),
	"root LICENSE retains the upstream pi copyright line (MIT requires it)",
);
assert(
	license.includes("Permission is hereby granted, free of charge"),
	"root LICENSE still contains the full MIT permission text",
);
assert(existsSync(noticePath), "NOTICE exists (derivative-work attribution + upstream baseline)");
assert(existsSync(thirdPartyNoticesPath), "THIRD_PARTY_NOTICES.md exists (bundled dependency licenses)");
assert(
	existsSync(packageLicensePath),
	"packages/coding-agent/LICENSE exists (the binary archive bundles it from this directory)",
);

// User-visible identity: prompts, TUI/CLI copy and the built-in extensions all
// name the product through APP_NAME. Upstream merges reintroduce the hardcoded
// "pi" wording, and the extension bundle ships inside the package, so the scan
// covers the whole coding-agent package (src + extensions), not just src.
//
// LingCode: packages/evals gets the same scan for a different failure mode. Its suites are
// upstream files that assert on lingcode's system prompt structure, extension paths and
// harness env vars, so a merge restores pi wording that is not merely cosmetic — the
// assertion it pins describes upstream's prompt, not ours, and the eval fails at runtime
// rather than at review time. `.mjs` is included because the eval runner reads those env
// vars too.
const identityScanRoots = [
	{
		path: resolve(repoRoot, "packages/coding-agent"),
		forbidden: [
			/operating inside pi\b/,
			/"Pi session"/,
			/restart pi\b/,
			/\bPi works best\b/,
			/bugs within Pi\b/,
			/^  pi auth /m,
		],
	},
	{
		path: resolve(repoRoot, "packages/evals"),
		extensions: [".ts", ".mjs", ".md"],
		forbidden: [
			/"Pi /,
			/\bPiCodingAgent/,
			/createPiCodingAgentHarness/,
			/pi-harness/,
			/\bPI_PROVIDER\b/,
			/\bPI_MODEL\b/,
			/"\\nGuidelines:\\n"/,
			/Pi documentation \(read only/,
		],
	},
];
const identityLeaks = [];
for (const { path, forbidden, extensions } of identityScanRoots) {
	for (const file of walkTs(path, extensions)) {
		const source = readFileSync(file, "utf8");
		for (const pattern of forbidden) {
			if (pattern.test(source)) identityLeaks.push(`${relative(repoRoot, file)}: ${pattern}`);
		}
	}
}
assert(
	identityLeaks.length === 0,
	`user-visible strings name the product (leaks: ${identityLeaks.join(", ") || "none"})`,
);

if (failures > 0) {
	console.error("");
	console.error(`lingcode identity guard: ${failures} invariant(s) regressed.`);
	console.error("Upstream merge likely reintroduced pi identity. Reapply the rename changes listed above.");
	process.exit(1);
}

console.log("");
console.log("lingcode identity guard: all invariants hold.");
