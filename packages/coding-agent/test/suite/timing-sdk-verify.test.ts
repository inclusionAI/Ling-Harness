// 移植自早期版本 test/suite/timing-sdk-verify.test.ts, 适配 dev:
// timing 日志在 dev 走 logRawStderrLine → process.stderr.write(同步直写), 故 spy 拦 process.stderr.write 而非 console.error。
// 用 faux provider(免真 API key) 让 sdk 层 baseStreamFn 真实跑, 验证 [api]/[timing:connect]/[timing:response] 路由到写器。

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "../model-runtime-test-utils.ts";

describe("sdk baseStreamFn timing logs (走 stderr 写器)", () => {
	let errSpy: ReturnType<typeof vi.spyOn>;
	beforeEach(() => {
		errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	});
	afterEach(() => {
		errSpy.mockRestore();
	});

	test("[api] + [timing:connect] + [timing:response] 经 logRawStderrLine 路由到 process.stderr", async () => {
		process.env.PI_TIMING = "1";
		const tempDir = mkdtempSync(join(tmpdir(), "pi-sdk-timing-"));
		const fauxProvider = registerFauxProvider({});
		fauxProvider.setResponses([fauxAssistantMessage("Done.")]);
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

		const { session } = await createAgentSession({
			cwd: tempDir,
			modelRuntime: getModelRuntime(modelRegistry),
			model,
			settingsManager: SettingsManager.inMemory(),
			sessionManager: SessionManager.inMemory(),
		});

		try {
			await session.prompt("say done");
			const calls = errSpy.mock.calls.map((c: any) => String(c[0]));
			const api = calls.filter((s: string) => s.startsWith("[api] request start"));
			const connect = calls.filter((s: string) => s.startsWith("[timing:connect]"));
			const response = calls.filter((s: string) => s.startsWith("[timing:response]"));
			expect(api.length).toBeGreaterThanOrEqual(1);
			expect(connect.length).toBeGreaterThanOrEqual(1);
			expect(response.length).toBeGreaterThanOrEqual(1);
			expect(api[0]).toMatch(/\[api\] request start model=\S+ timeout=\d+ms/);
			expect(connect[0]).toMatch(/\[timing:connect\] turn=\d+ ms=\d+/);
			expect(response[0]).toMatch(/\[timing:response\] turn=\d+ status=\S+ ms=\d+/);
		} finally {
			session.dispose();
			delete process.env.PI_TIMING;
		}
	});
});
