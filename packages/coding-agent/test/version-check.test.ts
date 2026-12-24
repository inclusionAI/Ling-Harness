import { afterEach, describe, expect, it, vi } from "vitest";
import {
	checkForNewPiVersion,
	comparePackageVersions,
	formatVersionCheckError,
	getLatestPiRelease,
	getLatestPiReleaseResult,
	getLatestPiVersion,
	isNewerPackageVersion,
} from "../src/utils/version-check.ts";

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("version checks", () => {
	it("compares package versions", () => {
		expect(comparePackageVersions("0.70.6", "0.70.5")).toBeGreaterThan(0);
		expect(comparePackageVersions("0.70.5", "0.70.5")).toBe(0);
		expect(comparePackageVersions("0.70.4", "0.70.5")).toBeLessThan(0);
		expect(comparePackageVersions("5.0.0-beta.20", "5.0.0-beta.9")).toBeGreaterThan(0);
		expect(isNewerPackageVersion("0.70.5", "0.70.5")).toBe(false);
		expect(isNewerPackageVersion("0.70.6", "0.70.5")).toBe(true);
	});

	it("formats nested network error details", () => {
		const error = new Error("fetch failed", {
			cause: new AggregateError([
				Object.assign(new Error("connect timeout"), { code: "ETIMEDOUT" }),
				Object.assign(new Error("network unreachable"), { code: "ENETUNREACH" }),
			]),
		});

		expect(formatVersionCheckError(error)).toBe("fetch failed (ETIMEDOUT, ENETUNREACH)");
	});

	// This build ships no release endpoint, so every lookup must short-circuit.
	// The assertion is on `fetch` never being called: reaching out to a host we
	// do not own is the failure mode this guards against.
	//
	// Clear PI_OFFLINE (vitest.config.ts sets it globally) so this exercises the
	// endpoint check rather than the offline short-circuit that sits above it —
	// otherwise the test stays green even if the endpoint guard is removed.
	it("performs no lookup while no release endpoint is configured", async () => {
		const originalOffline = process.env.PI_OFFLINE;
		const originalEndpoint = process.env.LINGCODE_VERSION_CHECK_URL;
		delete process.env.PI_OFFLINE;
		delete process.env.LINGCODE_VERSION_CHECK_URL;
		try {
			const fetchMock = vi.fn();
			vi.stubGlobal("fetch", fetchMock);

			await expect(getLatestPiRelease("1.2.3")).resolves.toBeUndefined();
			await expect(getLatestPiVersion("1.2.3")).resolves.toBeUndefined();
			await expect(checkForNewPiVersion("1.2.3")).resolves.toBeUndefined();
			expect(fetchMock).not.toHaveBeenCalled();
		} finally {
			if (originalOffline === undefined) delete process.env.PI_OFFLINE;
			else process.env.PI_OFFLINE = originalOffline;
			if (originalEndpoint === undefined) delete process.env.LINGCODE_VERSION_CHECK_URL;
			else process.env.LINGCODE_VERSION_CHECK_URL = originalEndpoint;
		}
	});

	it("looks the release up once an endpoint is configured", async () => {
		const originalOffline = process.env.PI_OFFLINE;
		const originalEndpoint = process.env.LINGCODE_VERSION_CHECK_URL;
		delete process.env.PI_OFFLINE;
		process.env.LINGCODE_VERSION_CHECK_URL = "https://releases.example.test/api/latest-version";
		try {
			const fetchMock = vi.fn(async () => Response.json({ version: "1.2.4" }));
			vi.stubGlobal("fetch", fetchMock);

			await expect(getLatestPiVersion("1.2.3")).resolves.toBe("1.2.4");
			expect(fetchMock).toHaveBeenCalledWith(
				"https://releases.example.test/api/latest-version",
				expect.objectContaining({ headers: expect.objectContaining({ accept: "application/json" }) }),
			);
		} finally {
			if (originalOffline === undefined) delete process.env.PI_OFFLINE;
			else process.env.PI_OFFLINE = originalOffline;
			if (originalEndpoint === undefined) delete process.env.LINGCODE_VERSION_CHECK_URL;
			else process.env.LINGCODE_VERSION_CHECK_URL = originalEndpoint;
		}
	});

	it("carries the release note and changelog URL through the lookup", async () => {
		const originalOffline = process.env.PI_OFFLINE;
		const originalEndpoint = process.env.LINGCODE_VERSION_CHECK_URL;
		delete process.env.PI_OFFLINE;
		process.env.LINGCODE_VERSION_CHECK_URL = "https://releases.example.test/api/latest-version";
		try {
			vi.stubGlobal(
				"fetch",
				vi.fn(async () =>
					Response.json({
						version: "1.2.4",
						packageName: "@inclusionAI/lingcode",
						note: " **Read this** ",
						changelogUrl: " https://releases.example.test/changelog ",
					}),
				),
			);

			await expect(getLatestPiRelease("1.2.3")).resolves.toEqual({
				version: "1.2.4",
				packageName: "@inclusionAI/lingcode",
				note: "**Read this**",
				changelogUrl: "https://releases.example.test/changelog",
			});
		} finally {
			if (originalOffline === undefined) delete process.env.PI_OFFLINE;
			else process.env.PI_OFFLINE = originalOffline;
			if (originalEndpoint === undefined) delete process.env.LINGCODE_VERSION_CHECK_URL;
			else process.env.LINGCODE_VERSION_CHECK_URL = originalEndpoint;
		}
	});

	it("drops a changelog URL that is not an http(s) link", async () => {
		// The value ends up in a terminal hyperlink, so anything else is ignored
		// rather than rendered.
		const originalOffline = process.env.PI_OFFLINE;
		const originalEndpoint = process.env.LINGCODE_VERSION_CHECK_URL;
		delete process.env.PI_OFFLINE;
		process.env.LINGCODE_VERSION_CHECK_URL = "https://releases.example.test/api/latest-version";
		try {
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => Response.json({ version: "1.2.4", changelogUrl: "javascript:alert(1)" })),
			);

			await expect(getLatestPiRelease("1.2.3")).resolves.toEqual({ version: "1.2.4", packageName: undefined });
		} finally {
			if (originalOffline === undefined) delete process.env.PI_OFFLINE;
			else process.env.PI_OFFLINE = originalOffline;
			if (originalEndpoint === undefined) delete process.env.LINGCODE_VERSION_CHECK_URL;
			else process.env.LINGCODE_VERSION_CHECK_URL = originalEndpoint;
		}
	});

	it("reports why a lookup produced no release", async () => {
		// `getLatestPiRelease` collapses all of these to undefined; the CLI needs the
		// reason so "no endpoint configured" is not used for an outage.
		const originalOffline = process.env.PI_OFFLINE;
		const originalEndpoint = process.env.LINGCODE_VERSION_CHECK_URL;
		try {
			process.env.PI_OFFLINE = "1";
			await expect(getLatestPiReleaseResult("1.2.3")).resolves.toEqual({ status: "offline" });

			delete process.env.PI_OFFLINE;
			delete process.env.LINGCODE_VERSION_CHECK_URL;
			await expect(getLatestPiReleaseResult("1.2.3")).resolves.toEqual({ status: "unconfigured" });

			process.env.LINGCODE_VERSION_CHECK_URL = "https://releases.example.test/api/latest-version";
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => new Response("nope", { status: 503 })),
			);
			await expect(getLatestPiReleaseResult("1.2.3")).resolves.toEqual({
				status: "unreachable",
				detail: "the endpoint answered HTTP 503",
			});

			vi.stubGlobal(
				"fetch",
				vi.fn(async () => Response.json({ version: "  " })),
			);
			await expect(getLatestPiReleaseResult("1.2.3")).resolves.toEqual({
				status: "invalid",
				detail: "the response carried no version string",
			});

			vi.stubGlobal(
				"fetch",
				vi.fn(async () => new Response("{not json", { status: 200 })),
			);
			await expect(getLatestPiReleaseResult("1.2.3")).resolves.toEqual({
				status: "invalid",
				detail: "the endpoint returned malformed JSON",
			});
		} finally {
			if (originalOffline === undefined) delete process.env.PI_OFFLINE;
			else process.env.PI_OFFLINE = originalOffline;
			if (originalEndpoint === undefined) delete process.env.LINGCODE_VERSION_CHECK_URL;
			else process.env.LINGCODE_VERSION_CHECK_URL = originalEndpoint;
		}
	});
});
