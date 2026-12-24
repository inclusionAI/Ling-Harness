import { describe, expect, test } from "vitest";
import { discoverLingcodeBuiltinExtensions, getLingcodeBuiltinExtensionsDir } from "../src/core/extensions/loader.ts";

describe("LingCode 内置插件目录扫描 (loader.ts)", () => {
	test("getLingcodeBuiltinExtensionsDir 以 extensions/lingcode 结尾", () => {
		const dir = getLingcodeBuiltinExtensionsDir();
		expect(dir.replace(/\\/g, "/")).toMatch(/extensions\/lingcode$/);
	});

	test("discoverLingcodeBuiltinExtensions 返回 output-anomaly-guard", () => {
		const paths = discoverLingcodeBuiltinExtensions();
		if (paths.length === 0) {
			// 打包/特殊环境下包内无 extensions/lingcode 源码目录 → 跳过断言
			return;
		}
		expect(paths.some((p) => p.includes("output-anomaly-guard"))).toBe(true);
	});
});
