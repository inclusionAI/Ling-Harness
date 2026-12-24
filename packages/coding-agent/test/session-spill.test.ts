import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spillToolResult } from "../src/core/compaction/tool-result-gc.ts";
import {
	_resetSpillPruningForTest,
	pruneSpillDirectories,
	resolveSpillTarget,
	SPILL_DIR_NAME,
	SPILL_RETENTION_MS,
	spillFilePath,
	trackSpillFile,
} from "../src/core/session-spill.ts";
import { _countSessionTempFiles, removeSessionTempFiles } from "../src/core/temp-files.ts";

/**
 * Spilled output outlives the process that wrote it: `/fork`, `/resume` and `/new`
 * replay history whose `<persisted-output>` blocks and `Full output: <path>` lines
 * name these files. So the files live in the session directory and are pruned by
 * age; only a session with no directory falls back to a temp file.
 */
describe("session spill targets", () => {
	let root: string;
	let sessionDir: string;

	beforeEach(() => {
		_resetSpillPruningForTest();
		root = mkdtempSync(join(tmpdir(), "pi-spill-"));
		sessionDir = join(root, "sessions", "--project--");
		mkdirSync(sessionDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("puts a persisted session's spills in the session directory", () => {
		const target = resolveSpillTarget({
			sessionDir,
			sessionId: "session-a",
			isDefaultSessionDir: true,
		});

		const path = spillFilePath(target, "pi-tool-result", "txt")!;

		expect(path.startsWith(join(sessionDir, SPILL_DIR_NAME))).toBe(true);
		expect(existsSync(join(sessionDir, SPILL_DIR_NAME))).toBe(true);
	});

	it("does not hand a session-directory file to the quit-time sweep", () => {
		// Ownership would be a lie here: a fork reads its parent's files, so removing
		// them with the writing session would break the reader. Age is the only safe
		// bound, which is why nothing is registered.
		const target = resolveSpillTarget({ sessionDir, sessionId: "session-a" });
		const path = spillFilePath(target, "pi-tool-result", "txt")!;
		writeFileSync(path, "x");
		const untrack = trackSpillFile(target, path);

		expect(_countSessionTempFiles("session-a")).toBe(0);
		untrack();
		void removeSessionTempFiles("session-a");
		expect(existsSync(path)).toBe(true);
	});

	it("keeps a temp fallback in the process temp directory and registers it", () => {
		// In-memory and --no-session runs have nothing for a later process to read, so
		// they keep the old contract: temp file, swept when the runtime quits.
		const target = resolveSpillTarget({ sessionDir: "", sessionId: "session-b" });
		expect(target.ownerId).toBe("session-b");

		const path = spillFilePath(target, "pi-bash", "log")!;
		expect(path.startsWith(tmpdir())).toBe(true);
		const untrack = trackSpillFile(target, path);
		expect(_countSessionTempFiles("session-b")).toBe(1);
		untrack();
	});

	it("prunes spills older than the retention window, and keeps the rest", async () => {
		const target = resolveSpillTarget({ sessionDir, sessionId: "session-a" });
		const fresh = spillFilePath(target, "pi-tool-result", "txt")!;
		const stale = join(target.directory, "pi-tool-result-stale.txt");
		writeFileSync(fresh, "x");
		writeFileSync(stale, "x");
		const past = new Date(Date.now() - SPILL_RETENTION_MS - 60_000);
		utimesSync(stale, past, past);

		const removed = await pruneSpillDirectories({ directory: target.directory });

		expect(removed).toBe(1);
		expect(existsSync(stale)).toBe(false);
		// Not pruned: history in the current session may still point at it.
		expect(existsSync(fresh)).toBe(true);
	});

	it("prunes other projects' spill directories when it knows the sessions root", async () => {
		// A project the user stops visiting must not keep its files forever; it is
		// pruned by whichever project runs next.
		const otherProject = join(root, "sessions", "--abandoned--", SPILL_DIR_NAME);
		mkdirSync(otherProject, { recursive: true });
		const abandoned = join(otherProject, "pi-tool-result-old.txt");
		writeFileSync(abandoned, "x");
		const past = new Date(Date.now() - SPILL_RETENTION_MS - 60_000);
		utimesSync(abandoned, past, past);

		const target = resolveSpillTarget({ sessionDir, sessionId: "session-a", isDefaultSessionDir: true });
		expect(target.sessionsRoot).toBe(join(root, "sessions"));

		const removed = await pruneSpillDirectories({ directory: target.directory, sessionsRoot: target.sessionsRoot });

		expect(removed).toBe(1);
		expect(existsSync(abandoned)).toBe(false);
	});

	it("prunes when a spill first lands, without the caller waiting for it", async () => {
		// The sweep is deliberately fire-and-forget: it runs off the collection path
		// and a failure only means old files stay until the next process. So the
		// assertion is "it happens", not "it happened by the time this returned".
		const target = resolveSpillTarget({ sessionDir, sessionId: "session-a" });
		const stale = join(target.directory, "pi-tool-result-stale.txt");
		mkdirSync(target.directory, { recursive: true });
		writeFileSync(stale, "x");
		const past = new Date(Date.now() - SPILL_RETENTION_MS - 60_000);
		utimesSync(stale, past, past);

		spillFilePath(target, "pi-tool-result", "txt");

		for (let attempt = 0; attempt < 50 && existsSync(stale); attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(existsSync(stale)).toBe(false);
	});

	it("sends a persisted session's collected output to the session directory too", async () => {
		// The collection layer spills through the same target as the bash tools, so
		// the path the model is handed in a `<persisted-output>` block resolves after
		// the process that wrote it is gone.
		const target = resolveSpillTarget({ sessionDir, sessionId: "session-a" });
		const { replacement, filepath, discard } = await spillToolResult({ text: "x".repeat(5_000), target });

		expect(filepath!.startsWith(join(sessionDir, SPILL_DIR_NAME))).toBe(true);
		expect(replacement).toContain(filepath!);
		expect(readFileSync(filepath!, "utf-8")).toBe("x".repeat(5_000));
		discard();
	});

	it("returns no path when the spill directory cannot be created", () => {
		// A spill is an optimization; allocation must be able to fail without an
		// exception, because it runs inside a turn boundary and inside a command's
		// output stream.
		const asFile = join(root, "not-a-dir");
		writeFileSync(asFile, "x");

		expect(spillFilePath({ directory: join(asFile, SPILL_DIR_NAME) }, "pi-tool-result", "txt")).toBeUndefined();
	});

	it("warns once per directory when the spill location is broken", () => {
		// Silent degradation is the failure mode this closes: the user sees truncated
		// tool output and nothing else. One warning per directory, not one per spill.
		const asFile = join(root, "not-a-dir");
		writeFileSync(asFile, "x");
		const target = { directory: join(asFile, SPILL_DIR_NAME) };
		const warnings: string[] = [];
		const write = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
			warnings.push(String(chunk));
			return true;
		});
		try {
			spillFilePath(target, "pi-tool-result", "txt");
			spillFilePath(target, "pi-tool-result", "txt");
			spillFilePath(target, "pi-bash", "log");
		} finally {
			write.mockRestore();
		}

		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("[session-spill] cannot write spill files to");
		expect(warnings[0]).toContain(SPILL_DIR_NAME);
	});

	it("degrades to a truncation notice when the spill directory cannot be created", async () => {
		// The result still has to shrink: an unwritable spill location must not turn
		// "this output could not be saved" into a failed turn.
		const asFile = join(root, "not-a-dir");
		writeFileSync(asFile, "x");

		const { replacement, filepath, discard } = await spillToolResult({
			text: "x".repeat(5_000),
			target: { directory: join(asFile, SPILL_DIR_NAME) },
		});

		expect(filepath).toBeUndefined();
		expect(replacement).toContain("<truncated-output>");
		expect(replacement).toContain("could not be saved");
		discard();
	});

	it("does not walk a parent directory it does not own", () => {
		// A custom --session-dir has a parent that is not a sessions root; walking it
		// could delete files under an unrelated directory that happens to be named
		// tool-results.
		const custom = resolveSpillTarget({
			sessionDir: join(root, "custom"),
			sessionId: "session-a",
			isDefaultSessionDir: false,
		});

		expect(custom.sessionsRoot).toBeUndefined();
		expect(custom.directory).toBe(join(root, "custom", SPILL_DIR_NAME));
	});
});
