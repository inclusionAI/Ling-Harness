import { compare, valid } from "semver";
import { isTruthyEnvFlag } from "./env-flag.ts";
import { fetchWithRetry } from "./management-http.ts";
import { getPiUserAgent } from "./pi-user-agent.ts";

/**
 * Release-lookup endpoint.
 *
 * No endpoint is configured in this build, so version checks and
 * `lingcode update --self` report that there is no update source rather than
 * contacting an upstream service. Point `LINGCODE_VERSION_CHECK_URL` at a
 * release source to enable them.
 */
const DEFAULT_VERSION_CHECK_TIMEOUT_MS = 10000;

/** Read per call, not at module load, so callers can configure it at runtime. */
function getLatestVersionUrl(): string | undefined {
	return process.env.LINGCODE_VERSION_CHECK_URL?.trim() || undefined;
}

/** Only http(s) targets are accepted for values rendered as terminal hyperlinks. */
function isHttpUrl(value: unknown): value is string {
	if (typeof value !== "string" || !value.trim()) return false;
	try {
		const { protocol } = new URL(value.trim());
		return protocol === "http:" || protocol === "https:";
	} catch {
		return false;
	}
}

export interface LatestPiRelease {
	version: string;
	packageName?: string;
	note?: string;
	changelogUrl?: string;
}

/**
 * Why a release lookup produced no release. `undefined` from
 * `getLatestPiRelease` covers all of these, so callers that explain the failure
 * to the user need the reason instead of guessing.
 */
export type LatestReleaseLookup =
	| { status: "ok"; release: LatestPiRelease }
	| { status: "offline" }
	| { status: "unconfigured" }
	| { status: "unreachable"; detail: string }
	| { status: "invalid"; detail: string };

/** Include useful errno details hidden behind Node's generic "fetch failed" error. */
export function formatVersionCheckError(error: unknown): string {
	const rootMessage = error instanceof Error && error.message ? error.message : String(error);
	const cause = error instanceof Error ? error.cause : undefined;
	const causes = cause instanceof AggregateError ? cause.errors : cause === undefined ? [] : [cause];
	const codes = causes
		.map((value) =>
			typeof value === "object" && value !== null && "code" in value && typeof value.code === "string"
				? value.code
				: undefined,
		)
		.filter((code): code is string => code !== undefined);

	if (codes.length > 0) return `${rootMessage} (${[...new Set(codes)].join(", ")})`;
	const causeMessage = causes.find(
		(value): value is Error => value instanceof Error && Boolean(value.message),
	)?.message;
	return causeMessage ? `${rootMessage} (cause: ${causeMessage})` : rootMessage;
}

export function comparePackageVersions(leftVersion: string, rightVersion: string): number | undefined {
	const left = valid(leftVersion.trim());
	const right = valid(rightVersion.trim());
	if (!left || !right) {
		return undefined;
	}
	return compare(left, right);
}

export function isNewerPackageVersion(candidateVersion: string, currentVersion: string): boolean {
	const comparison = comparePackageVersions(candidateVersion, currentVersion);
	if (comparison !== undefined) {
		return comparison > 0;
	}
	return candidateVersion.trim() !== currentVersion.trim();
}

export async function getLatestPiReleaseResult(
	currentVersion: string,
	options: { timeoutMs?: number; retry?: boolean } = {},
): Promise<LatestReleaseLookup> {
	if (isTruthyEnvFlag(process.env.PI_OFFLINE)) return { status: "offline" };
	const endpoint = getLatestVersionUrl();
	if (!endpoint) return { status: "unconfigured" };

	const response = await fetchWithRetry(
		endpoint,
		{
			headers: {
				"User-Agent": getPiUserAgent(currentVersion),
				accept: "application/json",
			},
		},
		{
			maxRetries: options.retry ? 2 : 0,
			timeoutMs: options.timeoutMs ?? DEFAULT_VERSION_CHECK_TIMEOUT_MS,
		},
	);
	if (!response.ok) return { status: "unreachable", detail: `the endpoint answered HTTP ${response.status}` };

	let data: {
		packageName?: unknown;
		version?: unknown;
		note?: unknown;
		changelogUrl?: unknown;
	};
	try {
		data = (await response.json()) as typeof data;
	} catch {
		return { status: "invalid", detail: "the endpoint returned malformed JSON" };
	}
	if (typeof data.version !== "string" || !data.version.trim()) {
		return { status: "invalid", detail: "the response carried no version string" };
	}
	const packageName =
		typeof data.packageName === "string" && data.packageName.trim() ? data.packageName.trim() : undefined;
	const note = typeof data.note === "string" && data.note.trim() ? data.note.trim() : undefined;
	// Rendered as a terminal hyperlink, so only http(s) targets are accepted.
	const changelogUrl = isHttpUrl(data.changelogUrl) ? data.changelogUrl.trim() : undefined;
	return {
		status: "ok",
		release: {
			version: data.version.trim(),
			packageName,
			...(note ? { note } : {}),
			...(changelogUrl ? { changelogUrl } : {}),
		},
	};
}

export async function getLatestPiRelease(
	currentVersion: string,
	options: { timeoutMs?: number; retry?: boolean } = {},
): Promise<LatestPiRelease | undefined> {
	const result = await getLatestPiReleaseResult(currentVersion, options);
	return result.status === "ok" ? result.release : undefined;
}

export async function getLatestPiVersion(
	currentVersion: string,
	options: { timeoutMs?: number; retry?: boolean } = {},
): Promise<string | undefined> {
	return (await getLatestPiRelease(currentVersion, options))?.version;
}

export async function checkForNewPiVersion(currentVersion: string): Promise<LatestPiRelease | undefined> {
	if (process.env.PI_SKIP_VERSION_CHECK) return undefined;

	try {
		const latestRelease = await getLatestPiRelease(currentVersion);
		if (latestRelease && isNewerPackageVersion(latestRelease.version, currentVersion)) {
			return latestRelease;
		}
		return undefined;
	} catch {
		return undefined;
	}
}
