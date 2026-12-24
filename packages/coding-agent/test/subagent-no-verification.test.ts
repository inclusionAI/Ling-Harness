// 剥离回归: subagent 剥离 verification 后的角色面。
// 断言:无内置 verification 角色;Agent 工具派发 subagent_type=verification 落
// "Unknown subagent_type" 错误(普通未知角色路径,无快照/无 verdict 特权);
// 用户自定义 .md 仍可覆盖任意名字 —— 但叫 verification 也只是普通角色。

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { BUILTIN_AGENTS } from "../extensions/lingcode/subagent/agents.ts";

describe("subagent 剥离 verification(剥离回归)", () => {
	it("BUILTIN_AGENTS 只剩 general-purpose / Explore,无 verification", () => {
		expect(BUILTIN_AGENTS.map((a) => a.name).sort()).toEqual(["Explore", "general-purpose"]);
	});

	it("角色正文零 verification 协议物件(迁 gate 的按字面口径)", () => {
		for (const agent of BUILTIN_AGENTS) {
			for (const token of ["VERDICT", "CLAIMS", "COVERAGE:", "**Command run:**", "AUDIT: aligned"]) {
				expect(agent.systemPrompt, `${agent.name} 不含 ${token}`).not.toContain(token);
			}
		}
	});

	it("Agent 工具的 subagent_type=verification → 按未知角色处理(无验证特权路径)", async () => {
		// 环境隔离:用户级 agent 目录都从 HOME 或 LINGCODE_CODING_AGENT_DIR 动态解析 ——
		// 两键均指向临时目录,宿主机上的自定义 agent 定义不会泄进发现结果。
		// project 级目录由 findNearestDir 自 cwd 向上收敛,临时目录无 .git 祖先即安全。
		const home = mkdtempSync(join(tmpdir(), "subagent-no-verification-"));
		vi.stubEnv("HOME", home);
		vi.stubEnv("LINGCODE_CODING_AGENT_DIR", join(home, "agent"));
		try {
			vi.resetModules();
			type FakeTool = {
				name: string;
				execute: (
					id: string,
					params: unknown,
					signal: undefined,
					onUpdate: undefined,
					ctx: { cwd: string },
				) => Promise<unknown>;
			};
			const tools: FakeTool[] = [];
			const handlers: Record<string, Array<(e: unknown) => void>> = {};
			// 最小 ExtensionAPI 面(subagent 只触达这些);经 unknown 收窄成接口,
			// mock 不必补其余 25+ 字段。
			const pi = {
				events: { on: () => () => {} },
				on: (evt: string, h: (e: unknown) => void) => {
					if (!handlers[evt]) handlers[evt] = [];
					handlers[evt].push(h);
				},
				registerTool: (t: FakeTool) => tools.push(t),
				getAllTools: () => [{ name: "Agent" }],
				sendMessage: () => {},
				// TUI 展示面注册:本测试不触达,no-op 满足装载期调用。
				registerMessageRenderer: () => {},
				registerCommand: () => {},
				registerShortcut: () => {},
			} as unknown as ExtensionAPI;
			const mod = await import("../extensions/lingcode/subagent/index.ts");
			mod.default(pi);
			// 真派发一次:未知角色走早期错误返回(不建子会话),把"按未知角色处理"从
			// 静态面的推断变成对 dispatch 结果的断言。
			const agentTool = tools.find((t) => t.name === "Agent");
			expect(agentTool).toBeDefined();
			const result = (await agentTool!.execute(
				"test-call",
				{ subagent_type: "verification", prompt: "re-check finished work" },
				undefined,
				undefined,
				{ cwd: home },
			)) as {
				isError: boolean;
				content: Array<{ text: string }>;
			};
			expect(result.isError).toBe(true);
			expect(result.content[0].text).toContain('Unknown subagent_type "verification"');
			// 角色发现面(用户级目录已隔离):verification 只可能来自内置 —— 断言其不在
			const { discoverAllAgents } = await import("../extensions/lingcode/subagent/agents.ts");
			expect(discoverAllAgents(home, false).map((a) => a.name)).not.toContain("verification");
			// 工具面:Agent 参数 schema 描述不再引导 verification 派发
			const prompts = await import("../extensions/lingcode/subagent/prompts.ts");
			const described = JSON.stringify(prompts.TASK_PARAMS);
			expect(described).not.toContain('"verification" to decide');
			// subagent 侧不再注册 Verify(gate 的),也不再有 verification 事件依赖
			expect(tools.map((t) => t.name)).toEqual(["Agent", "MessageAgent", "SubagentList", "TaskStop"]);
		} finally {
			vi.unstubAllEnvs();
		}
	});
});
