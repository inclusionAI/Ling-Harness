import {
	formatDuration,
	formatFileSize,
	generatePreview,
	interpretExitCode,
	PREVIEW_CHARS,
} from "@earendil-works/pi-agent-core";
import { describe, expect, test } from "vitest";
import { resolveTimeoutMs } from "../src/core/tools/bash.ts";

// timeout 语义:毫秒,默认 600000;显式传值以参数为准(900000 只是描述里的建议上限,不强制)。
describe("bash resolveTimeoutMs (毫秒语义)", () => {
	test("省略 timeout → 600000ms(默认)", () => {
		expect(resolveTimeoutMs(undefined)).toBe(600_000);
	});

	test("显式毫秒值原样透传(不换算,不 clamp 到默认)", () => {
		expect(resolveTimeoutMs(300_000)).toBe(300_000);
		expect(resolveTimeoutMs(600_000)).toBe(600_000);
		expect(resolveTimeoutMs(900_000)).toBe(900_000);
	});

	test("超过建议上限 900000ms 也按参数执行(以参数为准,不拒绝)", () => {
		expect(resolveTimeoutMs(900_001)).toBe(900_001);
		expect(resolveTimeoutMs(1_200_000)).toBe(1_200_000);
	});

	test("超过 setTimeout 延迟上限 → 截到 2^31-1(防 Node 溢出成 1ms 立即触发)", () => {
		expect(resolveTimeoutMs(3_000_000_000)).toBe(2_147_483_647);
	});

	test("0 → 抛错", () => {
		expect(() => resolveTimeoutMs(0)).toThrow();
	});

	test("负数 → 抛错", () => {
		expect(() => resolveTimeoutMs(-1)).toThrow();
	});

	test("NaN → 抛错", () => {
		expect(() => resolveTimeoutMs(Number.NaN)).toThrow();
	});

	test("Infinity → 抛错", () => {
		expect(() => resolveTimeoutMs(Number.POSITIVE_INFINITY)).toThrow();
	});
});

// 超时文案 "Command timed out after <formatDuration(ms)>"(毫秒转秒级可读形态)
describe("formatDuration", () => {
	test("<60s:0 → 0s,<1ms 一位小数,其余整秒向下取整", () => {
		expect(formatDuration(0)).toBe("0s");
		expect(formatDuration(0.5)).toBe("0.0s");
		expect(formatDuration(500)).toBe("0s");
		expect(formatDuration(59_999)).toBe("59s");
	});

	test("≥60s:组合格式与 60/60/24 进位", () => {
		expect(formatDuration(60_000)).toBe("1m 0s");
		expect(formatDuration(120_000)).toBe("2m 0s");
		expect(formatDuration(600_000)).toBe("10m 0s");
		expect(formatDuration(119_999)).toBe("2m 0s");
		expect(formatDuration(3_600_000)).toBe("1h 0m 0s");
		expect(formatDuration(86_400_000)).toBe("1d 0h 0m");
	});
});

// persisted-output 的 "Output too large (...)" 体积文案
describe("formatFileSize", () => {
	test("bytes/KB/MB/GB 分档,KB 起去尾 .0", () => {
		expect(formatFileSize(512)).toBe("512 bytes");
		expect(formatFileSize(1024)).toBe("1KB");
		expect(formatFileSize(60_000)).toBe("58.6KB");
		expect(formatFileSize(1024 * 1024)).toBe("1MB");
		expect(formatFileSize(2 * 1024 ** 3)).toBe("2GB");
	});
});

// preview 生成:超限取头部 N 字符,末换行过半时在换行处截断
describe("generatePreview", () => {
	test("≤2000 字符整体返回,hasMore=false", () => {
		expect(generatePreview("short")).toEqual({ preview: "short", hasMore: false });
	});

	test("≤2000 字符整体返回(含末换行 > 半长),hasMore=false", () => {
		// 回归:≤ 上限时整体返回,即使其中最后换行位置 > 半长也不截断
		const content = `${"a".repeat(1500)}\n${"b".repeat(400)}`;
		expect(generatePreview(content)).toEqual({ preview: content, hasMore: false });
	});

	test(">2000 字符:末换行 > 半长时在换行处截断", () => {
		const content = `${"a".repeat(1500)}\n${"b".repeat(1000)}`;
		expect(generatePreview(content)).toEqual({ preview: "a".repeat(1500), hasMore: true });
	});

	test(">2000 字符:无可用换行时取满 2000(PREVIEW_CHARS)", () => {
		expect(generatePreview("c".repeat(3000))).toEqual({ preview: "c".repeat(PREVIEW_CHARS), hasMore: true });
	});
});

// 语义命令结算(白名单外尤其测试运行器必须保持失败)
describe("bash interpretExitCode (语义退出码)", () => {
	test("语义命令 exit 1 不算错误,exit >= 2 仍是错误", () => {
		for (const command of ["grep foo bar", "rg foo", "find . -name x", "diff a b", "test -f x", "[ -f x ]"]) {
			expect(interpretExitCode(command, 1).isError).toBe(false);
			expect(interpretExitCode(command, 2).isError).toBe(true);
		}
	});

	test("白名单外保持失败(测试运行器/包管理器不得被洗白)", () => {
		for (const command of [
			"pnpm test",
			"npx vitest run",
			"npm run test",
			"pytest -q",
			"make test",
			"false",
			"exit 1",
		]) {
			expect(interpretExitCode(command, 1)).toEqual({
				isError: true,
				message: "Command failed with exit code 1",
			});
		}
	});

	test("只看最后一段:管道 / && / ; / 重定向 / 引号", () => {
		expect(interpretExitCode("echo x | grep zzz", 1).isError).toBe(false);
		expect(interpretExitCode("cd /tmp && grep zzz f", 1).isError).toBe(false);
		expect(interpretExitCode("grep zzz f 2>&1", 1).isError).toBe(false);
		expect(interpretExitCode("grep zzz f > /tmp/out", 1).isError).toBe(false);
		expect(interpretExitCode('printf "%s" "x|y" | grep zzz', 1).isError).toBe(false);
		expect(interpretExitCode("grep zzz f && exit 1", 1).isError).toBe(true);
		expect(interpretExitCode("grep zzz f | cat", 1).isError).toBe(true);
		expect(interpretExitCode('echo "a|b"', 1).isError).toBe(true);
	});

	test("重定向目标后不能吞噬分隔符(回归:'echo a >f; grep x p' 曾并段)", () => {
		// 目标后紧跟分隔符:分段必须保留,最后一段仍是 grep
		expect(interpretExitCode("echo a >f; grep x p", 1).isError).toBe(false);
		expect(interpretExitCode("echo a >f&& grep x p", 1).isError).toBe(false);
		expect(interpretExitCode("echo a >f| grep x p", 1).isError).toBe(false);
		// 带空格/引号目标:消费完整引号串后再切段
		expect(interpretExitCode("grep zzz f > 'a b'; echo y", 1).isError).toBe(true);
		expect(interpretExitCode("grep zzz f > 'a b' | echo y", 1).isError).toBe(true);
		expect(interpretExitCode("echo y; grep zzz f > 'a b'", 1).isError).toBe(false);
		expect(interpretExitCode("grep zzz f >'a|b'", 1).isError).toBe(false);
		// 分隔符在重定向之后的更早段里,最后一段为其他命令时仍是其他命令
		expect(interpretExitCode("grep zzz f >out; echo y", 1).isError).toBe(true);
	});

	test("exit 0 一律不是错误", () => {
		expect(interpretExitCode("grep foo bar", 0)).toEqual({ isError: false });
		expect(interpretExitCode("pnpm test", 0)).toEqual({ isError: false });
	});

	// 已声明的启发式噪声面:以下三型是"只看最后一段"的已知形态,
	// 有意维持;若未来决定收紧口径(比如豁免仅限末段裸命令),必须显式改这组断言。
	test("洗涤后缀形态维持既有口径(行为有意保留)", () => {
		// 管道固有掩盖:退出码由末段决定(有 FAILED 行时复合码为 0)
		expect(interpretExitCode("pytest 2>&1 | grep FAILED", 0).isError).toBe(false);
		expect(interpretExitCode("pytest 2>&1 | grep FAILED", 1).isError).toBe(false);
		// && 短路归属噪声:复合码 1 来自未执行后的前段,归属末段 echo 不改 isError
		expect(interpretExitCode("grep x f && echo done", 1).isError).toBe(true);
		// 可被利用的洗白后缀:前段真实失败可被末段白名单翻成信息性(监控建议)
		expect(interpretExitCode("pytest -q --exitfirst && rg zzz src/", 1).isError).toBe(false);
		expect(interpretExitCode("make test && test -e /nonexistent", 1).isError).toBe(false);
		expect(interpretExitCode("make test; rg nonexistent-pattern package.json", 1).isError).toBe(false);
		// 对照:主干形态(runner 是末段)护栏成立
		expect(interpretExitCode("make test", 1).isError).toBe(true);
	});
});
