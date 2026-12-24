// subagent footer 状态行单测(statusline.ts 单行投影 + index.ts 接线,
// 终态 B 方案:零 core 通道,setStatus 单行 + 5s tick)。
//
// 形态:有运行中 → 主行 `⏺ <描述> · <elapsed>`(+N 折其余运行)+ `unread N`
// (终态未投未消费);无运行但未投终态 → 仅 unread;全空 → 清行(undefined)。
// 基建手抄 subagent-notify.test.ts 的 makeFakePi + reconstruct 模式。

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	formatElapsed,
	SUBAGENT_STATUS_BULLET,
	SUBAGENT_STATUS_KEY,
	subagentStatusLine,
} from "../extensions/lingcode/subagent/statusline.ts";
import type { SubTask } from "../extensions/lingcode/subagent/tasks.ts";

const task = (over: Partial<SubTask> & { id: string }): SubTask => ({
	status: "running",
	description: "review the thing",
	agentName: "Explore",
	startedAt: 1,
	turnLimit: 10,
	...over,
});

describe("formatElapsed — 人类化口径", () => {
	it("秒/分/时边界", () => {
		expect(formatElapsed(0)).toBe("0s");
		expect(formatElapsed(59_000)).toBe("59s");
		expect(formatElapsed(60_000)).toBe("1m");
		expect(formatElapsed(72_000)).toBe("1m 12s");
		expect(formatElapsed(3_600_000)).toBe("1h");
		expect(formatElapsed(3_723_000)).toBe("1h 02m");
	});
});

describe("subagentStatusLine — 单行投影", () => {
	it("一个运行中 → `⏺ <描述> · <elapsed>`", () => {
		expect(subagentStatusLine([task({ id: "a", startedAt: 70_000 })], 100_000)).toBe(
			`${SUBAGENT_STATUS_BULLET} review the thing · 30s`,
		);
	});

	it("多个运行中 → newest 为主行,其余折 +N", () => {
		const line = subagentStatusLine(
			[task({ id: "a", startedAt: 55_000, description: "the older" }), task({ id: "b", startedAt: 70_000 })],
			100_000,
		);
		// newest = b(startedAt 70_000)。
		expect(line).toBe(`${SUBAGENT_STATUS_BULLET} review the thing · 30s · +1`);
	});

	it("三段组合:主行 + +N + unread 顺序锁定", () => {
		const line = subagentStatusLine(
			[
				task({ id: "a", startedAt: 55_000, description: "the older" }),
				task({ id: "b", startedAt: 70_000 }),
				task({ id: "c", status: "failed", endedAt: 2, durationMs: 1000 }),
			],
			100_000,
		);
		expect(line).toBe(`${SUBAGENT_STATUS_BULLET} review the thing · 30s · +1 · unread 1`);
	});

	it("运行中 + 未投终态 → 追加 unread N", () => {
		const line = subagentStatusLine(
			[task({ id: "a", startedAt: 70_000 }), task({ id: "b", status: "completed", endedAt: 2, durationMs: 1000 })],
			100_000,
		);
		expect(line).toBe(`${SUBAGENT_STATUS_BULLET} review the thing · 30s · unread 1`);
	});

	it("无运行但有未投终态 → 仅 unread N", () => {
		const line = subagentStatusLine(
			[
				task({ id: "a", status: "killed", endedAt: 2, durationMs: 1000, errorMessage: "stopped" }),
				task({ id: "b", status: "failed", endedAt: 3, durationMs: 1000 }),
			],
			100_000,
		);
		expect(line).toBe("unread 2");
	});

	it("已投(deliveredAt)或已消费(consumedAt)的终态不计入", () => {
		expect(
			subagentStatusLine([task({ id: "a", status: "completed", deliveredAt: 9, durationMs: 0 })], 100_000),
		).toBeUndefined();
		expect(
			subagentStatusLine([task({ id: "a", status: "killed", consumedAt: 9, durationMs: 0 })], 100_000),
		).toBeUndefined();
	});

	it("全空 → undefined(清行)", () => {
		expect(subagentStatusLine([], 100_000)).toBeUndefined();
	});

	it("描述截断 48", () => {
		const long = "x".repeat(80);
		expect(subagentStatusLine([task({ id: "a", description: long, startedAt: 100_000 })], 100_000)).toContain(
			`${"x".repeat(48)}…`,
		);
	});
});

// ---------- index.ts 接线:setStatus 单行刷新 + 5s tick ----------

function makeFakePi() {
	const handlers: Record<string, Array<(e: any, ctx?: any) => any>> = {};
	const messageRenderers: Record<string, any> = {};
	const commands: Record<string, any> = {};
	const shortcuts: Record<string, any> = {};
	const tools: any[] = [];
	const pi: any = {
		on: (evt: string, h: any) => {
			if (!handlers[evt]) handlers[evt] = [];
			handlers[evt].push(h);
		},
		getAllTools: () => [{ name: "Agent" }],
		registerTool: (t: any) => tools.push(t),
		sendMessage: () => {},
		appendEntry: () => {},
		registerMessageRenderer: (customType: string, renderer: any) => {
			messageRenderers[customType] = renderer;
		},
		registerCommand: (name: string, options: any) => {
			commands[name] = options;
		},
		registerShortcut: (shortcut: string, options: any) => {
			shortcuts[shortcut] = options;
		},
	};
	return { pi: pi as unknown as ExtensionAPI, handlers, messageRenderers, commands, shortcuts, tools };
}

async function loadExtension() {
	vi.resetModules();
	(globalThis as any)[Symbol.for("lingcode.subagent.depth")] = 0;
	const env = makeFakePi();
	vi.stubEnv("HOME", "/tmp/subagent-statusline-test-home");
	vi.stubEnv("LINGCODE_CODING_AGENT_DIR", "/tmp/subagent-statusline-test-home/.lingcode");
	const mod = await import("../extensions/lingcode/subagent/index.ts");
	mod.default(env.pi);
	const { __registryForTests } = mod as typeof mod & {
		__registryForTests: { tasks?: Map<string, any> };
	};
	const setStatus = vi.fn();
	const ctx = { ui: { setStatus } } as unknown as ExtensionContext;
	const fire = (evt: string, e: any) => {
		for (const h of env.handlers[evt] ?? []) h(e, ctx);
	};
	return { ...env, registry: __registryForTests, setStatus, ctx, fire };
}

describe("index.ts 接线 — footer 单行刷新与 tick", () => {
	beforeEach(() => {
		vi.unstubAllEnvs();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("装载即注册 /agents、alt+a 与 taskNotification 渲染器", async () => {
		const { commands, shortcuts, messageRenderers } = await loadExtension();
		expect(commands.agents).toBeDefined();
		expect(shortcuts["alt+a"]).toBeDefined();
		expect(messageRenderers.taskNotification).toBeDefined();
	});

	it("注册表状态变化 → setStatus(单行);投递闭环后清行", async () => {
		const { registry, fire, setStatus } = await loadExtension();
		fire("agent_settled", { type: "agent_settled", aborted: false });
		expect(setStatus).toHaveBeenCalledWith(SUBAGENT_STATUS_KEY, undefined);

		registry.tasks?.set("subagent-a", {
			id: "subagent-a",
			status: "running",
			description: "review the thing",
			agentName: "Explore",
			startedAt: Date.now() - 30_000,
			turnLimit: 200,
		});
		fire("turn_end", { type: "turn_end", message: { stopReason: "stop" } });
		expect(setStatus).toHaveBeenLastCalledWith(
			SUBAGENT_STATUS_KEY,
			expect.stringMatching(new RegExp(`^${SUBAGENT_STATUS_BULLET} review the thing · 30s$`)),
		);

		// 终态后在通知投递前保留(unread)。
		registry.tasks?.set("subagent-a", {
			id: "subagent-a",
			status: "completed",
			description: "review the thing",
			agentName: "Explore",
			startedAt: Date.now() - 60_000,
			turnLimit: 200,
			endedAt: Date.now() - 30_000,
			durationMs: 30_000,
		});
		fire("turn_end", { type: "turn_end", message: { stopReason: "stop" } });
		expect(setStatus).toHaveBeenLastCalledWith(SUBAGENT_STATUS_KEY, "unread 1");

		// message_end 投递闭环 → 清行。
		fire("message_end", {
			message: { role: "custom", customType: "taskNotification", details: { taskIds: ["subagent-a"] } },
		});
		expect(setStatus).toHaveBeenLastCalledWith(SUBAGENT_STATUS_KEY, undefined);
	});

	it("5s tick:running 存在时周期刷新 elapsed;无 running 时撤 timer", async () => {
		vi.useFakeTimers();
		const { registry, fire, setStatus } = await loadExtension();
		registry.tasks?.set("subagent-t", {
			id: "subagent-t",
			status: "running",
			description: "tick check",
			agentName: "Explore",
			startedAt: Date.now(),
			turnLimit: 200,
		});
		fire("turn_end", { type: "turn_end", message: { stopReason: "stop" } });
		const callsAfterSettle = setStatus.mock.calls.length;

		vi.advanceTimersByTime(5100);
		expect(setStatus.mock.calls.length).toBeGreaterThan(callsAfterSettle);
		const last = setStatus.mock.calls.at(-1)!;
		// fake timers 下 elapsed 随 tick 推进 ≈ 5s。
		expect(last[1]).toMatch(new RegExp(`^${SUBAGENT_STATUS_BULLET} tick check · \\d+s$`));

		// 终态且已投/已消费 → 清行,后续 tick 不再新增调用。
		registry.tasks?.set("subagent-t", {
			id: "subagent-t",
			status: "completed",
			description: "tick check",
			agentName: "Explore",
			startedAt: Date.now(),
			turnLimit: 200,
			endedAt: Date.now(),
			durationMs: 1000,
			deliveredAt: Date.now(),
			consumedAt: Date.now(),
		});
		fire("turn_end", { type: "turn_end", message: { stopReason: "stop" } });
		const callsAfterDone = setStatus.mock.calls.length;
		vi.advanceTimersByTime(11_000);
		expect(setStatus.mock.calls.length).toBe(callsAfterDone);
		expect(setStatus).toHaveBeenLastCalledWith(SUBAGENT_STATUS_KEY, undefined);
	});
});
