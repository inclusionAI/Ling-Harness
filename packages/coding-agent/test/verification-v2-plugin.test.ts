// verification-v2 插件装载冒烟:工具注册形状 + 三条不建会话的早退路径(离线性,不烧模型)。
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classifyReport } from "../extensions/lingcode/verification-v2/classify.ts";
import verificationV2 from "../extensions/lingcode/verification-v2/index.ts";
import { renderAuditResult } from "../extensions/lingcode/verification-v2/render.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).toString();
}

interface Captured {
	tool?: ToolDefinition;
	followUps: string[];
	handlers: Map<string, (event: unknown, ctx: ExtensionContext) => unknown>;
}

function loadPlugin(): Captured {
	const captured: Captured = { followUps: [], handlers: new Map() };
	const pi = {
		getAllTools: () => [],
		on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => {
			captured.handlers.set(event, handler);
		},
		registerTool: (tool: ToolDefinition) => {
			captured.tool = tool;
		},
		sendMessage: (message: { content?: Array<{ text?: string }> }) => {
			captured.followUps.push(message.content?.[0]?.text ?? "");
		},
		events: { on: () => {}, emit: () => {} },
	} as unknown as ExtensionAPI;
	verificationV2(pi);
	return captured;
}

function makeContext(cwd: string): ExtensionContext {
	return {
		cwd,
		mode: "tui",
		hasUI: true,
		model: undefined,
		thinkingLevel: undefined,
		sessionManager: {
			getBranch: () => [],
			getEntries: () => [],
			getSessionFile: () => undefined,
		},
		modelRegistry: { getAvailable: () => [], find: () => undefined },
		ui: {},
		isIdle: () => true,
		isProjectTrusted: () => true,
		signal: undefined,
		abort: () => {},
		hasPendingMessages: () => false,
		shutdown: () => {},
		getContextUsage: () => undefined,
		compact: () => {},
		getSystemPrompt: () => "",
	} as unknown as ExtensionContext;
}

async function run(tool: ToolDefinition, cwd: string, params: Record<string, unknown>) {
	const execute = tool.execute;
	return execute("call-1", params, undefined, undefined, makeContext(cwd));
}

describe("verification-v2 插件", () => {
	let cwd = "";

	beforeEach(() => {
		cwd = fs.mkdtempSync(path.join(os.tmpdir(), "verify2-plugin-"));
		git(cwd, ["init", "-q"]);
		git(cwd, ["config", "user.email", "t@t"]);
		git(cwd, ["config", "user.name", "t"]);
		fs.writeFileSync(path.join(cwd, "a.ts"), "export const a = 1;\n");
		git(cwd, ["add", "a.ts"]);
		git(cwd, ["commit", "-qm", "base"]);
	});

	afterEach(() => {
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it("注册 AuditSpec 工具与主 agent 契约", () => {
		const captured = loadPlugin();
		expect(captured.tool?.name).toBe("AuditSpec");
		expect(captured.tool?.parameters).toBeTruthy();
		expect((captured.tool?.promptGuidelines ?? []).length).toBeGreaterThan(0);
		expect(captured.handlers.has("session_start")).toBe(true);
		expect(captured.handlers.has("before_agent_start")).toBe(true);
		expect(captured.handlers.has("turn_end")).toBe(true);
	});

	it("无改动 → 不建会话,直接说没什么可审", async () => {
		const captured = loadPlugin();
		const tool = captured.tool;
		expect(tool).toBeDefined();
		// 显式 base_ref:无锚点/upstream 时工具会先拒猜(见 change-set 单测),这里只验无改动早退。
		const result = await run(tool!, cwd, { description: "smoke", base_ref: "HEAD" });
		const text = (result.content?.[0] as { text?: string }).text ?? "";
		expect(text).toContain("Nothing to review");
		expect((result.details as { files?: number })?.files).toBe(0);
	});

	it('非 git 目录 → snapshot 降级:晚拍基线 + 空差集 → 没什么可审(旧"Cannot review"契约已由 no-git 降级取代)', async () => {
		// no-git 快照降级的完整行为见 verification-v2-snapshot.test.ts;此处只保留插件冒烟级断言。
		const captured = loadPlugin();
		const plain = fs.mkdtempSync(path.join(os.tmpdir(), "verify2-plugin-plain-"));
		try {
			const result = await run(captured.tool!, plain, { description: "smoke" });
			const text = (result.content?.[0] as { text?: string }).text ?? "";
			expect(text).toContain("Nothing to review since the session started");
			expect(text).not.toContain("Cannot review");
		} finally {
			fs.rmSync(plain, { recursive: true, force: true });
		}
	});

	it('gate:"Nothing to review" 不烧 head,之后同一 HEAD 的未提交改动照常提示(且只提示一次)', async () => {
		const captured = loadPlugin();
		const ctx = makeContext(cwd);
		const textTurn = {
			message: { role: "assistant", stopReason: "endTurn", content: [{ type: "text", text: "done" }] },
		};
		captured.handlers.get("session_start")?.({}, ctx);
		await run(captured.tool!, cwd, { description: "smoke" });
		expect(captured.followUps).toHaveLength(0);

		fs.writeFileSync(path.join(cwd, "a.ts"), "export const a = 2;\n");
		await captured.handlers.get("turn_end")?.(textTurn, ctx);
		expect(captured.followUps).toHaveLength(1);
		expect(captured.followUps[0]).toContain("not been reviewed");

		// 同一 head 第二次收尾 turn:headSha 短路,不重复提示
		await captured.handlers.get("turn_end")?.(textTurn, ctx);
		expect(captured.followUps).toHaveLength(1);
	});

	it("gate:每会话自动 nudge ≤1 次 —— 换新 head 也不重复提示", async () => {
		const captured = loadPlugin();
		const ctx = makeContext(cwd);
		const textTurn = {
			message: { role: "assistant", stopReason: "endTurn", content: [{ type: "text", text: "done" }] },
		};
		captured.handlers.get("session_start")?.({}, ctx);
		await run(captured.tool!, cwd, { description: "smoke" });

		fs.writeFileSync(path.join(cwd, "a.ts"), "export const a = 2;\n");
		await captured.handlers.get("turn_end")?.(textTurn, ctx);
		expect(captured.followUps).toHaveLength(1);

		// 提交换新 head 后再有未审改动:head/promptsHeads 判定都放行,但会话级 nudge 已用掉
		git(cwd, ["add", "a.ts"]);
		git(cwd, ["commit", "-qm", "second"]);
		fs.writeFileSync(path.join(cwd, "b.ts"), "export const b = 1;\n");
		await captured.handlers.get("turn_end")?.(textTurn, ctx);
		expect(captured.followUps).toHaveLength(1);
	});

	it("gate:空转收尾(无改动)不消耗唯一一次自动 nudge", async () => {
		const captured = loadPlugin();
		const ctx = makeContext(cwd);
		const textTurn = {
			message: { role: "assistant", stopReason: "endTurn", content: [{ type: "text", text: "done" }] },
		};
		captured.handlers.get("session_start")?.({}, ctx);
		// 尚无任何改动时的自然收尾:不得扣掉 nudge 预算
		await captured.handlers.get("turn_end")?.(textTurn, ctx);
		expect(captured.followUps).toHaveLength(0);

		fs.writeFileSync(path.join(cwd, "a.ts"), "export const a = 2;\n");
		await captured.handlers.get("turn_end")?.(textTurn, ctx);
		expect(captured.followUps).toHaveLength(1);
		expect(captured.followUps[0]).toContain("not been reviewed");
	});
});

// ---------- 回归:派发压制的 details 形状(不得渲染成绿 ✓ clear) ----------
describe("压制态渲染形状", () => {
	const fakeTheme = (captured: string[]) => ({
		fg: (_name: string, s: string) => {
			captured.push(s);
			return s;
		},
		bold: (s: string) => s,
	});

	it("fast-return 带 blocked result → ✗,无 result 的回退才是 ✓ clear", async () => {
		const noResult: string[] = [];
		renderAuditResult({ content: [], details: { digest: "d" } }, false, fakeTheme(noResult));
		expect(noResult).toContain("✓"); // 旧回退语义(Render 的 fallback 契约)

		const capped: string[] = [];
		const cappedResult = classifyReport({
			blockedReason: "review time budget exhausted (5400s spent this round, budget 5400s)",
		});
		expect(cappedResult.action).toBe("blocked");
		renderAuditResult(
			{
				content: [],
				details: { digest: "This round of work already spent its review budget…", result: cappedResult },
			},
			false,
			fakeTheme(capped),
		);
		expect(capped).toContain("✗");
		expect(capped).not.toContain("✓");
	});
});

// ---------- 同批并行越 cap 的结构锚(AuditSpec 必须串行) ----------
describe("AuditSpec 串行执行", () => {
	it("注册携带 executionMode=sequential —— pi 批内默认并行,计数点在 await 后需串行保护", () => {
		const captured = loadPlugin();
		expect((captured.tool as { executionMode?: string }).executionMode).toBe("sequential");
	});
});
