import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const syncVersionsScript = fileURLToPath(new URL("./sync-versions.js", import.meta.url));

// Mirrors the release set in scripts/release-lib.mjs — the lockstep guard reads
// that explicit list, not a `private !== true` filter (lingcode packages are all
// private, so the old filter matched nothing and the guard was vacuous).
const RELEASE_MANIFESTS = [
	["packages/telemetry", { name: "@earendil-works/pi-telemetry", version: "2.0.0" }],
	["packages/ai", { name: "@earendil-works/pi-ai", version: "2.0.0" }],
	["packages/tui", { name: "@earendil-works/pi-tui", version: "2.0.0" }],
	["packages/agent", { name: "@earendil-works/pi-agent-core", version: "2.0.0" }],
	["packages/codemode", { name: "@earendil-works/pi-codemode", version: "2.0.0" }],
	[
		"packages/session-backends/sqlite-node",
		{ name: "@earendil-works/pi-session-backend-sqlite-node", version: "2.0.0" },
	],
	["packages/coding-agent", { name: "@inclusionAI/lingcode", version: "2.0.0", private: true }],
];

async function writeManifest(root, relativeDirectory, manifest) {
	const directory = join(root, relativeDirectory);
	await mkdir(directory, { recursive: true });
	await writeFile(join(directory, "package.json"), `${JSON.stringify(manifest, null, "\t")}\n`);
}

async function readManifest(root, relativeDirectory) {
	return JSON.parse(await readFile(join(root, relativeDirectory, "package.json"), "utf8"));
}

function runSyncVersions(root) {
	return spawnSync(process.execPath, [syncVersionsScript, join(root, "packages")], {
		cwd: root,
		encoding: "utf8",
	});
}

test("synchronizes private dependencies without touching registry aliases, generated manifests, or release lockstep", async () => {
	const root = await mkdtemp(join(tmpdir(), "pi-sync-versions-"));
	try {
		for (const [directory, manifest] of RELEASE_MANIFESTS) {
			await writeManifest(root, directory, manifest);
		}
		await writeManifest(root, "packages/evals", {
			name: "@earendil-works/pi-evals",
			version: "9.9.9",
			private: true,
			dependencies: {
				"@inclusionAI/lingcode": "^1.0.0",
				"@mariozechner/pi-ai": "npm:@earendil-works/pi-ai@1.0.0",
			},
		});
		await writeManifest(root, "packages/coding-agent/install-lock", {
			name: "generated-install-lock",
			version: "0.0.0",
			private: true,
			dependencies: {
				"@inclusionAI/lingcode": "^1.0.0",
			},
		});

		const result = runSyncVersions(root);
		assert.equal(result.status, 0, result.stderr);

		const evalsManifest = await readManifest(root, "packages/evals");
		assert.equal(evalsManifest.dependencies["@inclusionAI/lingcode"], "^2.0.0");
		assert.equal(evalsManifest.dependencies["@mariozechner/pi-ai"], "npm:@earendil-works/pi-ai@1.0.0");
		const generatedManifest = await readManifest(root, "packages/coding-agent/install-lock");
		assert.equal(generatedManifest.dependencies["@inclusionAI/lingcode"], "^1.0.0");

		await writeManifest(root, "packages/ai", {
			name: "@earendil-works/pi-ai",
			version: "3.0.0",
		});
		const lockstepFailure = runSyncVersions(root);
		assert.equal(lockstepFailure.status, 1, lockstepFailure.stderr);
		assert.match(lockstepFailure.stderr, /Not all release packages have the same version/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("fails when a release package directory is missing its manifest", async () => {
	const root = await mkdtemp(join(tmpdir(), "pi-sync-versions-"));
	try {
		for (const [directory, manifest] of RELEASE_MANIFESTS.slice(1)) {
			await writeManifest(root, directory, manifest);
		}

		const result = runSyncVersions(root);
		assert.equal(result.status, 1, result.stdout);
		assert.match(result.stderr, /packages\/telemetry/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
