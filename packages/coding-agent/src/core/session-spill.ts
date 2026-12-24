/**
 * Where a session's spilled tool output lives, and how it goes away.
 *
 * Spills go into the session directory (`<sessions>/<project>/tool-results/`)
 * rather than the process temp directory. The session that reads a spill back is
 * not always the one that wrote it: `/fork`, `/resume` and `/new` replay history
 * whose `<persisted-output>` blocks and `Full output: <path>` lines name these
 * files, and a resumed session runs in a NEW process. Temp-directory spills were
 * deleted when the writing process quit, which handed the next process a set of
 * dead paths — the model would follow a path from history and get ENOENT.
 *
 * Cleanup is therefore by AGE, not by session lifetime. A file stays readable for
 * the whole retention window no matter which session points at it, and a
 * project's spill directory cannot grow without bound. Two consequences worth
 * stating, because both look like bugs otherwise:
 *
 *   - Deleting a session does not delete its spills. Its forks still name them,
 *     and the fork is what would break.
 *   - Files are per PROJECT, not per session, for the same reason: the reader is
 *     not necessarily the writer, so keying the directory by session would only
 *     encode a relationship that does not hold.
 *
 * A session with no directory (in-memory, `--no-session`) has nothing for a later
 * process to read, so it keeps spilling into the process temp directory, where
 * the runtime sweeps it at quit (`./temp-files.ts`).
 *
 * `SpillFile` is the single writer for those files: user-only permissions and the
 * failure state tracked. Every spill producer must go through it, or the two
 * properties drift apart again (the `!` command path once wrote 0644 files next to
 * the Bash tool's 0600 ones).
 */

import { randomBytes } from "node:crypto";
import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { logRawStderrLine } from "./output-guard.ts";
import { registerSessionTempFile } from "./temp-files.ts";

/** Subdirectory of the session directory that holds spilled output. */
export const SPILL_DIR_NAME = "tool-results";

/**
 * How long a spilled file stays readable.
 *
 * 30 days is the scale of "a conversation the user may come back to".
 * Kept as a constant rather than a
 * setting until someone needs a different number: the failure mode of a wrong
 * default here is a stale file that is still readable, or a fresh one that is
 * gone only after a month.
 */
export const SPILL_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;

/** Where one session's spills go, and who is responsible for removing them. */
export interface SpillTarget {
	/** Directory spill files are written to. Created on demand. */
	directory: string;
	/**
	 * Session that owns the file, set ONLY when `directory` is the process temp
	 * fallback: those files are swept when the session's runtime quits, because
	 * nothing else knows about them. Session-directory files are never swept that
	 * way — they are pruned by age, which is what keeps them readable for forks.
	 */
	ownerId?: string;
	/**
	 * Sessions root whose other projects' spill directories are pruned along with
	 * this one, so projects the user stopped visiting do not keep their files
	 * forever. Set only when the session directory is the default one: with a
	 * custom `--session-dir`, its parent is a directory that is not ours.
	 */
	sessionsRoot?: string;
}

/**
 * Choose the spill target for a session.
 *
 * `sessionDir` is the directory the session persists into; omit it (or pass an
 * empty string) for a session that has none.
 */
export function resolveSpillTarget(args: {
	sessionDir: string | undefined;
	sessionId: string;
	/** True when `sessionDir` is the default sessions root's project directory. */
	isDefaultSessionDir?: boolean;
}): SpillTarget {
	const sessionDir = args.sessionDir?.trim();
	if (!sessionDir) {
		// No directory to outlive the process: temp file plus a quit-time sweep.
		return { directory: tmpdir(), ownerId: args.sessionId };
	}
	const directory = join(sessionDir, SPILL_DIR_NAME);
	return args.isDefaultSessionDir ? { directory, sessionsRoot: dirname(sessionDir) } : { directory };
}

/**
 * Absolute path for one spilled file, or undefined when the directory cannot be
 * prepared.
 *
 * Never throws. A spill is an optimization, and it runs in the middle of a turn
 * boundary or a command's output stream: an exception there turns "this output
 * could not be saved" into "this turn failed" or, for a stream, a dead process.
 * Callers degrade instead — drop the body and keep the head (see
 * `spillToolResult`, `OutputAccumulator`).
 */
export function spillFilePath(target: SpillTarget, prefix: string, extension: string): string | undefined {
	if (target.ownerId === undefined) {
		try {
			mkdirSync(target.directory, { recursive: true });
		} catch (error) {
			// Degrading silently would leave the user staring at truncated tool output
			// with nothing to act on, so say it once per directory: the same broken
			// location would otherwise warn on every spill (and there are many).
			warnOnceAboutDirectory(
				target.directory,
				`[session-spill] cannot write spill files to ${target.directory}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
			return undefined;
		}
		pruneSpillDirectoriesOnce(target);
	}
	return join(target.directory, `${prefix}-${randomBytes(8).toString("hex")}.${extension}`);
}

/**
 * Hand `path` to whoever removes it, once it is actually on disk.
 *
 * Returns an unregister function so a caller that deletes the file itself can
 * drop the entry. A session-directory file needs no registration — age prunes it
 * — so this returns a no-op there, which keeps both spill producers identical.
 */
export function trackSpillFile(target: SpillTarget, path: string): () => void {
	if (target.ownerId === undefined) return () => {};
	return registerSessionTempFile(path, target.ownerId);
}

/**
 * Delete spilled files older than `maxAgeMs`.
 *
 * Also walks the sibling project spill directories when the target knows the
 * sessions root, so a project the user stopped using is pruned by whatever
 * project they use next. Returns the number of files removed.
 */
export async function pruneSpillDirectories(args: {
	directory: string;
	sessionsRoot?: string;
	maxAgeMs?: number;
}): Promise<number> {
	const maxAgeMs = args.maxAgeMs ?? SPILL_RETENTION_MS;
	const directories = [args.directory];
	if (args.sessionsRoot) {
		const projects = await readdir(args.sessionsRoot, { withFileTypes: true }).catch(() => []);
		for (const project of projects) {
			if (project.isDirectory()) directories.push(join(args.sessionsRoot, project.name, SPILL_DIR_NAME));
		}
	}
	let removed = 0;
	for (const directory of directories) {
		removed += await pruneDirectory(directory, maxAgeMs);
	}
	return removed;
}

async function pruneDirectory(directory: string, maxAgeMs: number): Promise<number> {
	const names = await readdir(directory).catch(() => []);
	const cutoff = Date.now() - maxAgeMs;
	let removed = 0;
	for (const name of names) {
		const path = join(directory, name);
		try {
			const info = await stat(path);
			if (!info.isFile() || info.mtimeMs >= cutoff) continue;
			await rm(path, { force: true });
			removed++;
		} catch {
			// A file that vanished or cannot be stat'ed is not a reason to stop
			// pruning the rest; the next process will try again.
		}
	}
	return removed;
}

/** Directories already pruned in this process, so a spill pays for it once. */
const prunedDirectories = new Set<string>();

/**
 * Prune `target` in the background, once per process.
 *
 * Deliberately not awaited: it runs on the first spill of a session, where the
 * caller is mid-collection and the result cannot change any decision. A failure
 * leaves old files in place, which the next process retries.
 */
function pruneSpillDirectoriesOnce(target: SpillTarget): void {
	if (prunedDirectories.has(target.directory)) return;
	prunedDirectories.add(target.directory);
	void pruneSpillDirectories({ directory: target.directory, sessionsRoot: target.sessionsRoot }).catch(() => {});
}

/** Directories a warning was already printed for, so a broken one warns once. */
const warnedDirectories = new Set<string>();

function warnOnceAboutDirectory(directory: string, message: string): void {
	if (warnedDirectories.has(directory)) return;
	warnedDirectories.add(directory);
	logRawStderrLine(message);
}

/** Test-only: forget what this process already pruned or warned about. */
export function _resetSpillPruningForTest(): void {
	prunedDirectories.clear();
	warnedDirectories.clear();
}

/** Spilled output can carry private data (for example an env dump), so only the user may read it. */
const SPILL_FILE_MODE = 0o600;

/** Paths a write failure was already reported for, so a broken spill warns once per file. */
const warnedWriteFailures = new Set<string>();

/**
 * A spill file opened for streaming.
 *
 * Two properties every producer needs and neither should re-implement:
 *
 *   - the file is user-only readable (`0o600`) and never follows a symlink placed
 *     at its path (`wx`);
 *   - a failed open or write is tracked instead of thrown. Without a listener an
 *     'error' on a write stream is an uncaught exception; with only a swallowing
 *     listener, `close()` waits for a `finish` that never comes and hangs the tool
 *     result. `usablePath` hides the path once it failed, and `close()` always
 *     settles — resolving, or rejecting with the recorded error so the caller can
 *     decide (the Bash tool degrades to "output not saved", it does not fail the
 *     command that already ran).
 */
export class SpillFile {
	readonly path: string;
	private readonly stream: WriteStream;
	private failure: Error | undefined;
	private closed = false;

	private constructor(path: string) {
		this.path = path;
		this.stream = createWriteStream(path, { mode: SPILL_FILE_MODE, flags: "wx" });
		this.stream.on("error", (error: Error) => {
			this.failure ??= error;
			if (!warnedWriteFailures.has(path)) {
				warnedWriteFailures.add(path);
				logRawStderrLine(`[spill] cannot write ${path}: ${error.message}`);
			}
		});
	}

	static open(path: string): SpillFile {
		return new SpillFile(path);
	}

	/**
	 * The path while the file is usable. `undefined` once a failure was recorded:
	 * callers must not hand the model a path whose file does not exist.
	 */
	get usablePath(): string | undefined {
		return this.failure ? undefined : this.path;
	}

	get failed(): boolean {
		return this.failure !== undefined;
	}

	write(chunk: string | Uint8Array): void {
		if (this.failure || this.closed) return;
		this.stream.write(chunk);
	}

	/**
	 * Finish the write and always settle: it resolves once the data is flushed, and rejects with the
	 * recorded error when the spill failed (including a stream destroyed without an error event, which
	 * is what a failed open leaves behind). Idempotent — a second call after a rejection resolves.
	 */
	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		if (this.failure) throw this.failure;
		const stream = this.stream;
		await new Promise<void>((resolve, reject) => {
			stream.once("error", (error: Error) => reject(error));
			stream.once("finish", () => resolve());
			// A failed stream destroys itself and `end()` on it emits neither `finish` nor `error`;
			// waiting for those would hang the caller forever.
			if (stream.destroyed) {
				reject(new Error(`spill stream for ${this.path} was destroyed before its data was flushed`));
				return;
			}
			stream.end();
		});
	}
}
