import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { ENV_AGENT_DIR, getAgentDir } from "../src/config.ts";
import { SessionManager } from "../src/core/session-manager.ts";

// Regression guard for test/setup-agent-dir.ts: without the per-file throwaway
// agent dir, tests that create a default SessionManager write ghost project dirs
// into the developer's real ~/.lingcode/agent/sessions (invisible in CI, where
// the container is discarded).
describe("test agent dir isolation", () => {
	it("points the agent dir at a throwaway directory under tmpdir", () => {
		const configured = process.env[ENV_AGENT_DIR];
		expect(configured).toBeDefined();
		const resolvedConfigured = realpathSync(configured!);
		expect(resolvedConfigured.startsWith(realpathSync(tmpdir()) + sep)).toBe(true);
		expect(realpathSync(getAgentDir())).toBe(resolvedConfigured);
	});

	it("keeps default session dirs under the throwaway agent dir", () => {
		const cwd = mkdtempSync(join(tmpdir(), "lingcode-agent-dir-guard-"));
		try {
			const sessionManager = SessionManager.create(cwd);
			expect(realpathSync(sessionManager.getSessionDir()).startsWith(realpathSync(getAgentDir()) + sep)).toBe(true);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});
