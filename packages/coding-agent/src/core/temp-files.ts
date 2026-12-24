/**
 * Session-owned TEMPORARY files, for sessions that have no directory to own them.
 *
 * Most spilled output no longer lives here: a persisted session writes it into
 * its own session directory (`<sessions>/<project>/tool-results/`), where it
 * outlives the process so a resumed or forked session can still read it, and is
 * pruned by age (see `./session-spill.ts`). This ledger covers what is left — the
 * in-memory and `--no-session` cases, which spill into the process temp
 * directory because nothing about them is meant to outlive the process.
 *
 * Those files cannot be found again by their path (many sessions share one temp
 * directory), so every one is recorded with the session that owns it and removed
 * when that session's runtime quits. Removal cannot be a prefix sweep: several
 * sessions can be alive in one process, and disposing one must not delete a file
 * another is still pointing the model at. Files with no owner (tools built
 * without session context, e.g. embedded SDK use) are tracked but never removed,
 * because there is no way to know whose they are.
 *
 * Removal is at PROCESS QUIT, not at session dispose. Disposal also runs for
 * `/new`, `/fork`, `/resume` and `/switch` (see
 * `AgentSessionRuntime.teardownCurrent`), and a forked or resumed session
 * inherits history that names these very paths. A dispose-time sweep would hand
 * the replacement dead paths. Sessions the runtime replaced are swept too, which
 * is why the runtime remembers them rather than only its last session.
 */

import { rm } from "node:fs/promises";
import { logRawStderrLine } from "./output-guard.ts";

/** Every temporary file this process created, mapped to its owning session id. */
const ownersByPath = new Map<string, string | undefined>();

/**
 * Record a temp file as owned by `ownerId`. Returns an unregister function so a
 * caller that deletes the file itself (or decides not to) can drop the entry.
 *
 * Pass `undefined` for files whose session is unknown: they are still recorded
 * for diagnostics but are never removed by a session cleanup.
 */
export function registerSessionTempFile(path: string, ownerId: string | undefined): () => void {
	ownersByPath.set(path, ownerId);
	return () => {
		ownersByPath.delete(path);
	};
}

/**
 * Remove and forget every temp file owned by `ownerId`.
 *
 * A file is forgotten only once it is actually gone: a removal that fails keeps
 * its ledger entry, so a later sweep can retry instead of losing the only record
 * of the path. Failures are reported rather than swallowed — a file that cannot
 * be removed (an open handle on Windows, a concurrent cleaner) is worth knowing
 * about, and silence here is what would make a leak invisible in the first place.
 *
 * Callers are end-of-life paths only: runtime quit, and tests. Fork/new/resume
 * must NOT call this (see the module header).
 */
export async function removeSessionTempFiles(ownerId: string | undefined): Promise<void> {
	if (ownerId === undefined) return;
	const paths: string[] = [];
	for (const [path, owner] of ownersByPath) {
		if (owner !== ownerId) continue;
		paths.push(path);
	}
	if (paths.length === 0) return;
	const results = await Promise.all(
		paths.map(async (path) => {
			try {
				await rm(path, { force: true });
				return undefined;
			} catch (error) {
				return error instanceof Error ? error.message : String(error);
			}
		}),
	);
	results.forEach((failure, index) => {
		const path = paths[index];
		if (failure === undefined) {
			ownersByPath.delete(path);
			return;
		}
		logRawStderrLine(`[temp-files] could not remove ${path}: ${failure}`);
	});
}

/** Test-only: count tracked paths owned by a session (or unowned when omitted). */
export function _countSessionTempFiles(ownerId?: string): number {
	let count = 0;
	for (const owner of ownersByPath.values()) {
		if (owner === ownerId) count++;
	}
	return count;
}

/** Test-only: drop all tracking without touching the filesystem. */
export function _resetSessionTempFilesForTest(): void {
	ownersByPath.clear();
}
