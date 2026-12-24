// timings.ts 启动 timing 汇总块: printTimingGroup 改走 writeRawStderr(整块拼字符串一次写)。
// 验证块经写器路由到 process.stderr, 且换行语义与原 console.error 一致(首行前导 \n、每行尾 \n、末行 \n\n)。
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { printTimings, resetTimings, time } from "../src/core/timings.ts";

describe("timings printTimings 走 stderr 写器(整块)", () => {
	let errSpy: ReturnType<typeof vi.spyOn>;
	beforeEach(() => {
		process.env.PI_TIMING = "1";
		errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	});
	afterEach(() => {
		errSpy.mockRestore();
		delete process.env.PI_TIMING;
	});

	test("printTimings 输出含标题/条目/TOTAL/分隔, 末行 \\n\\n", () => {
		resetTimings("main");
		time("step-a", "main");
		time("step-b", "main");
		printTimings();
		// 整块一次 writeRawStderr, 找含 "Startup Timings: main" 的那次写
		const blockCall = errSpy.mock.calls
			.map((c: any) => String(c[0]))
			.find((s: string) => s.includes("Startup Timings: main"));
		expect(blockCall).toBeDefined();
		expect(blockCall).toMatch(/\n--- Startup Timings: main ---\n/); // 首行前导 \n + 标题行尾 \n
		expect(blockCall).toMatch(/ {2}step-a: \d+ms\n/);
		expect(blockCall).toMatch(/ {2}step-b: \d+ms\n/);
		expect(blockCall).toMatch(/ {2}TOTAL: \d+ms\n/);
		expect(blockCall!.endsWith("\n\n")).toBe(true); // 末行 \n\n(等价原 console.error: 字符串 \n + console \n)
	});

	test("namespace 无可打印 timing → printTimingGroup 直接 return 不写块", () => {
		// ENABLED 是模块加载常量无法运行期切; 这里验空 printableTimings 守卫: reset 后 main 为空 → 不写 main 块。
		resetTimings("main");
		printTimings();
		const blockCall = errSpy.mock.calls
			.map((c: any) => String(c[0]))
			.find((s: string) => s.includes("Startup Timings: main"));
		expect(blockCall).toBeUndefined();
	});
});
