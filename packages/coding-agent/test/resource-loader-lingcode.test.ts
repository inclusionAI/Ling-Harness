import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { discoverLingcodeBuiltinExtensions } from "../src/core/extensions/loader.ts";
import { LINGCODE_DEFAULT_EXTENSIONS } from "../src/core/lingcode-extension-policy.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";

// 仅当包内存在 extensions/lingcode 源码目录时才有意义(打包/特殊环境跳过)
const hasBuiltin = discoverLingcodeBuiltinExtensions().length > 0;

const hasSubagent = (loader: DefaultResourceLoader) =>
	loader.getExtensions().extensions.some((e) => /[/\\]subagent[/\\]/.test(String(e.path)));

describe.skipIf(!hasBuiltin)("DefaultResourceLoader LingCode 内置插件加载", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `rl-lc-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		delete process.env.LINGCODE_EXTENSIONS;
		delete process.env.LINGCODE_DISABLE_EXTENSIONS;
	});
	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
		delete process.env.LINGCODE_EXTENSIONS;
		delete process.env.LINGCODE_DISABLE_EXTENSIONS;
	});

	const hasGuard = (loader: DefaultResourceLoader) =>
		loader.getExtensions().extensions.some((e) => e.path.includes("output-anomaly-guard"));

	it("lingcodeExtensions:true → 加载 output-anomaly-guard", async () => {
		const loader = new DefaultResourceLoader({ cwd: tempDir, agentDir: tempDir, lingcodeExtensions: true });
		await loader.reload();
		expect(hasGuard(loader)).toBe(true);
	});

	it("默认(不传) → 基线=默认集(展开到目录里实际存在的项)", async () => {
		const loader = new DefaultResourceLoader({ cwd: tempDir, agentDir: tempDir });
		await loader.reload();
		expect(hasGuard(loader)).toBe(LINGCODE_DEFAULT_EXTENSIONS.has("output-anomaly-guard"));
	});

	it("默认集含 subagent(纯通用委派为基础设施)与其余纪律插件;验证策略不默认", async () => {
		expect(LINGCODE_DEFAULT_EXTENSIONS.has("compact-guard")).toBe(true);
		expect(LINGCODE_DEFAULT_EXTENSIONS.has("output-anomaly-guard")).toBe(true);
		expect(LINGCODE_DEFAULT_EXTENSIONS.has("task")).toBe(true);
		expect(LINGCODE_DEFAULT_EXTENSIONS.has("workflow-prompt")).toBe(true);
		expect(LINGCODE_DEFAULT_EXTENSIONS.has("subagent")).toBe(true);
		const loader = new DefaultResourceLoader({ cwd: tempDir, agentDir: tempDir });
		await loader.reload();
		const paths = loader.getExtensions().extensions.map((e) => String(e.path));
		for (const member of LINGCODE_DEFAULT_EXTENSIONS) {
			expect(
				paths.some((p) => p.includes(`${member}/`)),
				`默认集成员 ${member} 应实际装载`,
			).toBe(true);
		}
	});

	it("lingcodeExtensions:false(--no-lingcode-extensions) → 不加载内置插件(即使 env=1)", async () => {
		process.env.LINGCODE_EXTENSIONS = "1";
		const loader = new DefaultResourceLoader({ cwd: tempDir, agentDir: tempDir, lingcodeExtensions: false });
		await loader.reload();
		expect(hasGuard(loader)).toBe(false);
		expect(loader.getLingcodeExtensionStatus().base).toBe("none");
	});

	it("env LINGCODE_EXTENSIONS=off → 不加载内置插件", async () => {
		process.env.LINGCODE_EXTENSIONS = "off";
		const loader = new DefaultResourceLoader({ cwd: tempDir, agentDir: tempDir });
		await loader.reload();
		expect(hasGuard(loader)).toBe(false);
		expect(loader.getLingcodeExtensionStatus().base).toBe("none");
	});

	it("lingcodeExtensions:true + disableExtensions:[output-anomaly-guard] → 不加载", async () => {
		const loader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir: tempDir,
			lingcodeExtensions: true,
			disableExtensions: ["output-anomaly-guard"],
		});
		await loader.reload();
		expect(hasGuard(loader)).toBe(false);
	});

	it("env LINGCODE_EXTENSIONS=1 → 加载(即使 options 未设)", async () => {
		process.env.LINGCODE_EXTENSIONS = "1";
		const loader = new DefaultResourceLoader({ cwd: tempDir, agentDir: tempDir });
		await loader.reload();
		expect(hasGuard(loader)).toBe(true);
	});

	it("env LINGCODE_DISABLE_EXTENSIONS=output-anomaly-guard → 过滤", async () => {
		process.env.LINGCODE_EXTENSIONS = "1";
		process.env.LINGCODE_DISABLE_EXTENSIONS = "output-anomaly-guard";
		const loader = new DefaultResourceLoader({ cwd: tempDir, agentDir: tempDir });
		await loader.reload();
		expect(hasGuard(loader)).toBe(false);
	});
});

describe.skipIf(!hasBuiltin)("DefaultResourceLoader --enable-extensions 单开白名单", () => {
	let tempDir: string;
	beforeEach(() => {
		tempDir = join(tmpdir(), `rl-en-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		delete process.env.LINGCODE_EXTENSIONS;
		delete process.env.LINGCODE_DISABLE_EXTENSIONS;
		delete process.env.LINGCODE_ENABLE_EXTENSIONS;
	});
	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
		delete process.env.LINGCODE_EXTENSIONS;
		delete process.env.LINGCODE_DISABLE_EXTENSIONS;
		delete process.env.LINGCODE_ENABLE_EXTENSIONS;
	});
	const hasGuard = (loader: DefaultResourceLoader) =>
		loader.getExtensions().extensions.some((e) => e.path.includes("output-anomaly-guard"));
	// task(v2)子目录插件 — 正则锚定 /task/ directory
	const hasTask = (loader: DefaultResourceLoader) =>
		loader.getExtensions().extensions.some((e) => /[/\\]task[/\\]/.test(String(e.path)));

	it("基线全关 + enableExtensions:[output-anomaly-guard] → 只加载 guard", async () => {
		const loader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir: tempDir,
			lingcodeExtensions: false,
			enableExtensions: ["output-anomaly-guard"],
		});
		await loader.reload();
		expect(hasGuard(loader)).toBe(true);
		expect(hasTask(loader)).toBe(false);
	});
	it("基线全关 + enableExtensions:[output-anomaly-guard, task] → 两个都加载(守卫 + 子目录插件)", async () => {
		const loader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir: tempDir,
			lingcodeExtensions: false,
			enableExtensions: ["output-anomaly-guard", "task"],
		});
		await loader.reload();
		expect(hasGuard(loader)).toBe(true);
		expect(hasTask(loader)).toBe(true);
	});
	it("基线全关 + enable + disable 矛盾(enable guard 又 disable guard) → 不加载(disable 胜)", async () => {
		const loader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir: tempDir,
			lingcodeExtensions: false,
			enableExtensions: ["output-anomaly-guard"],
			disableExtensions: ["output-anomaly-guard"],
		});
		await loader.reload();
		expect(hasGuard(loader)).toBe(false);
	});
	it("env LINGCODE_ENABLE_EXTENSIONS=task + env 基线全关 → 只 task", async () => {
		process.env.LINGCODE_EXTENSIONS = "off";
		process.env.LINGCODE_ENABLE_EXTENSIONS = "task";
		const loader = new DefaultResourceLoader({ cwd: tempDir, agentDir: tempDir });
		await loader.reload();
		expect(hasTask(loader)).toBe(true);
		expect(hasGuard(loader)).toBe(false);
	});
	it("enableExtensions:[task] 追加在默认集之上(基线未关时不影响 guard 装载)", async () => {
		const loader = new DefaultResourceLoader({ cwd: tempDir, agentDir: tempDir, enableExtensions: ["task"] });
		await loader.reload();
		expect(hasTask(loader)).toBe(true);
		expect(hasGuard(loader)).toBe(LINGCODE_DEFAULT_EXTENSIONS.has("output-anomaly-guard"));
	});
	it("基线全关 + enableExtensions:[task] → 加载子目录插件 task(按目录名命中)", async () => {
		const loader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir: tempDir,
			lingcodeExtensions: false,
			enableExtensions: ["task"],
		});
		await loader.reload();
		expect(hasTask(loader)).toBe(true);
		expect(hasGuard(loader)).toBe(false);
	});
	it("总开关 + disable task → 不含 task", async () => {
		const loader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir: tempDir,
			lingcodeExtensions: true,
			disableExtensions: ["task"],
		});
		await loader.reload();
		expect(hasTask(loader)).toBe(false);
	});
	it("env LINGCODE_DISABLE_EXTENSIONS=task → 过滤子目录插件", async () => {
		process.env.LINGCODE_EXTENSIONS = "1";
		process.env.LINGCODE_DISABLE_EXTENSIONS = "task";
		const loader = new DefaultResourceLoader({ cwd: tempDir, agentDir: tempDir });
		await loader.reload();
		expect(hasTask(loader)).toBe(false);
	});
	it("总开关 → 不含 opt-in-only 的 verification-v2", async () => {
		const loader = new DefaultResourceLoader({ cwd: tempDir, agentDir: tempDir, lingcodeExtensions: true });
		await loader.reload();
		// verification-v2 是子目录插件, 正则锚定目录名避免前缀误配
		expect(loader.getExtensions().extensions.some((e) => /[/\\]verification-v2[/\\]/.test(String(e.path)))).toBe(
			false,
		);
		expect(hasSubagent(loader)).toBe(true);
	});
	it("总开关 + enableExtensions:[verification-v2] → 显式追加,subagent 保留", async () => {
		const loader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir: tempDir,
			lingcodeExtensions: true,
			enableExtensions: ["verification-v2"],
		});
		await loader.reload();
		expect(hasSubagent(loader)).toBe(true);
		expect(loader.getExtensions().extensions.some((e) => /[/\\]verification-v2[/\\]/.test(String(e.path)))).toBe(
			true,
		);
	});
	it("总开关 + enableExtensions:[写错名] → 失配校验报错(追加语义下名单不再被忽略)", async () => {
		const loader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir: tempDir,
			lingcodeExtensions: true,
			enableExtensions: ["not-a-plugin"],
		});
		await loader.reload();
		expect(loader.getLingcodeEnabledExtensionMismatchErrors().join("\n")).toMatch(/not-a-plugin/);
	});
	it("总开关 + enableExtensions:[pi-subagents] → 已移除名不算失配,降级 warning(升级后旧名不再硬启动失败)", async () => {
		const loader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir: tempDir,
			lingcodeExtensions: true,
			enableExtensions: ["pi-subagents"],
		});
		await loader.reload();
		expect(loader.getLingcodeEnabledExtensionMismatchErrors()).toEqual([]);
		const warnings = loader.getLingcodeRemovedExtensionAliasWarnings();
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toMatch(/pi-subagents/);
		expect(warnings[0]).toMatch(/subagent/);
		// 真正生效集不含死名(不静默映射到 subagent 做实现替换)。
		expect(loader.getLingcodeExtensionStatus().names).not.toContain("pi-subagents");
	});
	it("总开关 + enableExtensions:[verification-gate] → 已移除名 warning 指向 verification-v2", async () => {
		const loader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir: tempDir,
			lingcodeExtensions: true,
			enableExtensions: ["verification-gate"],
		});
		await loader.reload();
		expect(loader.getLingcodeEnabledExtensionMismatchErrors()).toEqual([]);
		const warnings = loader.getLingcodeRemovedExtensionAliasWarnings();
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toMatch(/verification-gate/);
		expect(warnings[0]).toMatch(/verification-v2/);
		expect(loader.getLingcodeExtensionStatus().names).not.toContain("verification-gate");
	});
});
