/**
 * LingCode: output-guard bridge 会话级回退装载测试。
 * 子代理 AgentSession(noExtensions)无 output_check handler —— 配置 useOutputGuardBridge 时
 * _installOutputAnomalyHook 从 bridge 装守卫; guard 未启用(未注册 bridge)→ 不装, 行为与不装完全一致。
 */
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import {
	_resetOutputGuardBridgeForTest,
	getOutputGuardBridge,
	type OutputGuardBridge,
	registerOutputGuardBridge,
} from "../src/core/output-guard-bridge.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

function assistantMsg(content: any[], stopReason = "stop"): any {
	return {
		role: "assistant",
		content,
		stopReason,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}
const text = (t: string) => ({ type: "text", text: t });

let tempDir: string;
let agentDir: string;

async function createSession(opts: { useOutputGuardBridge?: boolean }) {
	const settingsManager = SettingsManager.create(tempDir, agentDir);
	const sessionManager = SessionManager.inMemory();
	const authStorage = AuthStorage.create(join(agentDir, "auth.json"));
	await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
	const modelRuntime = await ModelRuntime.create({
		credentials: authStorage,
		modelsPath: join(agentDir, "models.json"),
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd: tempDir,
		agentDir,
		settingsManager,
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: tempDir,
		agentDir,
		model: getModel("anthropic", "claude-sonnet-4-5")!,
		settingsManager,
		sessionManager,
		modelRuntime,
		resourceLoader,
		useOutputGuardBridge: opts.useOutputGuardBridge,
	});
	return session;
}

describe("AgentSession output-guard bridge 回退装载", () => {
	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-lc-bridge-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(tempDir, "agent");
		mkdirSync(agentDir, { recursive: true });
		_resetOutputGuardBridgeForTest();
	});
	afterEach(() => {
		if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
		_resetOutputGuardBridgeForTest();
	});

	const bridge: OutputGuardBridge = {
		createHandler: (meta) => {
			return (message, ctx) => {
				// 假守卫: 无 toolCall → retry(ctx 须带 bridge 附加的 sessionId)
				if (!(message.content ?? []).some((b) => b.type === "toolCall")) {
					return { retry: true, retryHint: `session=${ctx.sessionId}|label=${meta.sessionId}` };
				}
				return undefined;
			};
		},
	};

	it("注册 bridge + useOutputGuardBridge:true → 钩子装载, ctx 带会话 sessionId", async () => {
		registerOutputGuardBridge(bridge);
		const session = await createSession({ useOutputGuardBridge: true });
		expect(typeof session.agent.onAssistantResponse).toBe("function");
		const sid = session.sessionManager.getSessionId();
		const r = await session.agent.onAssistantResponse?.(assistantMsg([text("only talk")]), {
			signal: undefined,
			messageLength: 4,
		});
		expect(r?.retry).toBe(true);
		// bridge 收到完整 sessionId; guard 侧自行截断作显示标签(此处假实现原样透传)
		expect(r?.retryHint).toBe(`session=${sid}|label=${sid}`);
		const r2 = await session.agent.onAssistantResponse?.(
			assistantMsg([
				{ ...text("done"), type: "text" },
				{ type: "toolCall", id: "t", name: "Bash", arguments: {} },
			]),
			{
				signal: undefined,
				messageLength: 4,
			},
		);
		expect(r2).toBeUndefined();
		session.dispose();
	});

	it("未注册 bridge(guard 未启用) + useOutputGuardBridge:true → 不装钩子(零行为)", async () => {
		expect(getOutputGuardBridge()).toBeUndefined();
		const session = await createSession({ useOutputGuardBridge: true });
		expect(session.agent.onAssistantResponse).toBeUndefined();
		session.dispose();
	});

	it("注册 bridge 但未开 useOutputGuardBridge(main 会话默认)→ 不装钩子", async () => {
		registerOutputGuardBridge(bridge);
		const session = await createSession({});
		expect(session.agent.onAssistantResponse).toBeUndefined();
		session.dispose();
	});
});
