// 验证 agent-session [timing:tool] 日志经 logRawStderrLine 路由到 process.stderr。
// 靠 extension 注册一个 trivial echo_tool + faux provider 第一响应带 toolCall、第二响应纯文本收尾,
// 走 sdk 真实路径触发 tool_execution_start→tool_execution_end, agent-session 在 end 时打 [timing:tool]。

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "../model-runtime-test-utils.ts";

describe("agent-session [timing:tool] 走 stderr 写器", () => {
	let errSpy: ReturnType<typeof vi.spyOn>;
	let tempDir: string;
	beforeEach(() => {
		errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		tempDir = mkdtempSync(join(tmpdir(), "pi-timing-tool-"));
	});
	afterEach(() => {
		errSpy.mockRestore();
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
		delete process.env.PI_TIMING;
	});

	test("[timing:tool] 在 tool 执行后打出, 含 tool/toolCallId/ms/isError", async () => {
		process.env.PI_TIMING = "1";
		const fauxProvider = registerFauxProvider({});
		const toolCallBlock = { type: "toolCall", id: "tc-echo", name: "echo_tool", arguments: {} } as const;
		fauxProvider.setResponses([
			fauxAssistantMessage([toolCallBlock, fauxText("calling echo")], { stopReason: "toolUse" }),
			fauxAssistantMessage("done", { stopReason: "stop" }),
		]);
		const model = fauxProvider.getModel();

		const authStorage = AuthStorage.inMemory();
		await authStorage.modify(model.provider, async () => ({ type: "api_key", key: "faux-key" }));
		const modelRegistry = await createInMemoryModelRegistry(authStorage);
		modelRegistry.registerProvider(model.provider, {
			baseUrl: model.baseUrl,
			apiKey: "faux-key",
			api: fauxProvider.api,
			models: fauxProvider.models.map((m) => ({
				id: m.id,
				name: m.name,
				api: m.api,
				reasoning: m.reasoning,
				input: m.input,
				cost: m.cost,
				contextWindow: m.contextWindow,
				maxTokens: m.maxTokens,
				baseUrl: m.baseUrl,
			})),
		});

		const agentDir = join(tempDir, "agent");
		const settingsManager = SettingsManager.create(tempDir, agentDir);
		const resourceLoader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir,
			settingsManager,
			extensionFactories: [
				(pi: any) => {
					pi.registerTool({
						name: "echo_tool",
						label: "Echo",
						description: "echo for timing test",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					});
				},
			],
		});
		await resourceLoader.reload();

		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir,
			modelRuntime: getModelRuntime(modelRegistry),
			model,
			settingsManager,
			sessionManager: SessionManager.inMemory(),
			resourceLoader,
		});

		try {
			await session.prompt("run echo");
			const calls = errSpy.mock.calls.map((c: any) => String(c[0]));
			const toolLine = calls.find((s: string) => s.startsWith("[timing:tool]"));
			expect(toolLine).toBeDefined();
			// `recorded=` carries the monotonic execution time stored on the tool result (the same value
			// the bash renderer and session JSON report); `ms=` is the wall-clock delta for comparison.
			expect(toolLine).toMatch(
				/\[timing:tool\] turn=\d+ toolCallId=tc-echo tool=echo_tool ms=\d+ recorded=\d+ms isError=false/,
			);
		} finally {
			session.dispose();
		}
	});
});
