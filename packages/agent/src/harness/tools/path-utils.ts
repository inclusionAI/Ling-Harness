import type { ExecutionEnv } from "../types.ts";
import { getOrThrow } from "../types.ts";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const NARROW_NO_BREAK_SPACE = "\u202F";

/**
 * File-path arg keys models send, in canonical preference order. The model-facing schema only
 * declares `file_path`; the rest are tolerated as aliases and coerced before validation.
 * `filePath`/`file` are accepted for compatibility with callers using camelCase keys; `path` is the legacy key.
 */
export const FILE_PATH_ALIASES = ["file_path", "filePath", "file", "path"] as const;

/** First present file-path alias value, or undefined. */
export function resolveFilePathAlias(args: Record<string, unknown> | null | undefined): string | undefined {
	if (!args) return undefined;
	for (const key of FILE_PATH_ALIASES) {
		const value = args[key];
		if (typeof value === "string") return value;
	}
	return undefined;
}

/**
 * Coerce any file-path alias to the canonical `file_path` and drop the alias keys. Used by
 * Read/Write prepareArguments so the schema can stay minimal while all alias keys are accepted.
 */
export function normalizeFilePathArg<T extends Record<string, unknown>>(args: T): T {
	const filePath = resolveFilePathAlias(args);
	if (filePath === undefined) return args;
	const aliasSet = new Set<string>(FILE_PATH_ALIASES);
	const stripped: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(args)) {
		if (!aliasSet.has(key)) stripped[key] = value;
	}
	stripped.file_path = filePath;
	return stripped as T;
}

function normalizeToolPath(path: string): string {
	const normalized = path.replace(UNICODE_SPACES, " ");
	return normalized.startsWith("@") ? normalized.slice(1) : normalized;
}

export async function resolveToolPath(env: ExecutionEnv, path: string, signal?: AbortSignal): Promise<string> {
	return getOrThrow(await env.absolutePath(normalizeToolPath(path), signal));
}

export async function resolveReadToolPath(env: ExecutionEnv, path: string, signal?: AbortSignal): Promise<string> {
	const resolved = await resolveToolPath(env, path, signal);
	const variants = [
		resolved,
		resolved.replace(/ (AM|PM)\./gi, `${NARROW_NO_BREAK_SPACE}$1.`),
		resolved.normalize("NFD"),
		resolved.replace(/'/g, "\u2019"),
		resolved.normalize("NFD").replace(/'/g, "\u2019"),
	];

	for (const variant of new Set(variants)) {
		if (getOrThrow(await env.exists(variant, signal))) return variant;
	}
	return resolved;
}
