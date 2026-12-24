// compact-guard 经真实 DefaultResourceLoader 装载的集成测试:
// ExtensionAPI.registerCompactGuardBridge 暴露面有任何问题(方法名写错、未挂上、
// 工厂静默 no-op)时,compact-guard.test.ts 手写 pi 对象的用例不会变红——只有这里
// 能拦住「名义装载成功、桥未注册」的静默失效。
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetCompactGuardBridgeForTest, getCompactGuardBridge } from "@earendil-works/pi-agent-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { discoverLingcodeBuiltinExtensions } from "../src/core/extensions/loader.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";

// 仅当包内存在 extensions/lingcode 源码目录时才有意义(打包/特殊环境跳过)
const hasBuiltin = discoverLingcodeBuiltinExtensions().length > 0;

describe.skipIf(!hasBuiltin)("DefaultResourceLoader compact-guard bridge registration", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `rl-cg-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		_resetCompactGuardBridgeForTest();
		delete process.env.LINGCODE_EXTENSIONS;
	});
	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
		_resetCompactGuardBridgeForTest();
		delete process.env.LINGCODE_EXTENSIONS;
	});

	it("默认(不传) → 插件装载(默认集), 桥已注册", async () => {
		expect(getCompactGuardBridge()).toBeUndefined();
		const loader = new DefaultResourceLoader({ cwd: tempDir, agentDir: tempDir });
		await loader.reload();
		expect(loader.getExtensions().extensions.some((e) => e.path.includes("compact-guard"))).toBe(true);
		expect(getCompactGuardBridge()).toBeDefined();
		expect(typeof getCompactGuardBridge()?.resolveSummarization).toBe("function");
	});

	it("enableExtensions:[compact-guard] → 经真实 loader 装载,桥已注册", async () => {
		expect(getCompactGuardBridge()).toBeUndefined();
		const loader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir: tempDir,
			enableExtensions: ["compact-guard"],
		});
		await loader.reload();
		expect(loader.getExtensions().extensions.some((e) => e.path.includes("compact-guard"))).toBe(true);
		expect(getCompactGuardBridge()).toBeDefined();
	});

	it("--no-lingcode-extensions → 插件不装载,桥未注册(no-op 语义)", async () => {
		const loader = new DefaultResourceLoader({ cwd: tempDir, agentDir: tempDir, lingcodeExtensions: false });
		await loader.reload();
		expect(loader.getExtensions().extensions.some((e) => e.path.includes("compact-guard"))).toBe(false);
		expect(getCompactGuardBridge()).toBeUndefined();
	});
});
