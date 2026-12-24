import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveReadProbePath } from "../extensions/lingcode/shared/read-probe.ts";

// The bg-shell/subagent probes match a finished task's path against the model's Read input.
// They must resolve it exactly like the built-in Read, or a correct Read never marks the task.
const cwd = "/work/session";

describe("resolveReadProbePath", () => {
	it("resolves relative and absolute paths against the session cwd", () => {
		expect(resolveReadProbePath("logs/task.log", cwd)).toBe("/work/session/logs/task.log");
		expect(resolveReadProbePath("../task.log", cwd)).toBe("/work/task.log");
		expect(resolveReadProbePath("/tmp/task.log", cwd)).toBe("/tmp/task.log");
	});

	it("strips the @ prefix and expands ~/", () => {
		expect(resolveReadProbePath("@/tmp/task.log", cwd)).toBe("/tmp/task.log");
		expect(resolveReadProbePath("~/task.log", cwd)).toBe(join(homedir(), "task.log"));
	});

	it("decodes file:// URLs", () => {
		expect(resolveReadProbePath("file:///tmp/task%20one.log", cwd)).toBe("/tmp/task one.log");
	});

	it("normalizes Unicode space variants to regular spaces", () => {
		expect(resolveReadProbePath("/tmp/task\u00a0one.log", cwd)).toBe("/tmp/task one.log");
		expect(resolveReadProbePath("/tmp/task\u202fone.log", cwd)).toBe("/tmp/task one.log");
		expect(resolveReadProbePath("/tmp/task\u3000one.log", cwd)).toBe("/tmp/task one.log");
	});
});
