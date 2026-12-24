import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { complete, resetApiProviders } from "@earendil-works/pi-ai/compat";
import { describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";

/** Cloudflare AI Gateway compat 端点的 ModelRuntime 级 materialization 测试(恢复重指向版)。
 *
 * 旧版钉死 builtin 目录模型 `workers-ai/@cf/moonshotai/kimi-k2.6`,vendored 快照无此模型
 * 后被直接删除而非迁移,ModelRuntime → provider client 的端点 materialization
 * (baseUrl {CLOUDFLARE_*} 占位符展开 + cf-aig-authorization/null Authorization 装配)零覆盖。
 * 重指向方式: 经 models.json provider 级 baseUrl 覆盖成 compat 模板 URL,配目录内必有模型
 * (gpt-5.5, provider 默认,存在性由 model-resolver 默认目录守卫测试保证)—— URL 展开与
 * 认证装配在同一 dispatch 链(composeModelProvider → base.streamSimple →
 * cloudflareStreams)上验证,不随快照起伏。openai-completions(/compat 通道本体)的
 * dispatch wiring 由 provider 注册表三 API 钉死(cloudflare-ai-gateway.ts,对齐上游)保证。 */

interface CapturedRequest {
	url: string;
	headers: Headers;
}

function createCapturingFetch(): { fetch: typeof globalThis.fetch; requests: CapturedRequest[] } {
	const requests: CapturedRequest[] = [];
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		requests.push({ url: request.url, headers: request.headers });
		const event = {
			type: "response.completed",
			sequence_number: 0,
			response: {
				id: "resp_cfcompat_test",
				status: "completed",
				output: [],
				usage: {
					input_tokens: 1,
					output_tokens: 1,
					total_tokens: 2,
					input_tokens_details: { cached_tokens: 0 },
				},
			},
		};
		return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	};
	return { fetch, requests };
}

const CLOUDFLARE_COMPAT_BASE_URL =
	"https://gateway.ai.cloudflare.com/v1/{CLOUDFLARE_ACCOUNT_ID}/{CLOUDFLARE_GATEWAY_ID}/compat";

async function createCloudflareRuntime(): Promise<{ modelRuntime: ModelRuntime; modelRegistry: ModelRegistry }> {
	const authStorage = AuthStorage.inMemory();
	await authStorage.modify("cloudflare-ai-gateway", async () => ({
		type: "api_key",
		key: "test-token",
		env: {
			CLOUDFLARE_ACCOUNT_ID: "test-account",
			CLOUDFLARE_GATEWAY_ID: "test-gateway",
		},
	}));
	// provider 级 baseUrl 覆盖: 全部 gateway 模型走 compat 模板 URL,占位符经
	// cloudflareStreams(value 来自 auth storage 的 env)materialize。
	const dir = mkdtempSync(join(tmpdir(), "cf-compat-models-"));
	writeFileSync(
		join(dir, "models.json"),
		JSON.stringify({ providers: { "cloudflare-ai-gateway": { baseUrl: CLOUDFLARE_COMPAT_BASE_URL } } }),
	);
	const modelRuntime = await ModelRuntime.create({ credentials: authStorage, modelsPath: join(dir, "models.json") });
	return { modelRuntime, modelRegistry: new ModelRegistry(modelRuntime) };
}

describe("ModelRuntime Cloudflare compat endpoint materialization", () => {
	it("materializes the compat endpoint and gateway auth through ModelRuntime streaming", async () => {
		const { modelRuntime } = await createCloudflareRuntime();
		const model = modelRuntime.getModel("cloudflare-ai-gateway", "gpt-5.5");
		expect(model).toBeDefined();

		resetApiProviders();
		const { fetch, requests } = createCapturingFetch();
		const result = await modelRuntime.completeSimple(model!, { messages: [] }, { fetch });

		expect(result.stopReason, result.errorMessage).toBe("stop");
		expect(requests).toHaveLength(1);
		expect(requests[0].url).toBe("https://gateway.ai.cloudflare.com/v1/test-account/test-gateway/compat/responses");
		expect(requests[0].url).not.toContain("{CLOUDFLARE");
		expect(requests[0].headers.get("cf-aig-authorization")).toBe("Bearer test-token");
	});

	it("materializes the compat endpoint after extension-style auth resolution", async () => {
		const { modelRegistry } = await createCloudflareRuntime();
		const model = modelRegistry.find("cloudflare-ai-gateway", "gpt-5.5");
		expect(model).toBeDefined();

		resetApiProviders();
		const auth = await modelRegistry.getApiKeyAndHeaders(model!);
		expect(auth.ok).toBe(true);
		if (!auth.ok) throw new Error(auth.error);
		expect(auth.headers).toMatchObject({
			"cf-aig-authorization": "Bearer test-token",
			Authorization: null,
			"x-api-key": null,
		});
		// 占位符 env 一并从 auth resolution 交出到 stream options。
		expect(auth.env).toMatchObject({ CLOUDFLARE_ACCOUNT_ID: "test-account", CLOUDFLARE_GATEWAY_ID: "test-gateway" });

		const { fetch, requests } = createCapturingFetch();
		const result = await complete(model!, { messages: [] }, { ...auth, fetch });

		expect(result.stopReason, result.errorMessage).toBe("stop");
		expect(requests).toHaveLength(1);
		expect(requests[0].url).toBe("https://gateway.ai.cloudflare.com/v1/test-account/test-gateway/compat/responses");
		expect(requests[0].headers.get("cf-aig-authorization")).toBe("Bearer test-token");
		expect(requests[0].headers.has("authorization")).toBe(false);
		expect(requests[0].headers.has("x-api-key")).toBe(false);
	});
});
