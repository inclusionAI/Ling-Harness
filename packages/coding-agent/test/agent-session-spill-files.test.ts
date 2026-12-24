import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { getModel, streamSimple } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { AgentSession } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SPILL_DIR_NAME } from "../src/core/session-spill.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { _countSessionTempFiles, removeSessionTempFiles } from "../src/core/temp-files.ts";
import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader } from "./utilities.ts";

/**
 * Every file a session spills must be findable again. Which mechanism finds it
 * depends on whether the session has a directory:
 *
 *   - persisted (the normal case): the file goes to the session directory, where
 *     a resumed session in a NEW process can read it. Nothing sweeps it at quit —
 *     that is the point; age prunes it (session-spill.test.ts).
 *   - no directory (in-memory, `--no-session`): temp file plus a registration, so
 *     the runtime sweeps it at quit.
 *
 * Both the model-facing Bash tool and the `!` command path spill, so both are
 * checked against both modes.
 */
describe("session spill files", () => {
	let session: AgentSession;
	let sessionManager: SessionManager;
	let tempDir: string;
	let sessionDir: string;
	/** Well past the byte cap that makes both paths spill to disk. */
	const OVERSIZED_COMMAND = "seq 40000";

	/** Build an AgentSession over `manager`, which the caller chooses. */
	async function createSessionFor(manager: SessionManager): Promise<void> {
		const model = getModel("anthropic", "claude-sonnet-4-5")!;
		const agent = new Agent({
			streamFn: streamSimple,
			initialState: { model, systemPrompt: "Test", tools: [] },
		});
		sessionManager = manager;
		const settingsManager = SettingsManager.create(tempDir, tempDir);
		const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
		await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
		const modelRegistry = await createModelRegistry(authStorage, tempDir);

		session = new AgentSession({
			agent,
			sessionManager,
			settingsManager,
			cwd: tempDir,
			modelRuntime: getModelRuntime(modelRegistry),
			resourceLoader: createTestResourceLoader(),
		});
	}

	async function createSession(persisted: boolean): Promise<void> {
		await createSessionFor(persisted ? SessionManager.create(tempDir, sessionDir) : SessionManager.inMemory());
	}

	beforeEach(async () => {
		tempDir = join(tmpdir(), `pi-session-spill-${Date.now()}-${Math.random().toString(16).slice(2)}`);
		sessionDir = join(tempDir, "sessions");
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(async () => {
		session.dispose();
		await removeSessionTempFiles(sessionManager.getSessionId());
		if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
	});

	const spillDirOf = (): string => join(sessionDir, SPILL_DIR_NAME);

	it("spills a persisted session's Bash output into its session directory", async () => {
		await createSession(true);
		const bash = session.agent.state.tools.find((tool) => tool.name === "Bash");
		expect(bash).toBeDefined();

		const result = (await bash!.execute("t1", { command: OVERSIZED_COMMAND })) as {
			details?: { fullOutputPath?: string };
		};
		const filepath = result.details?.fullOutputPath;

		expect(filepath).toBeDefined();
		expect(filepath!.startsWith(spillDirOf())).toBe(true);
		// The file that survives a quit is the whole point: a session resumed in a
		// new process follows this path from its history.
		expect(readFileSync(filepath!, "utf-8")).toContain("40000");
		// 输出可能带私有数据,文件必须只对用户本人可读。
		if (process.platform !== "win32") expect(statSync(filepath!).mode & 0o777).toBe(0o600);
		expect(_countSessionTempFiles(sessionManager.getSessionId())).toBe(0);

		// Quitting the runtime must NOT remove it, even though it is this session's.
		await removeSessionTempFiles(sessionManager.getSessionId());
		expect(existsSync(filepath!)).toBe(true);
	});

	it("spills a `!` command's output into the session directory too", async () => {
		await createSession(true);
		const result = await session.executeBash(OVERSIZED_COMMAND);

		expect(result.truncated).toBe(true);
		expect(result.fullOutputPath).toBeDefined();
		expect(result.fullOutputPath!.startsWith(spillDirOf())).toBe(true);
		// 与 Bash 工具同一个 spill 目录,权限也必须一致(早前这里写的是默认 0644)。
		if (process.platform !== "win32") expect(statSync(result.fullOutputPath!).mode & 0o777).toBe(0o600);

		await removeSessionTempFiles(sessionManager.getSessionId());
		expect(existsSync(result.fullOutputPath!)).toBe(true);
	});

	it("degrades instead of hanging when the spill file cannot be created", async () => {
		// 目录不可写让 createWriteStream 失败。root 不受目录模式限制,跑在 root 下时该场景不可构造。
		if (process.getuid?.() === 0) return;

		await createSession(true);
		const spillDir = spillDirOf();
		mkdirSync(spillDir, { recursive: true });
		chmodSync(spillDir, 0o500);
		try {
			// 模型可见的 Bash 工具:此前 spill 流吞掉 open 错误后 closeTempFile() 永不 settle,整个工具结果挂死。
			const bash = session.agent.state.tools.find((tool) => tool.name === "Bash");
			const result = (await bash!.execute("t1", { command: OVERSIZED_COMMAND })) as {
				details?: { fullOutputPath?: string };
			};

			// 落盘失败:不承诺不存在的路径,但结果照常返回(尾部窗口仍可见)。
			expect(result.details?.fullOutputPath).toBeUndefined();

			// `!` 命令同样不得报出一个不存在的路径。
			const bang = await session.executeBash(OVERSIZED_COMMAND);
			expect(bang.truncated).toBe(true);
			expect(bang.fullOutputPath).toBeUndefined();
		} finally {
			chmodSync(spillDir, 0o700);
		}
	});

	it("keeps a session without a directory on the temp file plus sweep contract", async () => {
		await createSession(false);
		const result = await session.executeBash(OVERSIZED_COMMAND);

		expect(result.fullOutputPath).toBeDefined();
		expect(result.fullOutputPath!.startsWith(spillDirOf())).toBe(false);
		expect(_countSessionTempFiles(sessionManager.getSessionId())).toBe(1);

		await removeSessionTempFiles(sessionManager.getSessionId());
		expect(existsSync(result.fullOutputPath!)).toBe(false);
	});

	it("registers the model-facing Bash tool's spill when the session has no directory", async () => {
		await createSession(false);
		const bash = session.agent.state.tools.find((tool) => tool.name === "Bash");
		const result = (await bash!.execute("t1", { command: OVERSIZED_COMMAND })) as {
			details?: { fullOutputPath?: string };
		};
		const filepath = result.details?.fullOutputPath;

		expect(filepath).toBeDefined();
		expect(existsSync(filepath!)).toBe(true);
		expect(_countSessionTempFiles(sessionManager.getSessionId())).toBe(1);

		await removeSessionTempFiles(sessionManager.getSessionId());
		expect(existsSync(filepath!)).toBe(false);
	});

	it("spills under the default sessions root when the session uses it", async () => {
		// The production shape: `SessionManager.create(cwd)` resolves the default
		// session directory, which is what lets the sweep also cover sibling
		// projects. Nothing else in the suite exercises that path.
		const agentDir = join(tempDir, "agent");
		const previousAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = agentDir;
		try {
			sessionManager = SessionManager.create(tempDir);
			expect(sessionManager.usesDefaultSessionDir()).toBe(true);
			await createSessionFor(sessionManager);

			const result = await session.executeBash(OVERSIZED_COMMAND);
			const filepath = result.fullOutputPath!;

			expect(filepath).toBe(join(sessionManager.getSessionDir(), SPILL_DIR_NAME, filepath.split("/").pop()!));
			expect(filepath.startsWith(join(agentDir, "sessions"))).toBe(true);
		} finally {
			if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
			else process.env[ENV_AGENT_DIR] = previousAgentDir;
		}
	});
});
