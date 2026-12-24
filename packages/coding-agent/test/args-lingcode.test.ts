import { describe, expect, test } from "vitest";
import { parseArgs } from "../src/cli/args.ts";

describe("--lingcode-extensions / --disable-extensions", () => {
	test("--lingcode-extensions → lingcodeExtensions true", () => {
		expect(parseArgs(["--lingcode-extensions"]).lingcodeExtensions).toBe(true);
	});

	test("--no-lingcode-extensions → lingcodeExtensions false(显式全关)", () => {
		expect(parseArgs(["--no-lingcode-extensions"]).lingcodeExtensions).toBe(false);
	});

	test("默认(不传) → lingcodeExtensions undefined(基线=默认集)", () => {
		expect(parseArgs([]).lingcodeExtensions).toBeUndefined();
	});

	test("--disable-extensions a,b → [a,b]", () => {
		expect(parseArgs(["--disable-extensions", "a,b"]).disableExtensions).toEqual(["a", "b"]);
	});

	test("--disable-extensions 单个 → [单个]", () => {
		expect(parseArgs(["--disable-extensions", "output-anomaly-guard"]).disableExtensions).toEqual([
			"output-anomaly-guard",
		]);
	});

	test("--disable-extensions 去空格 + 过滤空", () => {
		expect(parseArgs(["--disable-extensions", "a, b ,c"]).disableExtensions).toEqual(["a", "b", "c"]);
	});

	test("无 --disable-extensions → disableExtensions undefined", () => {
		expect(parseArgs([]).disableExtensions).toBeUndefined();
	});

	test("--lingcode-extensions 与其他 flag 共存", () => {
		const r = parseArgs(["--lingcode-extensions", "--print", "hello"]);
		expect(r.lingcodeExtensions).toBe(true);
		expect(r.print).toBe(true);
		expect(r.messages).toContain("hello");
	});
});
describe("--enable-extensions 单开白名单", () => {
	test("--enable-extensions a,b → [a,b]", () => {
		expect(parseArgs(["--enable-extensions", "a,b"]).enableExtensions).toEqual(["a", "b"]);
	});
	test("默认 undefined", () => {
		expect(parseArgs([]).enableExtensions).toBeUndefined();
	});
	test("去空格 + 过滤空", () => {
		expect(parseArgs(["--enable-extensions", "a, b ,c"]).enableExtensions).toEqual(["a", "b", "c"]);
	});
	test("单个", () => {
		expect(parseArgs(["--enable-extensions", "output-anomaly-guard"]).enableExtensions).toEqual([
			"output-anomaly-guard",
		]);
	});
});
