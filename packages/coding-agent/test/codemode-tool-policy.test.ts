// codemode 可调工具白名单:长任务工具(审计/子代理)声明 model-only,脚本调不到。
//
// 把 AuditSpec 塞进 codemode 的 session 全部被杀:审计的典型耗时就超过脚本的 300s
// 预算,白烧一份额度还拿不到结论。机制上 model-only 就是"可直调、不可被脚本调",所以缺的不是
// 能力而是这些工具没声明。
//
// 白名单是强制函数:任何新注册的工具默认 exposure=direct(即可被脚本调),不在名单里就红,
// 逼注册时显式决定它能不能进脚本预算。
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import subagent from "../extensions/lingcode/subagent/index.ts";
import verificationV2 from "../extensions/lingcode/verification-v2/index.ts";

/** 这些扩展里仍允许脚本调用的工具:都能在秒级内返回,不存在超出脚本预算的可能。 */
const SCRIPT_CALLABLE = new Set(["MessageAgent", "SubagentList", "TaskStop"]);

/** 已知的长任务工具:必须 model-only,否则脚本预算会杀掉它们。 */
const MODEL_ONLY = ["AuditSpec", "Agent"];

function registerAll(): Map<string, ToolDefinition> {
	const tools = new Map<string, ToolDefinition>();
	// 只覆盖注册路径用到的面;这些入口在装载时只注册,不建会话。
	const pi = {
		getAllTools: () => [] as Array<{ name: string; sourceInfo?: unknown }>,
		on: () => {},
		registerTool: (tool: ToolDefinition) => {
			if (tools.has(tool.name)) throw new Error(`duplicate tool ${tool.name}`);
			tools.set(tool.name, tool);
		},
		registerCommand: () => {},
		registerShortcut: () => {},
		registerMessageRenderer: () => {},
		appendEntry: () => {},
		sendMessage: () => {},
		events: { on: () => {}, emit: () => {} },
	} as unknown as ExtensionAPI;
	verificationV2(pi);
	subagent(pi);
	return tools;
}

describe("codemode 可调工具策略", () => {
	const tools = registerAll();

	it.each(MODEL_ONLY)("%s 是 model-only:可直调,脚本调不到", (name) => {
		const tool = tools.get(name);
		expect(tool, `${name} is not registered`).toBeDefined();
		expect(tool?.exposure).toBe("model-only");
	});

	it("其余注册的工具都在白名单里(新工具默认可被脚本调,必须显式过审)", () => {
		const callable = [...tools.values()]
			.filter((tool) => (tool.exposure ?? "direct") !== "model-only")
			.map((tool) => tool.name)
			.sort();
		expect(callable).toEqual([...SCRIPT_CALLABLE].sort());
	});
});
