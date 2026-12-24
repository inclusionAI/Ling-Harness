import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { compareBuild, valid } from "semver";
import {
	APP_NAME,
	type BuildInfo,
	getAgentDir,
	getBuildInfo,
	getUpdateCheckPath,
	isBunBinary,
	isValidBuildId,
	parseBuildInfoPayload,
	VERSION,
} from "../config.ts";
import { spawnProcessSync } from "../utils/child-process.ts";
import { isTruthyEnvFlag } from "../utils/env-flag.ts";
import { fetchWithRetry } from "../utils/management-http.ts";
import { getPiUserAgent } from "../utils/pi-user-agent.ts";
import { comparePackageVersions } from "../utils/version-check.ts";

/**
 * Update manifest location. Empty by default: lingcode ships binaries only and the public
 * build has no update endpoint, so version checks and self-update stay inert unless a
 * manifest URL is supplied. A private deployment can supply one through
 * `LINGCODE_UPDATE_MANIFEST_URL`.
 */
export const DEFAULT_MANIFEST_URL = "";

const DEFAULT_CHECK_TIMEOUT_MS = 10_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const STARTUP_CHECK_TIMEOUT_MS = 2_500;
const UPDATE_CHECK_CACHE_MS = 24 * 60 * 60 * 1000;

export interface BundleManifestPlatform {
	buildId: string;
	url: string;
	sha256: string;
	size?: number;
	buildTime?: string;
}

export interface BundleManifest {
	schema?: number;
	channel?: string;
	notes?: string;
	deprecated?: boolean;
	migrateTo?: string;
	platforms?: Record<string, BundleManifestPlatform>;
}

export interface BundleInstallState {
	schema?: number;
	channel?: string;
	root: string;
	buildId: string;
	previousBuildId?: string;
	binDir?: string;
	installedAt?: string;
}

export interface BundleCheckResult {
	current: string;
	latest: BundleManifestPlatform;
	upToDate: boolean;
	platform: string;
	manifest: BundleManifest;
}

export interface BundleUpdateOptions {
	check?: boolean;
	force?: boolean;
}

export interface BundleUpdateResult {
	status: "up-to-date" | "updated" | "checked" | "rolled-back";
	current: string;
	latest?: BundleManifestPlatform;
}

/** Platform key used by the bundle archive names and the manifest. */
export function getBundlePlatform(): string | undefined {
	const arch = process.arch === "x64" ? "x64" : process.arch === "arm64" ? "arm64" : undefined;
	if (!arch) return undefined;
	if (process.platform === "darwin" || process.platform === "linux") {
		return `${process.platform}-${arch}`;
	}
	return undefined;
}

export function getManifestUrl(): string {
	return process.env.LINGCODE_UPDATE_MANIFEST_URL?.trim() || DEFAULT_MANIFEST_URL;
}

/** False when no manifest URL is configured, which is the public build's default. */
export function isBundleUpdateConfigured(): boolean {
	return getManifestUrl().length > 0;
}

/** install.json lives next to the agent config dir (its parent), not inside it. */
function installStatePath(): string {
	return join(dirname(getAgentDir()), "install.json");
}

/** Version directories are always `<root>/lingcode-<buildId>`; never build this path ad hoc. */
function bundleDir(root: string, buildId: string): string {
	return join(root, `lingcode-${buildId}`);
}

function splitBuildId(id: string): [string, string] {
	const plus = id.indexOf("+");
	return plus === -1 ? [id, ""] : [id.slice(0, plus), id.slice(plus + 1)];
}

/**
 * Order two build ids of the form `<semver>+<stamp>.<sha>`.
 * When both sides parse as full semver (build metadata included) this is exactly
 * semver's build-aware ordering, so numeric metadata compares numerically.
 * Builds whose version itself carries build metadata (e.g. "0.85.0+b1+<stamp>")
 * are not valid semver as a whole; for those, order by version first, then by
 * the meta string, never truncating at the second "+".
 */
export function compareBuildIds(left: string, right: string): number {
	const a = left.trim();
	const b = right.trim();
	if (a === b) {
		return 0;
	}
	if (valid(a) && valid(b)) {
		return compareBuild(a, b);
	}
	const [aVersion, aMeta] = splitBuildId(a);
	const [bVersion, bMeta] = splitBuildId(b);
	const versionOrder = comparePackageVersions(aVersion, bVersion);
	if (versionOrder === undefined) {
		return a < b ? -1 : 1;
	}
	if (versionOrder !== 0) {
		return versionOrder;
	}
	return aMeta === bMeta ? 0 : aMeta < bMeta ? -1 : 1;
}

export function readInstallState(): BundleInstallState | undefined {
	if (!isBunBinary) {
		return undefined;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(installStatePath(), "utf-8"));
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== "object") {
		return undefined;
	}
	const state = parsed as Partial<BundleInstallState>;
	if (
		state.channel !== "bundle" ||
		typeof state.root !== "string" ||
		typeof state.buildId !== "string" ||
		!isValidBuildId(state.buildId)
	) {
		return undefined;
	}
	// The state file outlives reinstalls; only trust it when this executable lives in the recorded root.
	const installDir = resolve(bundleDir(state.root, state.buildId));
	try {
		const executableDir = resolve(dirname(process.execPath));
		if (executableDir !== installDir && !executableDir.startsWith(`${installDir}${sep}`)) {
			return undefined;
		}
	} catch {
		return undefined;
	}
	// Every build id here ends up in a path (`bundleDir`) or a rollback target, so
	// all of them go through the same validator — previousBuildId included.
	return {
		channel: "bundle",
		root: state.root,
		buildId: state.buildId,
		...(typeof state.previousBuildId === "string" && isValidBuildId(state.previousBuildId)
			? { previousBuildId: state.previousBuildId }
			: {}),
		// binDir is handed to the bundle's install step (mkdir/ln); only trust an absolute path.
		...(typeof state.binDir === "string" && isAbsolute(state.binDir) ? { binDir: state.binDir } : {}),
		...(typeof state.installedAt === "string" && state.installedAt ? { installedAt: state.installedAt } : {}),
	};
}

/**
 * Read the recorded build ids without the executable-containment check that
 * `readInstallState` applies. Used right after the install step rewrites install.json,
 * where the running executable still lives in the *previous* build directory
 * and the containment check would therefore reject the file.
 */
function readRecordedBuildIds(): string[] {
	try {
		const parsed = JSON.parse(readFileSync(installStatePath(), "utf-8")) as Partial<BundleInstallState>;
		return [parsed?.buildId, parsed?.previousBuildId].filter(
			(id): id is string => typeof id === "string" && isValidBuildId(id),
		);
	} catch {
		return [];
	}
}

/** Current build id: from build.json in a bundle, otherwise the package version. */
export function getCurrentBuildId(): string {
	return getBuildInfo()?.buildId ?? VERSION;
}

export function readBuildInfoFromDir(dir: string): BuildInfo | undefined {
	try {
		return parseBuildInfoPayload(JSON.parse(readFileSync(join(dir, "build.json"), "utf-8")));
	} catch {
		// Old bundles have no build.json.
		return undefined;
	}
}

function isBundleManifestPlatform(value: unknown): value is BundleManifestPlatform {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Partial<BundleManifestPlatform>;
	return (
		typeof candidate.buildId === "string" &&
		!!candidate.buildId.trim() &&
		typeof candidate.url === "string" &&
		!!candidate.url.trim() &&
		typeof candidate.sha256 === "string" &&
		!!candidate.sha256.trim()
	);
}

/** Parse and validate a manifest payload. Throws on shapes we cannot act on. */
export function parseBundleManifest(payload: unknown): BundleManifest {
	if (!payload || typeof payload !== "object") {
		throw new Error("manifest is not a JSON object");
	}
	const candidate = payload as BundleManifest;
	const platforms: Record<string, BundleManifestPlatform> = {};
	for (const [platform, value] of Object.entries(candidate.platforms ?? {})) {
		if (!isBundleManifestPlatform(value)) {
			continue;
		}
		const buildId = value.buildId.trim();
		if (!isValidBuildId(buildId)) {
			throw new Error(`manifest entry for ${platform} has a malformed build id: ${value.buildId}`);
		}
		const sha256 = value.sha256.trim().toLowerCase();
		if (!/^[0-9a-f]{64}$/.test(sha256)) {
			throw new Error(`manifest entry for ${platform} has a malformed sha256: ${value.sha256}`);
		}
		platforms[platform] = {
			buildId,
			url: value.url.trim(),
			sha256,
			...(typeof value.size === "number" ? { size: value.size } : {}),
			...(typeof value.buildTime === "string" ? { buildTime: value.buildTime } : {}),
		};
	}
	if (Object.keys(platforms).length === 0) {
		throw new Error("manifest has no usable platform entries");
	}
	return {
		...(typeof candidate.schema === "number" ? { schema: candidate.schema } : {}),
		...(typeof candidate.channel === "string" ? { channel: candidate.channel } : {}),
		...(typeof candidate.notes === "string" ? { notes: candidate.notes } : {}),
		...(candidate.deprecated === true ? { deprecated: true } : {}),
		...(typeof candidate.migrateTo === "string" && candidate.migrateTo ? { migrateTo: candidate.migrateTo } : {}),
		platforms,
	};
}

export async function fetchBundleManifest(options: { timeoutMs?: number } = {}): Promise<BundleManifest> {
	if (isTruthyEnvFlag(process.env.PI_OFFLINE)) {
		throw new Error("offline mode is enabled");
	}
	if (!isBundleUpdateConfigured()) {
		throw new Error("no update endpoint is configured");
	}
	const response = await fetchWithRetry(
		getManifestUrl(),
		{
			headers: {
				"user-agent": getPiUserAgent(getCurrentBuildId()),
				accept: "application/json",
				"cache-control": "no-cache",
			},
		},
		{
			timeoutMs: options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS,
			maxRetries: 1,
		},
	);
	if (!response.ok) {
		throw new Error(`manifest request failed with HTTP ${response.status}`);
	}
	return parseBundleManifest(await response.json());
}

export async function checkBundleUpdate(options: { timeoutMs?: number } = {}): Promise<BundleCheckResult | undefined> {
	if (!isBundleUpdateConfigured()) {
		return undefined;
	}
	const state = readInstallState();
	if (!state) {
		return undefined;
	}
	const platform = getBundlePlatform();
	if (!platform) {
		return undefined;
	}
	const manifest = await fetchBundleManifest(options);
	const latest = manifest.platforms?.[platform];
	if (!latest) {
		return undefined;
	}
	return {
		current: state.buildId,
		latest,
		platform,
		manifest,
		upToDate: compareBuildIds(latest.buildId, state.buildId) <= 0,
	};
}

function formatSize(bytes: number | undefined): string {
	if (!bytes || bytes <= 0) return "";
	const mb = bytes / (1024 * 1024);
	return `${mb >= 10 ? mb.toFixed(0) : mb.toFixed(1)} MB`;
}

function describePlatform(entry: BundleManifestPlatform): string {
	const size = formatSize(entry.size);
	return [entry.buildId, size].filter(Boolean).join(", ");
}

export function printBundleCheckResult(result: BundleCheckResult): void {
	const lines = [
		`current: ${result.current} (${result.platform})`,
		`latest:  ${describePlatform(result.latest)}`,
		result.upToDate ? "already up to date" : `update available: run ${APP_NAME} update`,
	];
	console.log(lines.join("\n"));
	if (result.manifest.notes?.trim()) {
		console.log();
		console.log(result.manifest.notes.trim());
	}
}

async function downloadArchive(
	url: string,
	destination: string,
	expectedSha256: string,
	timeoutMs: number,
): Promise<number> {
	const response = await fetchWithRetry(
		url,
		{
			headers: { "user-agent": getPiUserAgent(getCurrentBuildId()), "cache-control": "no-cache" },
		},
		{ timeoutMs, maxRetries: 1 },
	);
	if (!response.ok) {
		throw new Error(`download failed with HTTP ${response.status}`);
	}
	const data = Buffer.from(await response.arrayBuffer());
	const actual = createHash("sha256").update(data).digest("hex");
	if (actual !== expectedSha256.toLowerCase()) {
		throw new Error(
			`checksum mismatch: expected ${expectedSha256}, got ${actual}. The CDN may be serving a stale object.`,
		);
	}
	writeFileSync(destination, data, { mode: 0o644 });
	return data.length;
}

function extractArchive(archive: string, destination: string): string {
	mkdirSync(destination, { recursive: true });
	const result = spawnProcessSync("tar", ["-xzf", archive, "-C", destination], {
		encoding: "utf-8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (result.status !== 0) {
		throw new Error(`tar failed: ${result.stderr?.trim() || `exit ${result.status}`}`);
	}
	const root = join(destination, "lingcode");
	if (!existsSync(root)) {
		throw new Error("bundle archive does not contain a lingcode/ directory");
	}
	return root;
}

function runSetupScript(dir: string, previousBuildId: string, binDir?: string): void {
	const env: NodeJS.ProcessEnv = { ...process.env, LINGCODE_UPDATE_PREVIOUS_BUILD_ID: previousBuildId };
	if (binDir) {
		// Keep the existing PATH entry; otherwise the install step may pick a different
		// lingcode earlier in PATH and leave a stale link behind.
		env.LINGCODE_INTERNAL_BIN_DIR = binDir;
	}
	const result = spawnProcessSync("sh", [join(dir, "setup.sh")], {
		encoding: "utf-8",
		stdio: "inherit",
		env,
	});
	if (result.status !== 0) {
		throw new Error(`setup.sh exited with status ${result.status ?? "unknown"}`);
	}
}

/**
 * Keep exactly the named builds (current install plus its rollback target) and
 * drop every other version directory. Identity decides, not directory mtime:
 * mtime is the archive build time, which says nothing about install order, and
 * rollback resolves by previousBuildId, so a rollback target must never be
 * evicted by a stale-but-newer sibling.
 */
export function pruneOldVersions(root: string, keepBuildIds: readonly string[]): string[] {
	let entries: { name: string; path: string }[];
	try {
		entries = readdirSync(root, { withFileTypes: true })
			.filter(
				(entry) =>
					entry.isDirectory() && entry.name.startsWith("lingcode-") && !entry.name.startsWith("lingcode-legacy-"),
			)
			.map((entry) => ({ name: entry.name, path: join(root, entry.name) }));
	} catch {
		return [];
	}
	const keepNames = new Set(keepBuildIds.map((buildId) => `lingcode-${buildId}`));
	const removed: string[] = [];
	for (const entry of entries) {
		if (keepNames.has(entry.name)) continue;
		rmSync(entry.path, { recursive: true, force: true });
		removed.push(entry.path);
	}
	return removed;
}

function reinstallationHint(): string {
	return [
		`This ${APP_NAME} build was not installed as an updateable bundle, so it cannot update itself.`,
		`Install a newer release instead.`,
	].join("\n");
}

function requireInstallState(): BundleInstallState {
	const state = readInstallState();
	if (state) {
		return state;
	}
	if (existsSync(installStatePath())) {
		throw new Error(
			[
				`install.json exists but does not match this executable (${installStatePath()}).`,
				`An interrupted update or a moved install directory leaves it stale.`,
				`Re-run the bundle's setup.sh to repair, then retry ${APP_NAME} update.`,
			].join("\n"),
		);
	}
	throw new Error(reinstallationHint());
}

/** Drop staging directories left behind by a killed update. */
function removeStaleStagingDirs(root: string): void {
	try {
		for (const entry of readdirSync(root, { withFileTypes: true })) {
			if (!entry.isDirectory() || !entry.name.startsWith(".lingcode-update-")) continue;
			const path = join(root, entry.name);
			try {
				if (Date.now() - statSync(path).mtimeMs > 60 * 60 * 1000) {
					rmSync(path, { recursive: true, force: true });
				}
			} catch {
				// Best-effort cleanup.
			}
		}
	} catch {
		// Root is unreadable; the update itself will report a useful error.
	}
}

export async function runBundleUpdate(options: BundleUpdateOptions = {}): Promise<BundleUpdateResult> {
	if (!isBundleUpdateConfigured()) {
		throw new Error(`This ${APP_NAME} build has no update endpoint. Install a newer release instead.`);
	}
	const state = requireInstallState();
	if (!getBundlePlatform()) {
		throw new Error(`No bundle builds are published for ${process.platform}/${process.arch}.`);
	}

	const result = await checkBundleUpdate();
	if (!result) {
		throw new Error(`No bundle is published for platform ${getBundlePlatform()}.`);
	}

	if (result.upToDate && !options.force) {
		printBundleCheckResult(result);
		return { status: "up-to-date", current: state.buildId, latest: result.latest };
	}
	if (options.check) {
		printBundleCheckResult(result);
		return { status: "checked", current: state.buildId, latest: result.latest };
	}

	if (result.manifest.deprecated && result.manifest.migrateTo) {
		console.log(`This channel is deprecated. Migrate with: ${result.manifest.migrateTo}`);
	}

	removeStaleStagingDirs(state.root);
	const staging = join(state.root, `.lingcode-update-${process.pid}-${Date.now()}`);
	try {
		mkdirSync(staging, { recursive: true });
		const archive = join(staging, "bundle.tar.gz");
		console.log(`Downloading ${describePlatform(result.latest)}...`);
		await downloadArchive(result.latest.url, archive, result.latest.sha256, DEFAULT_DOWNLOAD_TIMEOUT_MS);

		const extracted = extractArchive(archive, join(staging, "extract"));
		const info = readBuildInfoFromDir(extracted);
		if (!info) {
			throw new Error("downloaded bundle has no build.json");
		}
		if (info.buildId !== result.latest.buildId) {
			throw new Error(
				`downloaded bundle build id mismatch: expected ${result.latest.buildId}, got ${info.buildId}. ` +
					"The CDN is probably serving a stale archive; retry in a few minutes.",
			);
		}

		// A same-build reinstall (update --force, or re-updating a rolled-back
		// build) displaces the existing directory instead of deleting it, so a
		// mid-update kill never leaves $ROOT/lingcode dangling onto nothing —
		// and a failed setup restores the previous content of the directory.
		const target = bundleDir(state.root, info.buildId);
		const displaced = existsSync(target) ? join(staging, "displaced") : undefined;
		if (displaced) {
			renameSync(target, displaced);
		}
		try {
			renameSync(extracted, target);
		} catch (error: unknown) {
			if (displaced) {
				try {
					renameSync(displaced, target);
				} catch {
					// Restoring is best-effort; the error below is the real failure.
				}
			}
			throw error;
		}
		console.log(`Installing ${info.buildId}...`);
		try {
			runSetupScript(target, state.buildId, state.binDir);
		} catch (error: unknown) {
			if (displaced) {
				rmSync(target, { recursive: true, force: true });
				try {
					renameSync(displaced, target);
				} catch {
					// Best-effort restore.
				}
			}
			throw error;
		}
		if (displaced) {
			rmSync(displaced, { recursive: true, force: true });
		}
		// Keep the new build plus the rollback target; identity decides. The
		// target is read back from install.json rather than derived from `state`,
		// because a same-build reinstall keeps the already recorded target,
		// and `state.buildId` alone would prune that directory away.
		const removed = pruneOldVersions(state.root, [info.buildId, state.buildId, ...readRecordedBuildIds()]);
		for (const path of removed) {
			console.log(`Removed old build ${path}`);
		}
		console.log(`Updated ${APP_NAME} from ${state.buildId} to ${info.buildId}. Restart ${APP_NAME} to use it.`);
		return { status: "updated", current: info.buildId, latest: result.latest };
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

export function rollbackBundle(): BundleUpdateResult {
	const state = requireInstallState();
	const previous = state.previousBuildId;
	if (!previous) {
		throw new Error("No previous build is recorded; nothing to roll back to.");
	}
	const target = bundleDir(state.root, previous);
	if (!existsSync(join(target, "setup.sh"))) {
		throw new Error(`Previous build directory is missing: ${target}`);
	}
	console.log(`Rolling back ${APP_NAME} from ${state.buildId} to ${previous}...`);
	runSetupScript(target, state.buildId, state.binDir);
	markBuildDismissed(state.buildId);
	console.log(`Rolled back to ${previous}. Restart ${APP_NAME} to use it.`);
	return { status: "rolled-back", current: previous };
}

// =============================================================================
// Startup check (24h cache, silent failures)
// =============================================================================

interface UpdateCheckCache {
	checkedAt?: number;
	latestBuildId?: string;
	notes?: string;
	/** Quietly rolled-back build: keep the startup notice from pushing it again. */
	dismissedBuildId?: string;
}

function readUpdateCheckCache(): UpdateCheckCache | undefined {
	try {
		const parsed = JSON.parse(readFileSync(getUpdateCheckPath(), "utf-8")) as UpdateCheckCache;
		return parsed && typeof parsed === "object" ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function writeUpdateCheckCache(cache: UpdateCheckCache): void {
	try {
		mkdirSync(dirname(getUpdateCheckPath()), { recursive: true });
		writeFileSync(getUpdateCheckPath(), `${JSON.stringify(cache, null, 2)}\n`);
	} catch {
		// Update checks are best-effort.
	}
}

/** A rollback is a deliberate pin: stop suggesting the build the user left. */
function markBuildDismissed(buildId: string): void {
	const cache = readUpdateCheckCache() ?? {};
	writeUpdateCheckCache({ ...cache, checkedAt: Date.now(), dismissedBuildId: buildId });
}

/**
 * Decide whether a cached "latest" build deserves a startup notice. Suppressed
 * when it is the build the user rolled back from (or anything not newer than it).
 */
export function noticeForCurrentBuild(
	cache: UpdateCheckCache,
	currentBuildId: string,
): { buildId: string; notes?: string } | undefined {
	if (!cache.latestBuildId) {
		return undefined;
	}
	if (cache.dismissedBuildId && compareBuildIds(cache.latestBuildId, cache.dismissedBuildId) <= 0) {
		return undefined;
	}
	if (compareBuildIds(cache.latestBuildId, currentBuildId) <= 0) {
		return undefined;
	}
	return { buildId: cache.latestBuildId, ...(cache.notes ? { notes: cache.notes } : {}) };
}

/**
 * Startup notification for bundle installs. Never throws; at most one manifest request
 * per 24h, and failures are cached like successes so offline machines do not retry every launch.
 */
export async function checkForBundleUpdateOnStartup(): Promise<{ buildId: string; notes?: string } | undefined> {
	if (!isBunBinary || isTruthyEnvFlag(process.env.PI_OFFLINE) || isTruthyEnvFlag(process.env.PI_SKIP_VERSION_CHECK)) {
		return undefined;
	}
	const state = readInstallState();
	if (!state) {
		return undefined;
	}
	const cache = readUpdateCheckCache();
	if (cache && typeof cache.checkedAt === "number" && Date.now() - cache.checkedAt < UPDATE_CHECK_CACHE_MS) {
		return noticeForCurrentBuild(cache, state.buildId);
	}
	try {
		const result = await checkBundleUpdate({ timeoutMs: STARTUP_CHECK_TIMEOUT_MS });
		const next: UpdateCheckCache = {
			checkedAt: Date.now(),
			...(cache?.dismissedBuildId ? { dismissedBuildId: cache.dismissedBuildId } : {}),
			...(result && !result.upToDate
				? {
						latestBuildId: result.latest.buildId,
						...(result.manifest.notes ? { notes: result.manifest.notes } : {}),
					}
				: {}),
		};
		writeUpdateCheckCache(next);
		return noticeForCurrentBuild(next, state.buildId);
	} catch {
		writeUpdateCheckCache({ ...(cache ?? {}), checkedAt: Date.now() });
		return undefined;
	}
}
