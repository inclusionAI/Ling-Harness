import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("./prepare-bundled-tools.mjs", import.meta.url));
const manifestPath = fileURLToPath(new URL("./bundled-tools.json", import.meta.url));
const TARGETS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "windows-x64", "windows-arm64"];

function runPrepare(args) {
	return spawnSync(process.execPath, [scriptPath, ...args], {
		encoding: "utf8",
		env: { ...process.env, PI_OFFLINE: "" },
	});
}

test("bundled-tools.json pins a verifiable archive for every tool and target", async () => {
	const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
	for (const [tool, config] of Object.entries(manifest.tools)) {
		assert.ok(config.binaryName, `${tool} has a binaryName`);
		assert.ok(Array.isArray(config.systemBinaryNames) && config.systemBinaryNames.length > 0);
		for (const target of TARGETS) {
			const entry = config.platforms[target];
			assert.ok(entry, `${tool} has a ${target} entry`);
			const windows = target.startsWith("windows-");
			const binaryName = config.binaryName + (windows ? ".exe" : "");
			assert.match(entry.sha256, /^[0-9a-f]{64}$/, `${tool} ${target} sha256`);
			assert.ok(entry.url.startsWith("https://github.com/"), `${tool} ${target} url`);
			assert.ok(entry.url.endsWith(`/${basename(new URL(entry.url).pathname)}`));
			assert.equal(entry.archivePath, `${basename(new URL(entry.url).pathname).replace(/\.(tar\.gz|zip)$/, "")}/${binaryName}`);
		}
	}
});

test("rejects an unsupported platform", () => {
	const result = runPrepare(["--platform", "solaris-x64", "--dest", join(tmpdir(), "unused")]);
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /Unsupported platform/);
});

test("offline mode fails when binaries are missing and warns under --best-effort", async () => {
	const root = await mkdtemp(join(tmpdir(), "prepare-bundled-tools-test-"));
	try {
		const dest = join(root, "bin");
		const cache = join(root, "cache");

		const strict = runPrepare(["--platform", "linux-x64", "--dest", dest, "--cache", cache, "--offline"]);
		assert.equal(strict.status, 1);
		assert.match(strict.stderr, /offline mode enabled/);

		const bestEffort = runPrepare([
			"--platform",
			"linux-x64",
			"--dest",
			dest,
			"--cache",
			cache,
			"--offline",
			"--best-effort",
		]);
		assert.equal(bestEffort.status, 0);
		assert.match(bestEffort.stdout, /warning: fd:/);
		assert.match(bestEffort.stdout, /warning: rg:/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("skips tools that already exist without touching the network", async () => {
	const root = await mkdtemp(join(tmpdir(), "prepare-bundled-tools-test-"));
	try {
		const dest = join(root, "bin");
		await mkdir(dest, { recursive: true });
		await writeFile(join(dest, "fd"), "placeholder");
		await writeFile(join(dest, "rg"), "placeholder");

		const result = runPrepare([
			"--platform",
			"linux-x64",
			"--dest",
			dest,
			"--cache",
			join(root, "cache"),
			"--offline",
			"--verbose",
		]);
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /fd: using existing/);
		assert.match(result.stdout, /rg: using existing/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
