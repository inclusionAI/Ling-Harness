import { describe, expect, test, vi } from "vitest";
import { logRawStderrLine, writeRawStderr } from "../src/core/output-guard.ts";

// stderr 同步写器单测: 直接调 process.stderr.write, 失败静默, 不缓存句柄(便于 spy)。
// 用 spy 拦 process.stderr.write, mockImplementation(()=>true) 抑制真实输出;
// 因为 writeRawStderr 动态读 process.stderr.write(不缓存), spy 在 import 后设置仍能拦到。
function spy() {
	return vi.spyOn(process.stderr, "write").mockImplementation(() => true);
}

describe("output-guard stderr 同步写器", () => {
	test("writeRawStderr 同步直写即落 stream(调完 spy 已记录, 无需 await)", () => {
		const s = spy();
		writeRawStderr("hello\n");
		expect(s).toHaveBeenCalledTimes(1);
		expect(s.mock.calls[0][0]).toBe("hello\n");
		s.mockRestore();
	});

	test("logRawStderrLine 自动补 \\n", () => {
		const s = spy();
		logRawStderrLine("abc");
		expect(s.mock.calls[0][0]).toBe("abc\n");
		s.mockRestore();
	});

	test("空串不写", () => {
		const s = spy();
		writeRawStderr("");
		expect(s).not.toHaveBeenCalled();
		s.mockRestore();
	});

	test("写失败静默不抛、不退出", () => {
		const s = vi.spyOn(process.stderr, "write").mockImplementation(() => {
			throw new Error("EPIPE");
		});
		expect(() => writeRawStderr("x\n")).not.toThrow();
		s.mockRestore();
	});

	test("顺序: 连续多次按调用顺序入 stream", () => {
		const s = spy();
		writeRawStderr("a\n");
		writeRawStderr("b\n");
		writeRawStderr("c\n");
		expect(s.mock.calls.map((c) => c[0])).toEqual(["a\n", "b\n", "c\n"]);
		s.mockRestore();
	});

	test("不缓存句柄: import 后才 spy 仍可拦", () => {
		// output-guard 模块在 import 时已加载; 此处延迟 spy 验证动态读取句柄。
		const s = spy();
		logRawStderrLine("late");
		expect(s.mock.calls.some((c) => String(c[0]).includes("late\n"))).toBe(true);
		s.mockRestore();
	});
});
