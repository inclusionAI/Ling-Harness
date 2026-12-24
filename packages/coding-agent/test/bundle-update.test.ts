import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	checkBundleUpdate,
	compareBuildIds,
	DEFAULT_MANIFEST_URL,
	getBundlePlatform,
	getManifestUrl,
	isBundleUpdateConfigured,
	noticeForCurrentBuild,
	parseBundleManifest,
	pruneOldVersions,
	readBuildInfoFromDir,
} from "../src/core/bundle-update.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "lingcode-bundle-test-"));
	tempDirs.push(dir);
	return dir;
}

function makeBuildDir(root: string, name: string, epochSeconds: number): string {
	const path = join(root, name);
	mkdirSync(path);
	writeFileSync(join(path, "marker"), name);
	// Distinct mtimes emulate archive build time, which is what a naive
	// implementation would sort by.
	utimesSync(path, epochSeconds, epochSeconds);
	return path;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { force: true, recursive: true });
	}
});

describe("compareBuildIds", () => {
	it("orders by version before build metadata", () => {
		expect(compareBuildIds("0.84.3+20261022T000000Z.aaaa", "0.84.2+20991231T000000Z.ffff")).toBeGreaterThan(0);
	});

	it("orders same-version builds by build metadata", () => {
		expect(compareBuildIds("0.84.2+20261022T000000Z.aaaa", "0.84.2+20261020T000000Z.ffff")).toBeGreaterThan(0);
		expect(compareBuildIds("0.84.2+20261020T000000Z.ffff", "0.84.2+20261022T000000Z.aaaa")).toBeLessThan(0);
	});

	it("treats identical ids as equal", () => {
		expect(compareBuildIds("0.84.2+20261020T100901Z.f63f4cc", "0.84.2+20261020T100901Z.f63f4cc")).toBe(0);
	});

	it("falls back to string comparison for non-semver versions", () => {
		expect(compareBuildIds("local-a", "local-b")).toBeLessThan(0);
		expect(compareBuildIds("local-b", "local-a")).toBeGreaterThan(0);
	});

	it("does not truncate at a second '+' when the version carries build metadata", () => {
		// A split("+", 2) truncation compares both as "+b1" and freezes the channel.
		const older = "0.85.0+b1+20260101T000000Z.aaaa";
		const newer = "0.85.0+b1+20260201T000000Z.bbbb";
		expect(compareBuildIds(newer, older)).toBeGreaterThan(0);
		expect(compareBuildIds(older, newer)).toBeLessThan(0);
	});

	it("orders numeric build metadata numerically", () => {
		expect(compareBuildIds("0.84.2+1.10", "0.84.2+1.2")).toBeGreaterThan(0);
	});
});

describe("parseBundleManifest", () => {
	it("keeps usable platform entries and drops incomplete ones", () => {
		const manifest = parseBundleManifest({
			schema: 1,
			channel: "internal",
			notes: "hello",
			platforms: {
				"darwin-arm64": {
					buildId: "0.84.3+20261022T000000Z.aaaa",
					url: "https://example.com/a.tar.gz",
					sha256: "A".repeat(64),
					size: 12,
					buildTime: "2026-10-22T00:00:00Z",
				},
				"linux-x64": { buildId: "", url: "", sha256: "" },
			},
		});
		expect(manifest.platforms).toEqual({
			"darwin-arm64": {
				buildId: "0.84.3+20261022T000000Z.aaaa",
				url: "https://example.com/a.tar.gz",
				sha256: "a".repeat(64),
				size: 12,
				buildTime: "2026-10-22T00:00:00Z",
			},
		});
		expect(manifest.notes).toBe("hello");
	});

	it("rejects platform entries with a path-unsafe build id", () => {
		expect(() =>
			parseBundleManifest({
				platforms: {
					"darwin-arm64": {
						buildId: "0.1.0+../escape",
						url: "https://example.com/a.tar.gz",
						sha256: "0".repeat(64),
					},
				},
			}),
		).toThrow(/malformed build id/);
	});

	it("rejects malformed sha256 digests", () => {
		expect(() =>
			parseBundleManifest({
				platforms: {
					"darwin-arm64": {
						buildId: "0.1.0+a",
						url: "https://example.com/a.tar.gz",
						sha256: "not-a-digest",
					},
				},
			}),
		).toThrow(/malformed sha256/);
	});

	it("rejects manifests without a usable platform", () => {
		expect(() => parseBundleManifest({ platforms: {} })).toThrow(/no usable platform/);
		expect(() => parseBundleManifest(null)).toThrow(/not a JSON object/);
	});
});

describe("readBuildInfoFromDir", () => {
	it("reads build.json", () => {
		const dir = makeTempDir();
		writeFileSync(
			join(dir, "build.json"),
			JSON.stringify({ version: "0.84.2", buildId: "0.84.2+20261020T100901Z.f63f4cc" }),
		);
		expect(readBuildInfoFromDir(dir)).toEqual({
			version: "0.84.2",
			buildId: "0.84.2+20261020T100901Z.f63f4cc",
		});
	});

	it("returns undefined for old bundles", () => {
		expect(readBuildInfoFromDir(makeTempDir())).toBeUndefined();
	});

	it("returns undefined when the build id is not path-safe", () => {
		const dir = makeTempDir();
		writeFileSync(join(dir, "build.json"), JSON.stringify({ version: "0.2.0", buildId: "0.2.0/bad" }));
		expect(readBuildInfoFromDir(dir)).toBeUndefined();
	});
});

describe("pruneOldVersions", () => {
	it("keeps the named builds and removes the rest by identity", () => {
		const root = makeTempDir();
		const older = makeBuildDir(root, "lingcode-a", 1_700_000_180);
		makeBuildDir(root, "lingcode-b", 1_700_000_060);
		makeBuildDir(root, "lingcode-c", 1_700_000_120);
		const removed = pruneOldVersions(root, ["c", "b"]);
		expect(removed).toEqual([older]);
	});

	it("never removes a rollback target just because a sibling is newer by mtime", () => {
		// Regression for the install → update → rollback → update sequence: B installed, update C, rollback B,
		// update D. Directory mtime is the archive build time, so C — no longer
		// reachable by any recorded build id — is the newest in the root while B
		// is the live rollback target.
		const root = makeTempDir();
		makeBuildDir(root, "lingcode-b", 1_700_000_060);
		const orphan = makeBuildDir(root, "lingcode-c", 1_700_000_900);
		makeBuildDir(root, "lingcode-d", 1_700_000_300);
		const removed = pruneOldVersions(root, ["d", "b"]);
		expect(removed).toEqual([orphan]);
	});
});

describe("noticeForCurrentBuild", () => {
	it("notices a cached newer build", () => {
		expect(
			noticeForCurrentBuild({ latestBuildId: "0.84.3+20261022T000000Z.b" }, "0.84.2+20261020T000000Z.a"),
		).toEqual({
			buildId: "0.84.3+20261022T000000Z.b",
		});
	});

	it("stays silent when the current build is the latest", () => {
		expect(noticeForCurrentBuild({ latestBuildId: "0.84.2+a" }, "0.84.2+a")).toBeUndefined();
	});

	it("suppresses the build the user rolled back to", () => {
		const cache = {
			latestBuildId: "0.84.3+20261022T000000Z.b",
			dismissedBuildId: "0.84.3+20261022T000000Z.b",
		};
		expect(noticeForCurrentBuild(cache, "0.84.2+20261020T000000Z.a")).toBeUndefined();
	});

	it("notifies about builds newer than the dismissed one", () => {
		const cache = {
			latestBuildId: "0.85.0+20261101T000000Z.d",
			dismissedBuildId: "0.84.3+20261022T000000Z.b",
		};
		expect(noticeForCurrentBuild(cache, "0.84.2+20261020T000000Z.a")).toEqual({
			buildId: "0.85.0+20261101T000000Z.d",
		});
	});

	it("carries release notes", () => {
		expect(noticeForCurrentBuild({ latestBuildId: "0.84.3+b", notes: "hello" }, "0.84.2+a")).toEqual({
			buildId: "0.84.3+b",
			notes: "hello",
		});
	});
});

describe("getBundlePlatform", () => {
	it("maps supported hosts", () => {
		if (process.platform === "darwin" || process.platform === "linux") {
			expect(getBundlePlatform()).toBe(`${process.platform}-${process.arch === "x64" ? "x64" : "arm64"}`);
		}
	});
});

describe("bundle update endpoint", () => {
	it("is inert until a manifest URL is supplied", async () => {
		const saved = process.env.LINGCODE_UPDATE_MANIFEST_URL;
		try {
			delete process.env.LINGCODE_UPDATE_MANIFEST_URL;
			expect(DEFAULT_MANIFEST_URL).toBe("");
			expect(isBundleUpdateConfigured()).toBe(false);
			// Returns before touching install state or the network.
			await expect(checkBundleUpdate()).resolves.toBeUndefined();

			process.env.LINGCODE_UPDATE_MANIFEST_URL = "https://example.invalid/manifest.json";
			expect(getManifestUrl()).toBe("https://example.invalid/manifest.json");
			expect(isBundleUpdateConfigured()).toBe(true);
		} finally {
			if (saved === undefined) delete process.env.LINGCODE_UPDATE_MANIFEST_URL;
			else process.env.LINGCODE_UPDATE_MANIFEST_URL = saved;
		}
	});
});
