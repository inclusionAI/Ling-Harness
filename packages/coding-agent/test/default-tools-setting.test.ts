import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgentSessionFromServices, createAgentSessionServices } from "../src/core/agent-session-services.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { type CreateAgentSessionOptions, createAgentSession, type InlineExtension } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

type ToolOptions = Pick<CreateAgentSessionOptions, "tools" | "excludeTools" | "noTools" | "customTools">;

describe("defaultTools setting", () => {
	let tempDir: string;
	let agentDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-default-tools-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(tempDir, "agent");
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	async function createSession(
		defaultTools: string[],
		options: ToolOptions = {},
		extensionFactories: InlineExtension[] = [],
		customToolNames: Array<{ name: string }> = [],
	) {
		const settingsManager = SettingsManager.inMemory({ defaultTools });
		const resourceLoader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir,
			settingsManager,
			extensionFactories,
		});
		await resourceLoader.reload();

		const customTools = [
			...(options.customTools ?? []),
			...customToolNames.map((tool) => ({
				name: tool.name,
				label: tool.name,
				description: tool.name,
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} }),
			})),
		];
		return (
			await createAgentSession({
				cwd: tempDir,
				agentDir,
				model: getModel("anthropic", "claude-sonnet-4-5")!,
				settingsManager,
				sessionManager: SessionManager.inMemory(tempDir),
				resourceLoader,
				...options,
				...(customTools.length > 0 ? { customTools } : {}),
			})
		).session;
	}

	it("uses the configured list as the initial built-in selection", async () => {
		const session = await createSession(["grep", "find"]);

		expect(
			session
				.getAllTools()
				.map((tool) => tool.name)
				.sort(),
		).toEqual(["Bash", "Edit", "Read", "Write", "find", "grep", "ls"]);
		expect(session.getActiveToolNames()).toEqual(["grep", "find"]);
		expect(session.systemPrompt).toContain("- grep:");
		expect(session.systemPrompt).not.toContain("- Read:");
		session.dispose();
	});

	it("keeps extension and SDK custom tools enabled", async () => {
		const session = await createSession(
			["grep"],
			{
				customTools: [
					{
						name: "sdk_tool",
						label: "SDK Tool",
						description: "SDK custom tool",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					},
				],
			},
			[
				(pi) => {
					pi.registerTool({
						name: "static_tool",
						label: "Static Tool",
						description: "Statically registered extension tool",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					});
					pi.on("session_start", () => {
						pi.registerTool({
							name: "dynamic_tool",
							label: "Dynamic Tool",
							description: "Dynamically registered extension tool",
							parameters: Type.Object({}),
							execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
						});
					});
				},
			],
		);
		await session.bindExtensions({});

		expect(session.getActiveToolNames().sort()).toEqual(["dynamic_tool", "grep", "sdk_tool", "static_tool"]);
		expect(session.getAllTools().map((tool) => tool.name)).toEqual(
			expect.arrayContaining(["Read", "dynamic_tool", "sdk_tool", "static_tool"]),
		);
		session.dispose();
	});

	it("preserves explicit tool option precedence", async () => {
		const allowlistedSession = await createSession(["grep"], { tools: ["Read"] });
		expect(allowlistedSession.getActiveToolNames()).toEqual(["Read"]);
		allowlistedSession.dispose();

		const excludedSession = await createSession(["Read", "grep"], { excludeTools: ["Read"] });
		expect(excludedSession.getActiveToolNames()).toEqual(["grep"]);
		excludedSession.dispose();

		const toolLessSession = await createSession(["Read"], { noTools: "all" });
		expect(toolLessSession.getAllTools()).toEqual([]);
		expect(toolLessSession.getActiveToolNames()).toEqual([]);
		toolLessSession.dispose();
	});

	it("matches tool names case-insensitively and supports +name/-name entries", async () => {
		// 文档与既有脚本写小写(历史上是 `read`/`bash`),名字必须按大小写不敏感落到 PascalCase 内置工具上。
		const lowered = await createSession(["bash", "edit"]);
		expect(lowered.getActiveToolNames()).toEqual(["Bash", "Edit"]);
		lowered.dispose();

		const modified = await createSession(["+find", "-Write"]);
		expect(modified.getActiveToolNames()).toEqual(["Read", "Bash", "Edit", "find"]);
		modified.dispose();
	});

	it("supports +name/-name modifiers in --tools", async () => {
		const session = await createSession(["Read", "Bash", "Edit", "Write"], { tools: ["+find", "+ls", "-Bash"] });
		expect(session.getActiveToolNames()).toEqual(["Read", "Edit", "Write", "find", "ls"]);
		session.dispose();
	});

	it("rejects +name/-name entries in excludeTools", async () => {
		await expect(createSession([], { excludeTools: ["-Write"] })).rejects.toThrow(
			"exclude lists take plain tool names or * patterns",
		);
	});

	it("activates only the exact-case tool when two names differ only by case", async () => {
		// 大小写不敏感匹配器扫注册表会把内置 Read 与自定义 read 一起激活。
		const custom = { name: "read" };
		const lower = await createSession([], { tools: ["read"] }, [], [custom]);
		expect(lower.getActiveToolNames()).toEqual(["read"]);
		lower.dispose();

		const upper = await createSession([], { tools: ["Read"] }, [], [custom]);
		expect(upper.getActiveToolNames()).toEqual(["Read"]);
		upper.dispose();

		const pattern = await createSession([], { tools: ["re*"] }, [], [custom]);
		expect(pattern.getActiveToolNames().sort()).toEqual(["Read", "read"]);
		pattern.dispose();
	});

	it("rejects mixed and patterned +name/-name entries", async () => {
		await expect(createSession([], { tools: ["Read", "+find"] })).rejects.toThrow(
			"tool names cannot be mixed with +name or -name entries",
		);
		await expect(createSession([], { tools: ["+g*"] })).rejects.toThrow(
			"+name and -name entries take exact tool names, not patterns: +g*",
		);
	});

	it("accepts patterns in --tools and --exclude-tools", async () => {
		const allowlisted = await createSession([], { tools: ["Read", "g*"] });
		expect(allowlisted.getActiveToolNames().sort()).toEqual(["Read", "grep"]);
		allowlisted.dispose();

		const excluded = await createSession(["Read", "Bash", "Write", "find", "ls"], { excludeTools: ["*e*"] });
		expect(excluded.getActiveToolNames()).toEqual(["Bash", "find", "ls"]);
		excluded.dispose();
	});

	it("activates tools newly added to defaultTools on reload", async () => {
		const settingsManager = SettingsManager.create(tempDir, agentDir);
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["Read", "Bash"] }));
		await settingsManager.reload();
		const resourceLoader = new DefaultResourceLoader({ cwd: tempDir, agentDir, settingsManager });
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir,
			model: getModel("anthropic", "claude-sonnet-4-5")!,
			settingsManager,
			sessionManager: SessionManager.inMemory(tempDir),
			resourceLoader,
		});
		expect(session.getActiveToolNames()).toEqual(["Read", "Bash"]);

		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["Read", "Bash", "grep"] }));
		await session.reload();

		expect(session.getActiveToolNames()).toEqual(["Read", "Bash", "grep"]);
		session.dispose();
	});

	it("applies through service-based session creation", async () => {
		const settingsManager = SettingsManager.inMemory({ defaultTools: ["ls"] });
		const services = await createAgentSessionServices({ cwd: tempDir, agentDir, settingsManager });
		const { session } = await createAgentSessionFromServices({
			services,
			sessionManager: SessionManager.inMemory(tempDir),
			model: getModel("anthropic", "claude-sonnet-4-5")!,
		});

		expect(
			session
				.getAllTools()
				.map((tool) => tool.name)
				.sort(),
		).toEqual(["Bash", "Edit", "Read", "Write", "find", "grep", "ls"]);
		expect(session.getActiveToolNames()).toEqual(["ls"]);
		session.dispose();
	});
});
