#!/usr/bin/env node
// Fetch the pinned fd/rg binaries into the layout tools-manager.ts looks for
// (`<packageDir>/bin/fd`, `<packageDir>/bin/rg`) so find/grep never download at
// startup.
//
// Two callers share this script and the manifest it reads
// (`scripts/bundled-tools.json`):
//   - build-binaries.sh populates `<archive>/bin` for every release platform;
//   - lingcode-test.sh / lingcode-test.ps1 populate `packages/coding-agent/bin`
//     for source runs (best effort, never blocks the launcher).
//
// The manifest pins an exact version and sha256 per target platform; linux
// binaries are the static musl builds so one file serves both glibc and musl
// hosts (build-binaries.sh passes `linux-x64` or `linux-x64-musl`).

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	chmodSync,
	copyFileSync,
	createWriteStream,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
} from "node:fs";
import { arch, homedir, platform as osPlatform, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifestPath = join(repoRoot, "scripts/bundled-tools.json");
const DEFAULT_DEST = join(repoRoot, "packages/coding-agent/bin");
const DEFAULT_CACHE_DIR = join(repoRoot, ".artifacts/bundled-tools");
const DOWNLOAD_TIMEOUT_MS = 300_000;
const DOWNLOAD_ATTEMPTS = 3;
const TARGETS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "windows-x64", "windows-arm64"];

function log(message) {
	console.log(`prepare-bundled-tools: ${message}`);
}

function usage() {
	return `Usage: node scripts/prepare-bundled-tools.mjs [options]

Options:
  --platform <target>  Target platform (${TARGETS.join(", ")}, plus linux-x64-musl
                       and linux-arm64-musl). Defaults to the host platform.
  --dest <dir>         Directory to write fd and rg into
                       (default: packages/coding-agent/bin).
  --cache <dir>        Directory to keep downloaded archives in
                       (default: .artifacts/bundled-tools).
  --force              Reinstall even when the binaries already exist.
  --skip-satisfied     Skip a tool that the runtime would already find: a copy in
                       ~/.lingcode/agent/bin or a system binary on PATH. Used by
                       lingcode-test so a dev machine with fd/rg installed does
                       not fetch a duplicate into packages/coding-agent/bin.
  --verbose            Also report binaries that are already in place.
  --offline            Never download; fail when a binary is missing.
  --best-effort        Report failures as warnings and exit 0 (used by lingcode-test).
  --help               Show this help.

PI_OFFLINE=1 is honored like --offline.`;
}

function parseArgs(argv) {
	const options = {
		platform: undefined,
		dest: DEFAULT_DEST,
		cacheDir: DEFAULT_CACHE_DIR,
		force: false,
		skipSatisfied: false,
		checkHostSatisfied: false,
		verbose: false,
		offline: false,
		bestEffort: false,
		help: false,
	};
	const nextValue = (arg, index) => {
		const value = argv[index + 1];
		if (value === undefined || value.startsWith("--")) {
			throw new Error(`${arg} requires a value`);
		}
		return value;
	};
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		switch (arg) {
			case "--platform":
				options.platform = nextValue(arg, index);
				index++;
				break;
			case "--dest":
				options.dest = resolve(nextValue(arg, index));
				index++;
				break;
			case "--cache":
				options.cacheDir = resolve(nextValue(arg, index));
				index++;
				break;
			case "--force":
				options.force = true;
				break;
			case "--skip-satisfied":
				options.skipSatisfied = true;
				break;
			case "--verbose":
				options.verbose = true;
				break;
			case "--offline":
				options.offline = true;
				break;
			case "--best-effort":
				options.bestEffort = true;
				break;
			case "--help":
			case "-h":
				options.help = true;
				break;
			default:
				throw new Error(`Unknown argument: ${arg}`);
		}
	}
	if (isTruthyEnvFlag(process.env.PI_OFFLINE)) options.offline = true;
	return options;
}

function isTruthyEnvFlag(value) {
	return ["1", "true", "yes", "on"].includes((value ?? "").trim().toLowerCase());
}

function normalizeTarget(value) {
	if (!value) throw new Error("Missing platform value");
	const base = value
		.trim()
		.replace(/^win32-/, "windows-")
		.replace(/-musl$/, "");
	if (TARGETS.includes(base)) return base;
	throw new Error(
		`Unsupported platform "${value}" (expected one of: ${TARGETS.join(", ")}, linux-x64-musl, linux-arm64-musl)`,
	);
}

function hostTarget() {
	const prefix = osPlatform() === "win32" ? "windows" : osPlatform();
	return normalizeTarget(`${prefix}-${arch()}`);
}

function formatBytes(bytes) {
	if (bytes < 1024) return `${bytes} B`;
	const units = ["KB", "MB", "GB"];
	let value = bytes / 1024;
	let unit = units[0];
	for (let index = 1; index < units.length && value >= 1024; index++) {
		value /= 1024;
		unit = units[index];
	}
	return `${value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${unit}`;
}

function isUsableBinary(path) {
	try {
		const stats = statSync(path);
		return stats.isFile() && stats.size > 0;
	} catch {
		return false;
	}
}

function sha256File(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function commandExists(command) {
	const result = spawnSync(command, ["--version"], { stdio: "pipe" });
	return result.error === undefined || result.error === null;
}

// Mirrors tools-manager.ts's lookup order (managed dir, then PATH) for the two
// places a source run would satisfy the tool without a bundled copy.
function hostAlreadyHasTool(toolConfig, windows) {
	const binaryName = toolConfig.binaryName + (windows ? ".exe" : "");
	const managedPath = join(homedir(), ".lingcode", "agent", "bin", binaryName);
	if (isUsableBinary(managedPath)) return true;
	const systemBinaryNames = toolConfig.systemBinaryNames ?? [toolConfig.binaryName];
	return systemBinaryNames.some((name) => commandExists(name));
}

function runCommand(command, args) {
	const result = spawnSync(command, args, { stdio: "pipe" });
	if (result.error) return result.error.message;
	if (result.status === 0) return null;
	const stderr = result.stderr?.toString().trim();
	return stderr || `${command} exited with status ${result.status ?? "unknown"}`;
}

function extractArchive(archivePath, extractDir) {
	const name = basename(archivePath);
	if (name.endsWith(".zip")) {
		const unzipFailure = runCommand("unzip", ["-q", "-o", archivePath, "-d", extractDir]);
		if (!unzipFailure) return;
		// bsdtar (macOS and Windows) reads zip archives; GNU tar does not.
		const tarFailure = runCommand("tar", ["xf", archivePath, "-C", extractDir]);
		if (!tarFailure) return;
		throw new Error(`Failed to extract ${name}: ${unzipFailure}; ${tarFailure}`);
	}
	const tarFailure = runCommand("tar", ["xzf", archivePath, "-C", extractDir]);
	if (tarFailure) throw new Error(`Failed to extract ${name}: ${tarFailure}`);
}

async function downloadArchive(entry, archivePath, label) {
	const tempPath = `${archivePath}.download-${process.pid}`;
	rmSync(tempPath, { force: true });
	let response;
	for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt++) {
		try {
			response = await fetch(entry.url, {
				redirect: "follow",
				signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
			});
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			if (!response.body) throw new Error("response has no body");
			break;
		} catch (error) {
			if (attempt === DOWNLOAD_ATTEMPTS) throw error;
			const message = error instanceof Error ? error.message : String(error);
			log(`${label}: download failed (${message}), retrying (${attempt + 1}/${DOWNLOAD_ATTEMPTS})`);
		}
	}

	const totalBytes = Number(response.headers.get("content-length")) || 0;
	log(totalBytes > 0 ? `${label}: downloading ${formatBytes(totalBytes)}` : `${label}: downloading`);
	const hash = createHash("sha256");
	let receivedBytes = 0;
	let lastStep = 0;
	let lastProgressAt = Date.now();
	const output = createWriteStream(tempPath);
	try {
		for await (const chunk of response.body) {
			const buffer = Buffer.from(chunk);
			hash.update(buffer);
			receivedBytes += buffer.byteLength;
			if (!output.write(buffer)) await once(output, "drain");
			if (totalBytes > 0) {
				const step = Math.floor((receivedBytes / totalBytes) * 100 / 25);
				if (step > lastStep && step < 4) {
					lastStep = step;
					log(`${label}: ${step * 25}% (${formatBytes(receivedBytes)} / ${formatBytes(totalBytes)})`);
				}
			} else if (Date.now() - lastProgressAt >= 2000) {
				lastProgressAt = Date.now();
				log(`${label}: ${formatBytes(receivedBytes)} downloaded`);
			}
		}
		output.end();
		await once(output, "finish");
	} catch (error) {
		output.destroy();
		rmSync(tempPath, { force: true });
		throw error;
	}

	const digest = hash.digest("hex");
	if (digest !== entry.sha256) {
		rmSync(tempPath, { force: true });
		throw new Error(`sha256 mismatch for ${basename(entry.url)}: expected ${entry.sha256}, got ${digest}`);
	}
	rmSync(archivePath, { force: true });
	renameSync(tempPath, archivePath);
	log(`${label}: downloaded ${formatBytes(receivedBytes)}`);
}

async function prepareTool(tool, toolConfig, options, target) {
	const entry = toolConfig.platforms[target];
	if (!entry) throw new Error(`no pinned binary for ${target} (see scripts/bundled-tools.json)`);
	const windows = target.startsWith("windows-");
	const targetPath = join(options.dest, toolConfig.binaryName + (windows ? ".exe" : ""));

	if (isUsableBinary(targetPath) && !options.force) {
		if (options.verbose) log(`${tool}: using existing ${targetPath}`);
		return;
	}
	// Only meaningful for a host-platform run (lingcode-test): a release archive
	// always ships its own copies regardless of what the build host has.
	if (options.checkHostSatisfied && hostAlreadyHasTool(toolConfig, windows)) {
		if (options.verbose) log(`${tool}: already available on this machine, skipping`);
		return;
	}
	if (options.offline) throw new Error("offline mode enabled and the binary is missing");

	const archiveName = basename(new URL(entry.url).pathname);
	const archivePath = join(options.cacheDir, archiveName);
	mkdirSync(options.cacheDir, { recursive: true });

	let archiveReady = false;
	if (existsSync(archivePath)) {
		if (sha256File(archivePath) === entry.sha256) {
			archiveReady = true;
			if (options.verbose) log(`${tool}: using cached ${archivePath}`);
		} else {
			rmSync(archivePath, { force: true });
		}
	}
	if (!archiveReady) await downloadArchive(entry, archivePath, `${tool} v${entry.version}`);

	const extractDir = mkdtempSync(join(tmpdir(), `lingcode-${tool}-`));
	try {
		extractArchive(archivePath, extractDir);
		const extractedBinary = join(extractDir, entry.archivePath);
		if (!existsSync(extractedBinary)) {
			throw new Error(`binary ${entry.archivePath} not found in ${archiveName}`);
		}
		mkdirSync(options.dest, { recursive: true });
		const tempPath = `${targetPath}.tmp-${process.pid}`;
		copyFileSync(extractedBinary, tempPath);
		if (!windows) chmodSync(tempPath, 0o755);
		rmSync(targetPath, { force: true });
		renameSync(tempPath, targetPath);
	} finally {
		rmSync(extractDir, { recursive: true, force: true });
	}
	log(`${tool}: installed v${entry.version} to ${targetPath}`);
}

async function main() {
	const options = parseArgs(process.argv.slice(2));
	if (options.help) {
		console.log(usage());
		return 0;
	}
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	const target = options.platform ? normalizeTarget(options.platform) : hostTarget();
	const hostPlatform = target === hostTarget();
	options.checkHostSatisfied = options.skipSatisfied && hostPlatform;
	const entries = Object.entries(manifest.tools);

	const results = await Promise.allSettled(
		entries.map(([tool, config]) => prepareTool(tool, config, options, target)),
	);

	let failed = 0;
	for (const [index, result] of results.entries()) {
		if (result.status === "fulfilled") continue;
		failed++;
		const [tool] = entries[index];
		const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
		if (options.bestEffort) {
			log(`warning: ${tool}: ${message} (continuing without a bundled binary)`);
		} else {
			console.error(`prepare-bundled-tools: ${tool}: ${message}`);
		}
	}
	return failed > 0 && !options.bestEffort ? 1 : 0;
}

main().then(
	(code) => {
		process.exitCode = code;
	},
	(error) => {
		console.error(
			`prepare-bundled-tools: ${error instanceof Error ? error.message : String(error)}`,
		);
		process.exitCode = 1;
	},
);
