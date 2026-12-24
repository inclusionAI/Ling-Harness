// verification-v2 gate nudge:审计跑过但没拿到结论(创建失败/blocked)的身份不再提示。
// 审计超时后,gate nudge 把主 agent 又送回一次同样的调用,再烧一份额度。nudge 本身是
// 每会话一次的预算(见 verification-v2-plugin.test.ts),所以缺陷不在次数,而在"审计刚失败"
// 这个身份上仍然算作"还没审过"。
//
// 离线:session 工厂被 mock 成必失败,不建真会话、不读模型、不烧 token。
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../extensions/lingcode/verification-v2/session.ts", () => ({
	createAuditSession: async () => {
		throw new Error("environment unavailable");
	},
	enterChildCreation: () => {},
	exitChildCreation: () => {},
}));

import verificationV2 from "../extensions/lingcode/verification-v2/index.ts";

function git(cwd: string, args: string[]): void {
	execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"] });
}

interface Captured {
	followUps: string[];
	handlers: Map<string, (event: unknown, ctx: ExtensionContext) => unknown>;
	tool?: ToolDefinition;
}

function loadPlugin(): Captured {
	const captured: Captured = { followUps: [], handlers: new Map() };
	const pi = {
		getAllTools: () => [] as Array<{ name: string }>,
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
		sessionManager: { getBranch: () => [], getEntries: () => [], getSessionFile: () => undefined },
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

const textTurn = {
	message: { role: "assistant", stopReason: "endTurn", content: [{ type: "text", text: "done" }] },
};

describe("verification-v2 gate nudge(失败审计)", () => {
	let cwd = "";

	beforeEach(() => {
		cwd = fs.mkdtempSync(path.join(os.tmpdir(), "verify2-nudge-failed-"));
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

	it("没试过审计 → 收尾 turn 照常提示(对照)", async () => {
		const captured = loadPlugin();
		const ctx = makeContext(cwd);
		captured.handlers.get("session_start")?.({}, ctx);
		fs.writeFileSync(path.join(cwd, "a.ts"), "export const a = 2;\n");
		await captured.handlers.get("turn_end")?.(textTurn, ctx);
		expect(captured.followUps).toHaveLength(1);
		expect(captured.followUps[0]).toContain("not been reviewed");
	});

	it("审计在该 head 上失败 → 不再提示;换 head 后恢复提示", async () => {
		const captured = loadPlugin();
		const ctx = makeContext(cwd);
		captured.handlers.get("session_start")?.({}, ctx);
		fs.writeFileSync(path.join(cwd, "a.ts"), "export const a = 2;\n");

		const result = await captured.tool!.execute("call-1", { description: "smoke" }, undefined, undefined, ctx);
		expect((result.content?.[0] as { text?: string }).text ?? "").toContain("Failed to create the reviewer session");
		expect(result.isError).toBe(true);

		// 同一 head:刚失败过,收尾不再把主 agent 送回同一次调用。
		await captured.handlers.get("turn_end")?.(textTurn, ctx);
		expect(captured.followUps).toHaveLength(0);

		// 换 head 是新的身份:压制按身份收敛,不消耗全场唯一一次 nudge。
		git(cwd, ["add", "a.ts"]);
		git(cwd, ["commit", "-qm", "second"]);
		fs.writeFileSync(path.join(cwd, "b.ts"), "export const b = 1;\n");
		await captured.handlers.get("turn_end")?.(textTurn, ctx);
		expect(captured.followUps).toHaveLength(1);
	});
});
