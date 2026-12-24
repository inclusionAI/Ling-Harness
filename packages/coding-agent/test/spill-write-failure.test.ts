import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spillToolResult } from "../src/core/compaction/tool-result-gc.ts";

/**
 * A spill that fails halfway leaves a file nobody knows about: it is not tracked
 * (tracking happens after a successful write) and no edit points at it, so only
 * the failure path itself can remove it.
 *
 * The write is faulted rather than simulated: `writeFile` really writes a prefix
 * and then throws, which is the shape a full disk leaves behind.
 */
const fault = vi.hoisted(() => ({ writeFails: false }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		writeFile: async (
			path: Parameters<typeof actual.writeFile>[0],
			data: Parameters<typeof actual.writeFile>[1],
			options?: Parameters<typeof actual.writeFile>[2],
		): Promise<void> => {
			if (!fault.writeFails) {
				await actual.writeFile(path, data, options);
				return;
			}
			await actual.writeFile(path, String(data).slice(0, 128));
			throw new Error("ENOSPC: no space left on device");
		},
	};
});

describe("spilled file when the write fails", () => {
	let directory: string;

	beforeEach(() => {
		fault.writeFails = false;
		directory = mkdtempSync(join(tmpdir(), "pi-spill-write-"));
	});

	afterEach(() => {
		rmSync(directory, { recursive: true, force: true });
	});

	it("leaves no orphan behind", async () => {
		fault.writeFails = true;

		// A failed spill reports no path (there is nothing to read back), so the
		// orphan has to be found in the directory itself.
		const { replacement, discard } = await spillToolResult({
			text: "x".repeat(5_000),
			target: { directory },
		});

		expect(readdirSync(directory)).toEqual([]);
		// The result still shrinks: dropping the body is the point of the pass, and
		// the dropped text is still in the session transcript.
		expect(replacement).toContain("<truncated-output>");
		discard();
	});

	it("writes the file through when the write succeeds", async () => {
		const { filepath, replacement, discard } = await spillToolResult({
			text: "x".repeat(5_000),
			target: { directory },
		});

		expect(filepath).toBeDefined();
		expect(existsSync(filepath!)).toBe(true);
		expect(replacement).toContain("<persisted-output>");
		discard();
	});
});
