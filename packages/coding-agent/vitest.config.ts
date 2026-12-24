import { defineConfig, mergeConfig } from "vitest/config";
import baseConfig, { workspaceSourcePaths } from "../../vitest.base.ts";

export default mergeConfig(
	baseConfig,
	defineConfig({
		test: {
			globals: true,
			environment: "node",
			testTimeout: 30000,
			// Tests run offline by default; opt in with allowNetwork() from test/test-network-env.ts.
			// Built-in lingcode extensions are off by default in tests (the product default is the
			// curated default set): unit tests must not inherit guard buffer mode / task tools.
			// Tests covering the defaults delete this env var (see test/resource-loader-lingcode.test.ts).
			// LINGCODE_CODEMODE is pinned empty so a developer shell that exported it
			// cannot override the `codemode.mode` these tests set.
			env: { PI_OFFLINE: "1", LINGCODE_EXTENSIONS: "off", LINGCODE_CODEMODE: "" },
			// Isolate the agent dir per test file so tests that create a SessionManager
			// without an explicit session dir never write to the real ~/.lingcode/agent.
			setupFiles: ["./test/setup-agent-dir.ts"],
			unstubEnvs: true,
			reporters: process.env.GITHUB_ACTIONS ? ["dot", "github-actions"] : ["dot"],
			silent: "passed-only",
			server: {
				deps: {
					external: [/@silvia-odwyer\/photon-node/],
				},
			},
		},
		resolve: {
			alias: [
				{ find: /^@mariozechner\/pi-ai$/, replacement: workspaceSourcePaths.aiIndex },
				{ find: /^@mariozechner\/pi-ai\/oauth$/, replacement: workspaceSourcePaths.aiOAuth },
				{ find: /^@mariozechner\/pi-agent-core$/, replacement: workspaceSourcePaths.agentIndex },
				{ find: /^@mariozechner\/pi-tui$/, replacement: workspaceSourcePaths.tuiIndex },
			],
		},
	}),
);
