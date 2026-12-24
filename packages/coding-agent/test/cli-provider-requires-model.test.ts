import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";

const cliPath = resolve(__dirname, "../src/cli.ts");
const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

interface CliDirs {
	agentDir: string;
	projectDir: string;
	sessionFile: string;
}

/** A persisted session with one message, so `--session` has a model source of its own. */
function createSessionFile(projectDir: string, sessionFile: string): void {
	const timestamp = new Date().toISOString();
	writeFileSync(
		sessionFile,
		`${JSON.stringify({ type: "session", version: 3, id: "existing-session", timestamp, cwd: projectDir })}\n${JSON.stringify(
			{
				type: "message",
				id: "assistant-1",
				parentId: null,
				timestamp,
				message: {
					role: "assistant",
					content: [{ type: "text", text: "hello" }],
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					timestamp: Date.now(),
				},
			},
		)}\n`,
	);
}

async function runCli(args: string[], dirs: CliDirs): Promise<{ code: number | null; stderr: string }> {
	let stderr = "";
	const child = spawn(process.execPath, [cliPath, ...args], {
		cwd: dirs.projectDir,
		env: {
			...process.env,
			[ENV_AGENT_DIR]: dirs.agentDir,
			PI_OFFLINE: "1",
			TSX_TSCONFIG_PATH: resolve(__dirname, "../../../tsconfig.json"),
		},
		stdio: ["ignore", "ignore", "pipe"],
	});
	child.stderr.on("data", (chunk) => {
		stderr += chunk.toString();
	});

	return new Promise((resolvePromise, reject) => {
		const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000);
		child.on("error", (error) => {
			clearTimeout(timeout);
			reject(error);
		});
		child.on("close", (code) => {
			clearTimeout(timeout);
			resolvePromise({ code, stderr });
		});
	});
}

function setup(): CliDirs {
	const tempRoot = mkdtempSync(join(tmpdir(), "pi-provider-flag-"));
	tempDirs.push(tempRoot);
	const dirs = {
		agentDir: join(tempRoot, "agent"),
		projectDir: join(tempRoot, "project"),
		sessionFile: join(tempRoot, "session.jsonl"),
	};
	mkdirSync(dirs.agentDir, { recursive: true });
	mkdirSync(dirs.projectDir, { recursive: true });
	createSessionFile(dirs.projectDir, dirs.sessionFile);
	return dirs;
}

const PROVIDER_ERROR = "--provider requires --model";

// #10236: --provider without --model used to run another provider's default model. It must only be
// an error when no other model source exists (--models and a resumed session are both
// valid sources).
describe("--provider without --model", () => {
	it("fails when no other model source is given", async () => {
		const result = await runCli(["--provider", "anthropic", "--no-session", "-nt", "-p", "hi"], setup());

		expect(result.code).toBe(1);
		expect(result.stderr).toContain(PROVIDER_ERROR);
	});

	it("accepts --models as the model source", async () => {
		const result = await runCli(
			["--provider", "anthropic", "--models", "claude-*", "--no-session", "-nt", "-p", "hi"],
			setup(),
		);

		expect(result.stderr).not.toContain(PROVIDER_ERROR);
	});

	it("accepts a resumed session as the model source", async () => {
		const dirs = setup();
		const result = await runCli(["--session", dirs.sessionFile, "--provider", "anthropic", "-nt", "-p", "hi"], dirs);

		expect(result.stderr).not.toContain(PROVIDER_ERROR);
	});
});
