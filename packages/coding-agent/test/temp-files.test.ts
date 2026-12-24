import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _countSessionTempFiles, registerSessionTempFile, removeSessionTempFiles } from "../src/core/temp-files.ts";
import { OutputAccumulator } from "../src/core/tools/output-accumulator.ts";

/**
 * The ledger behind the temp-directory fallback: sessions with no directory of
 * their own (in-memory, `--no-session`) spill to `$TMPDIR`, where the path is the
 * only thing that identifies the file, so it has to be recorded with its owner.
 * Persisted sessions do not use this at all — their spills live in the session
 * directory and are pruned by age (see session-spill.test.ts).
 */
describe("session temp files", () => {
	let dir: string;
	const created: string[] = [];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-tempfiles-"));
		created.length = 0;
	});

	afterEach(() => {
		for (const path of created) rmSync(path, { force: true });
		rmSync(dir, { recursive: true, force: true });
	});

	/** Create a real file (removal is a no-op on missing paths, so existence matters). */
	function makeFile(name: string): string {
		const path = join(dir, name);
		require("node:fs").writeFileSync(path, "x");
		created.push(path);
		return path;
	}

	it("removes only the disposing session's files", async () => {
		const mine = makeFile("mine.log");
		const theirs = makeFile("theirs.log");
		registerSessionTempFile(mine, "session-a");
		registerSessionTempFile(theirs, "session-b");

		await removeSessionTempFiles("session-a");

		expect(existsSync(mine)).toBe(false);
		expect(existsSync(theirs)).toBe(true);
	});

	it("leaves unowned files alone", async () => {
		// A tool built without session context cannot be attributed, so no dispose
		// may claim its file.
		const orphan = makeFile("orphan.log");
		registerSessionTempFile(orphan, undefined);

		await removeSessionTempFiles("session-a");
		await removeSessionTempFiles(undefined);

		expect(existsSync(orphan)).toBe(true);
		expect(_countSessionTempFiles(undefined)).toBe(1);
	});

	it("forgets a file once it is removed, so a second dispose is a no-op", async () => {
		const mine = makeFile("mine.log");
		registerSessionTempFile(mine, "session-a");

		await removeSessionTempFiles("session-a");
		expect(_countSessionTempFiles("session-a")).toBe(0);
		// Second call must not throw on the missing path or double-count.
		await removeSessionTempFiles("session-a");
	});

	it("tolerates a file that is already gone", async () => {
		const mine = makeFile("mine.log");
		registerSessionTempFile(mine, "session-a");
		rmSync(mine, { force: true });

		await expect(removeSessionTempFiles("session-a")).resolves.toBeUndefined();
	});

	it("drops a registration when the caller unregisters it", async () => {
		const mine = makeFile("mine.log");
		const unregister = registerSessionTempFile(mine, "session-a");

		unregister();
		await removeSessionTempFiles("session-a");

		expect(existsSync(mine)).toBe(true);
	});

	it("survives a session dispose, so a fork or resume keeps a live path", async () => {
		// Disposal also runs for /new, /fork and /resume; the replacement session
		// inherits history that names these files, so nothing is removed there. Only
		// the end-of-runtime cleanup (AgentSessionRuntime.dispose) collects them.
		const mine = makeFile("mine.log");
		registerSessionTempFile(mine, "session-a");

		// A session dispose does not go through this module at all any more — the
		// ledger is only consulted by the quit path and by tests.
		expect(existsSync(mine)).toBe(true);

		await removeSessionTempFiles("session-a");
		expect(existsSync(mine)).toBe(false);
	});

	it("keeps the entry when a file cannot be removed, so a later sweep retries", async () => {
		// `rm` refuses a directory (EISDIR/EPERM), standing in for the real cases: an
		// open handle on Windows, a concurrent cleaner. The path must stay in the
		// ledger — dropping it first is what would make the file unreachable forever.
		const stubborn = join(dir, "stubborn");
		require("node:fs").mkdirSync(join(stubborn, "child"), { recursive: true });
		registerSessionTempFile(stubborn, "session-a");
		const warnings: string[] = [];
		const write = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
			warnings.push(String(chunk));
			return true;
		});
		try {
			await removeSessionTempFiles("session-a");
		} finally {
			write.mockRestore();
		}

		expect(_countSessionTempFiles("session-a")).toBe(1);
		expect(warnings.join("")).toContain("could not remove");
		require("node:fs").rmSync(stubborn, { recursive: true, force: true });
	});

	it("does not spill when the spill directory cannot be created", async () => {
		// Same requirement as the collection path: a spill that cannot be written
		// keeps the rolling tail window, and never throws into the output stream.
		const asFile = join(dir, "not-a-dir");
		require("node:fs").writeFileSync(asFile, "x");
		const accumulator = new OutputAccumulator({
			maxBytes: 32,
			tempFilePrefix: "pi-tempfiles-test",
			spillTarget: { directory: join(asFile, "tool-results") },
		});

		accumulator.append(Buffer.from("x".repeat(256), "utf-8"));
		accumulator.finish();
		const snapshot = accumulator.snapshot({ persistIfTruncated: true });
		await accumulator.closeTempFile();

		expect(snapshot.fullOutputPath).toBeUndefined();
		expect(snapshot.truncation.truncated).toBe(true);
	});

	it.skipIf(process.platform === "win32")("survives a write failure that arrives mid-command", async () => {
		// A stream 'error' with no listener is an uncaught exception: a dead process,
		// not a failed spill. The dangerous window is while the command is still
		// running — before closeTempFile() attaches its own listener — which is
		// exactly what a full disk or a revoked permission does. Allocation succeeds
		// here (the directory exists), the write is what fails.
		const readOnly = join(dir, "read-only");
		require("node:fs").mkdirSync(readOnly, { recursive: true });
		require("node:fs").chmodSync(readOnly, 0o500);
		const accumulator = new OutputAccumulator({
			maxBytes: 32,
			tempFilePrefix: "pi-tempfiles-test",
			spillTarget: { directory: readOnly },
		});
		const uncaught: string[] = [];
		const onUncaught = (error: unknown) => {
			uncaught.push(error instanceof Error ? error.message : String(error));
		};
		process.on("uncaughtException", onUncaught);
		try {
			accumulator.append(Buffer.from("x".repeat(256), "utf-8"));
			accumulator.finish();
			const deadline = Date.now() + 500;
			while (uncaught.length === 0 && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
		} finally {
			process.off("uncaughtException", onUncaught);
			require("node:fs").chmodSync(readOnly, 0o700);
		}

		expect(uncaught).toEqual([]);
	});

	it("reports a spill failure that arrives mid-command instead of hanging closeTempFile", async () => {
		// The temp-directory fallback has no directory guard: a `$TMPDIR` that does not
		// exist makes createWriteStream fail asynchronously. The error arrives while the
		// command is still running, long before closeTempFile() attaches its own listener;
		// if that error is only swallowed, `end()` on the destroyed stream emits neither
		// `finish` nor `error` and the caller waits forever.
		// (断言改为 closeTempFile() reject。)
		const missingTmp = join(dir, "missing-tmp");
		const previousTmp = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
		for (const key of ["TMPDIR", "TEMP", "TMP"] as const) process.env[key] = missingTmp;
		try {
			const accumulator = new OutputAccumulator({ maxBytes: 32, tempFilePrefix: "pi-tempfiles-test" });
			accumulator.append(Buffer.from("x".repeat(256), "utf-8"));

			const deadline = Date.now() + 1_000;
			while (accumulator.snapshot().fullOutputPath !== undefined && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
			expect(accumulator.snapshot().fullOutputPath).toBeUndefined();

			accumulator.finish();
			const snapshot = accumulator.snapshot({ persistIfTruncated: true });
			expect(snapshot.truncation.truncated).toBe(true);
			expect(snapshot.fullOutputPath).toBeUndefined();

			// 必须 settle:失败以真实错误码 reject(而不是等一个永不到来的 finish)。
			const settled = await Promise.race([
				accumulator.closeTempFile().then(
					() => "resolved",
					(error: { code?: string }) => `rejected:${error.code ?? "unknown"}`,
				),
				new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 500)),
			]);
			expect(settled).toBe("rejected:ENOENT");
		} finally {
			for (const [key, value] of Object.entries(previousTmp)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});

	it("cleans up the persisted output an accumulator wrote", async () => {
		// The bash tool's spill path for a session with no directory: an accumulator
		// over its byte cap writes the full output to a temp file, where only this
		// ledger knows it, so that file must not outlive the session.
		const accumulator = new OutputAccumulator({
			maxBytes: 32,
			tempFilePrefix: "pi-tempfiles-test",
			spillTarget: { directory: tmpdir(), ownerId: "session-a" },
		});
		accumulator.append(Buffer.from("x".repeat(256), "utf-8"));
		accumulator.finish();
		const snapshot = accumulator.snapshot({ persistIfTruncated: true });
		await accumulator.closeTempFile();

		const filepath = snapshot.fullOutputPath;
		expect(filepath).toBeDefined();
		created.push(filepath!);
		expect(existsSync(filepath!)).toBe(true);

		await removeSessionTempFiles("session-a");

		expect(existsSync(filepath!)).toBe(false);
	});

	it("keeps an accumulator's output when no session owns it", async () => {
		const accumulator = new OutputAccumulator({ maxBytes: 32, tempFilePrefix: "pi-tempfiles-test" });
		accumulator.append(Buffer.from("x".repeat(256), "utf-8"));
		accumulator.finish();
		const snapshot = accumulator.snapshot({ persistIfTruncated: true });
		await accumulator.closeTempFile();

		const filepath = snapshot.fullOutputPath!;
		created.push(filepath);

		await removeSessionTempFiles("session-a");

		expect(existsSync(filepath)).toBe(true);
	});
});
