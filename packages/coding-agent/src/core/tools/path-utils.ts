import { accessSync, constants } from "node:fs";
import { access, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import { normalizePath, resolvePath } from "../../utils/paths.ts";

const NARROW_NO_BREAK_SPACE = "\u202F";

function tryMacOSScreenshotPath(filePath: string): string {
	return filePath.replace(/ (AM|PM)\./gi, `${NARROW_NO_BREAK_SPACE}$1.`);
}

function tryNFDVariant(filePath: string): string {
	// macOS stores filenames in NFD (decomposed) form, try converting user input to NFD
	return filePath.normalize("NFD");
}

function tryCurlyQuoteVariant(filePath: string): string {
	// macOS uses U+2019 (right single quotation mark) in screenshot names like "Capture d'écran"
	// Users typically type U+0027 (straight apostrophe)
	return filePath.replace(/'/g, "\u2019");
}

function fileExists(filePath: string): boolean {
	try {
		accessSync(filePath, constants.F_OK);
		return true;
	} catch {
		return false;
	}
}

export async function pathExists(filePath: string): Promise<boolean> {
	try {
		await access(filePath, constants.F_OK);
		return true;
	} catch {
		return false;
	}
}

export function expandPath(filePath: string): string {
	return normalizePath(filePath, { normalizeUnicodeSpaces: true, stripAtPrefix: true });
}

/**
 * File-path arg keys callers send, in canonical preference order. The model-facing schema
 * only declares `file_path`; the rest are tolerated as aliases and coerced before validation.
 * `filePath`/`file` are accepted for compatibility with callers using camelCase keys;
 * `path` is the legacy key.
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
 * Read/Write prepareArguments (which run before schema validation) so the schema can stay
 * minimal while all alias keys are accepted at the boundary.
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

/**
 * Resolve a path relative to the given cwd.
 * Handles ~ expansion and absolute paths.
 */
export function resolveToCwd(filePath: string, cwd: string): string {
	return resolvePath(filePath, cwd, { normalizeUnicodeSpaces: true, stripAtPrefix: true });
}

export function resolveReadPath(filePath: string, cwd: string): string {
	const resolved = resolveToCwd(filePath, cwd);

	if (fileExists(resolved)) {
		return resolved;
	}

	// Try macOS AM/PM variant (narrow no-break space before AM/PM)
	const amPmVariant = tryMacOSScreenshotPath(resolved);
	if (amPmVariant !== resolved && fileExists(amPmVariant)) {
		return amPmVariant;
	}

	// Try NFD variant (macOS stores filenames in NFD form)
	const nfdVariant = tryNFDVariant(resolved);
	if (nfdVariant !== resolved && fileExists(nfdVariant)) {
		return nfdVariant;
	}

	// Try curly quote variant (macOS uses U+2019 in screenshot names)
	const curlyVariant = tryCurlyQuoteVariant(resolved);
	if (curlyVariant !== resolved && fileExists(curlyVariant)) {
		return curlyVariant;
	}

	// Try combined NFD + curly quote (for French macOS screenshots like "Capture d'écran")
	const nfdCurlyVariant = tryCurlyQuoteVariant(nfdVariant);
	if (nfdCurlyVariant !== resolved && fileExists(nfdCurlyVariant)) {
		return nfdCurlyVariant;
	}

	return resolved;
}

export async function resolveReadPathAsync(filePath: string, cwd: string): Promise<string> {
	const resolved = resolveToCwd(filePath, cwd);

	if (await pathExists(resolved)) {
		return resolved;
	}

	// Try macOS AM/PM variant (narrow no-break space before AM/PM)
	const amPmVariant = tryMacOSScreenshotPath(resolved);
	if (amPmVariant !== resolved && (await pathExists(amPmVariant))) {
		return amPmVariant;
	}

	// Try NFD variant (macOS stores filenames in NFD form)
	const nfdVariant = tryNFDVariant(resolved);
	if (nfdVariant !== resolved && (await pathExists(nfdVariant))) {
		return nfdVariant;
	}

	// Try curly quote variant (macOS uses U+2019 in screenshot names)
	const curlyVariant = tryCurlyQuoteVariant(resolved);
	if (curlyVariant !== resolved && (await pathExists(curlyVariant))) {
		return curlyVariant;
	}

	// Try combined NFD + curly quote (for French macOS screenshots like "Capture d'écran")
	const nfdCurlyVariant = tryCurlyQuoteVariant(nfdVariant);
	if (nfdCurlyVariant !== resolved && (await pathExists(nfdCurlyVariant))) {
		return nfdCurlyVariant;
	}

	return resolved;
}

/**
 * 同目录、同主名(去扩展名)、不同扩展名的第一个文件。
 * 用于 "Did you mean ...?" 的第一候选。
 */
export async function findSimilarFile(absolutePath: string): Promise<string | undefined> {
	const dir = dirname(absolutePath);
	const stem = basename(absolutePath, extname(absolutePath));
	try {
		const entries = await readdir(dir);
		const hit = entries.find(
			(entry) => basename(entry, extname(entry)) === stem && join(dir, entry) !== absolutePath,
		);
		return hit;
	} catch {
		return undefined;
	}
}

/**
 * 缺文件在 cwd 的父目录下、却不在 cwd 内时(典型场景:shell `cd` 之后
 * 相对路径/绝对路径写成了"上一层"的拼写),给出 cwd 内对应的同名路径。
 */
export async function findSimilarPathInCwd(absolutePath: string, cwd: string): Promise<string | undefined> {
	const cwdParent = dirname(cwd);
	const parentPrefix = cwdParent === sep ? sep : `${cwdParent}${sep}`;

	let normalized = absolutePath;
	try {
		normalized = join(await realpath(dirname(absolutePath)), basename(absolutePath));
	} catch {
		// 目录可能不存在:退回字面拼写
	}

	if (!normalized.startsWith(parentPrefix)) return undefined;
	if (normalized === cwd || normalized.startsWith(`${cwd}${sep}`)) return undefined;

	const candidate = join(cwd, relative(cwdParent, normalized));
	try {
		await stat(candidate);
		return candidate;
	} catch {
		return undefined;
	}
}

/**
 * 找不到文件文案(Read/Edit 同款):
 * `File does not exist. Note: your current working directory is <cwd>. [Did you mean X?]`
 * cwd 用 live shell 目录,因为解析基准就是它。
 */
export async function formatFileNotFoundMessage(absolutePath: string, cwd: string): Promise<string> {
	let message = `File does not exist. Note: your current working directory is ${cwd}.`;
	const similarPath = await findSimilarPathInCwd(absolutePath, cwd);
	if (similarPath !== undefined) {
		message += ` Did you mean ${similarPath}?`;
		return message;
	}
	const similarFile = await findSimilarFile(absolutePath);
	if (similarFile !== undefined) {
		message += ` Did you mean ${similarFile}?`;
	}
	return message;
}
