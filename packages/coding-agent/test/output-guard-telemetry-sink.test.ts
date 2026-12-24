// output-guard 遥测 sink 单测: logExtensionTelemetry(扩展用)默认落文件、不进终端;
// logRawStderrLine/writeRawStderr(core 用)仍落 process.stderr 不变。无 env: 默认路径 =
// ~/.<configDir>/logs/lingcode-<today>.log, 打开失败回退 process.stderr(绝不丢)。测试经 _resetTelemetrySinkForTest(path?) 注入/重置。
import { mkdtempSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { CONFIG_DIR_NAME } from "../src/config.ts";
import { _resetTelemetrySinkForTest, logExtensionTelemetry, logRawStderrLine } from "../src/core/output-guard.ts";

const errSpy = () => vi.spyOn(process.stderr, "write").mockImplementation(() => true);
const wroteStderr = (spy: ReturnType<typeof errSpy>, marker: string) =>
	spy.mock.calls.some((c) => String(c[0]).includes(marker));

describe("output-guard: core logRawStderrLine 不变(仍落 stderr, 不被扩展 sink 分流)", () => {
	test.afterEach(() => vi.restoreAllMocks());

	test("logRawStderrLine → process.stderr", () => {
		const s = errSpy();
		logRawStderrLine("[core] hi");
		expect(wroteStderr(s, "[core] hi\n")).toBe(true);
	});
});

describe("output-guard: logExtensionTelemetry 默认落文件、不进终端", () => {
	test.beforeEach(() => _resetTelemetrySinkForTest());
	test.afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		_resetTelemetrySinkForTest();
	});

	test("注入路径 → 遥测落文件, 终端不收, 且首行带 pid header", () => {
		const dir = mkdtempSync(join(tmpdir(), "lc-sink-"));
		const file = join(dir, "telemetry.log");
		_resetTelemetrySinkForTest(file);
		const s = errSpy();
		logExtensionTelemetry('[output-anomaly-guard-run-start] {"ts":1}');
		expect(wroteStderr(s, "[output-anomaly-guard-run-start]")).toBe(false); // 不冒终端
		const got = readFileSync(file, "utf-8");
		expect(got).toContain("# lingcode telemetry pid="); // 首行 header
		expect(got).toContain('[output-anomaly-guard-run-start] {"ts":1}\n');
	});

	test("默认路径 → ~/.<configDir>/logs/lingcode-<today>.log(临时 HOME 命中)", () => {
		const fakeHome = mkdtempSync(join(tmpdir(), "lc-home-"));
		vi.stubEnv("HOME", fakeHome);
		vi.stubEnv("USERPROFILE", fakeHome); // windows 同义
		_resetTelemetrySinkForTest(); // 清 override → 用默认路径(此时指向临时 HOME)
		const s = errSpy();
		logExtensionTelemetry("[task] v2 plugin loaded");
		expect(wroteStderr(s, "[task] v2 plugin loaded")).toBe(false);
		const day = new Date().toISOString().slice(0, 10);
		const p = join(homedir(), CONFIG_DIR_NAME, "logs", `lingcode-${day}.log`);
		expect(p.startsWith(fakeHome)).toBe(true); // homedir() 命中临时 HOME(stub 生效)
		expect(readFileSync(p, "utf-8")).toContain("[task] v2 plugin loaded");
	});

	test("打开失败(目标本身是目录)→ 回退 process.stderr, 不丢日志", () => {
		const target = mkdtempSync(join(tmpdir(), "lc-dir-")); // 目录当文件 → openSync EISDIR
		_resetTelemetrySinkForTest(target);
		const s = errSpy();
		logExtensionTelemetry("[output-anomaly] x");
		expect(wroteStderr(s, "[output-anomaly] x\n")).toBe(true);
	});

	test("续写追加同一文件(fd 复用, header 仅一次)", () => {
		const dir = mkdtempSync(join(tmpdir(), "lc-sink2-"));
		const file = join(dir, "telemetry.log");
		_resetTelemetrySinkForTest(file);
		const s = errSpy();
		logExtensionTelemetry("[a] one");
		logExtensionTelemetry("[a] two");
		expect(wroteStderr(s, "[a]")).toBe(false);
		const got = readFileSync(file, "utf-8");
		expect(got).toContain("[a] one\n");
		expect(got).toContain("[a] two\n");
		expect(got.match(/# lingcode telemetry pid=/g)?.length).toBe(1); // header 仅一次
	});
});
