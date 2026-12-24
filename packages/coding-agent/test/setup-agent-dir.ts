import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENV_AGENT_DIR } from "../src/config.ts";

// Tests that omit an explicit session dir or agent dir must never fall back to the
// developer's real ~/.lingcode/agent: SessionManager.create(cwd) resolves and then
// eagerly creates ~/.lingcode/agent/sessions/--<encoded cwd>--, so every test run
// would leave ghost project dirs behind (CI never sees it because the container is
// thrown away). Each test file gets a fresh throwaway agent dir instead; tests that
// need a specific dir still set ENV_AGENT_DIR or pass agentDir/sessionDir.
process.env[ENV_AGENT_DIR] ??= mkdtempSync(join(tmpdir(), "lingcode-test-agent-"));
