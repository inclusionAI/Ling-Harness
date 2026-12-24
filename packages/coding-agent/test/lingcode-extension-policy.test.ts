import { describe, expect, it } from "vitest";
import {
	isLingcodeOptInOnlyExtension,
	LINGCODE_DEFAULT_EXTENSIONS,
	selectLingcodeExtensions,
} from "../src/core/lingcode-extension-policy.ts";

describe("lingcode extension policy", () => {
	it("verification-v2 是唯一的 opt-in-only 验证策略档", () => {
		expect(isLingcodeOptInOnlyExtension("subagent")).toBe(false);
		expect(isLingcodeOptInOnlyExtension("verification-v2")).toBe(true);
	});
});

describe("selectLingcodeExtensions 基线 ∪ 追加 − 禁用", () => {
	const available = [
		"bg-shell",
		"compact-guard",
		"output-anomaly-guard",
		"subagent",
		"task",
		"verification-v2",
		"workflow-prompt",
	];
	const none = new Set<string>();

	it("base=all → 全开, 不含 opt-in-only", () => {
		const selection = selectLingcodeExtensions({ available, base: "all", enabled: [], disabled: none });
		expect(selection.names).not.toContain("verification-v2");
		expect(selection.names).toContain("subagent");
	});

	it("base=none + enabled=[task] → 只 task(精确白名单)", () => {
		const selection = selectLingcodeExtensions({ available, base: "none", enabled: ["task"], disabled: none });
		expect(selection.names).toEqual(["task"]);
		expect(selection.explicit).toEqual(["task"]);
	});

	it("base=default → 只取默认集 ∩ available, 且默认集不含 opt-in-only", () => {
		const selection = selectLingcodeExtensions({ available, base: "default", enabled: [], disabled: none });
		expect(selection.names).toEqual(available.filter((name) => LINGCODE_DEFAULT_EXTENSIONS.has(name)));
		expect(selection.names.some((name) => isLingcodeOptInOnlyExtension(name))).toBe(false);
	});

	it("disabled 从基线剔除", () => {
		const selection = selectLingcodeExtensions({
			available,
			base: "all",
			enabled: [],
			disabled: new Set(["task"]),
		});
		expect(selection.names).not.toContain("task");
	});

	it("显式点到 verification-v2 → 合法加载", () => {
		const selection = selectLingcodeExtensions({
			available,
			base: "all",
			enabled: ["verification-v2"],
			disabled: none,
		});
		expect(selection.names).toContain("verification-v2");
		expect(selection.explicit).toEqual(["verification-v2"]);
	});

	it("未知名字不进生效集(失配校验另报)", () => {
		const selection = selectLingcodeExtensions({
			available,
			base: "none",
			enabled: ["not-a-plugin", "task"],
			disabled: none,
		});
		expect(selection.names).toEqual(["task"]);
		expect(selection.explicit).toEqual(["task"]);
	});

	it("disable 的显式项不装载", () => {
		const selection = selectLingcodeExtensions({
			available,
			base: "none",
			enabled: ["verification-v2"],
			disabled: new Set(["verification-v2"]),
		});
		expect(selection.names).toEqual([]);
	});
});
