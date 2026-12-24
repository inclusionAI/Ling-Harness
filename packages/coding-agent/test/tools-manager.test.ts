import type * as ChildProcess from "node:child_process";
import type * as Fs from "node:fs";
import { join } from "node:path";
import { existsSync } from "fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureTool, getToolPath, type ToolStatus } from "../src/utils/tools-manager.ts";

const originalOffline = process.env.PI_OFFLINE;
const originalPackageDir = process.env.PI_PACKAGE_DIR;

vi.mock("fs", async (importOriginal) => {
	const actual = await importOriginal<typeof Fs>();
	return {
		...actual,
		existsSync: vi.fn(() => false),
	};
});

vi.mock("child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof ChildProcess>();
	return {
		...actual,
		spawnSync: vi.fn(() => ({ error: new Error("not found") })),
	};
});

afterEach(() => {
	if (originalOffline === undefined) delete process.env.PI_OFFLINE;
	else process.env.PI_OFFLINE = originalOffline;
	if (originalPackageDir === undefined) delete process.env.PI_PACKAGE_DIR;
	else process.env.PI_PACKAGE_DIR = originalPackageDir;
	vi.mocked(existsSync).mockImplementation(() => false);
});

describe("getToolPath", () => {
	it("returns the bundled binary from the package bin directory", () => {
		const packageDir = "/tmp/lingcode-bundled-tools-test";
		process.env.PI_PACKAGE_DIR = packageDir;
		const bundled = join(packageDir, "bin", "fd");
		vi.mocked(existsSync).mockImplementation((path) => String(path) === bundled);

		expect(getToolPath("fd")).toBe(bundled);
	});
});

describe("ensureTool", () => {
	it("reports status through a callback without writing to the console", async () => {
		process.env.PI_OFFLINE = "1";
		const statuses: ToolStatus[] = [];
		const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});

		const result = await ensureTool("fd", (status) => statuses.push(status));

		expect(result).toBeUndefined();
		expect(statuses).toEqual([
			{
				type: "warning",
				message: "fd not found. Offline mode enabled, skipping download.",
			},
		]);
		expect(consoleLog).not.toHaveBeenCalled();
		consoleLog.mockRestore();
	});

	it("uses the bundled binary without reporting a download", async () => {
		const packageDir = "/tmp/lingcode-bundled-tools-test";
		process.env.PI_PACKAGE_DIR = packageDir;
		const bundled = join(packageDir, "bin", "rg");
		vi.mocked(existsSync).mockImplementation((path) => String(path) === bundled);
		const statuses: ToolStatus[] = [];

		expect(await ensureTool("rg", (status) => statuses.push(status))).toBe(bundled);
		expect(statuses).toEqual([]);
	});
});
