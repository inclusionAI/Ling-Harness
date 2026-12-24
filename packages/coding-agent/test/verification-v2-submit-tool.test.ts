// SubmitReport 单测:witness 复跑三档判据/降级、REQUIRED blocker 拒收、缓存跨提交复用、salvage。
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type AuditReport,
	type Check,
	isRerunWitnessCheck,
	type SubmittedFinding,
} from "../extensions/lingcode/verification-v2/schema.ts";
import {
	createRunStore,
	createSubmitReportTool,
	normalizeCommandKey,
	resolveWitnessShell,
	runWitnessCommand,
	type SubmitState,
	verifyTargetedTestsWithRunner,
	witnessOutputMatches,
} from "../extensions/lingcode/verification-v2/submit-tool.ts";
import type { ValidationResult } from "../extensions/lingcode/verification-v2/validate.ts";

function reportOf(overrides: Partial<AuditReport> = {}): AuditReport {
	return {
		schema: "lingcode.audit/2",
		run: { base_ref: "B", head_sha: "H", pack_digest: "D" },
		reading: { goal: "goal enough", deliverables: [], constraints: [], process: [] },
		checks: [],
		not_checked: [],
		findings: [],
		notes: [],
		...overrides,
	};
}

function check(overrides: Partial<Check> = {}): Check {
	return {
		id: "c1",
		source: { kind: "quote", text: "x" },
		expectation: "e",
		where: "a.ts:1",
		observed: "o",
		status: "DIVERGED",
		basis: "witness",
		evidence: { command: "true", output: "never printed" },
		...overrides,
	};
}

function defect(overrides: Partial<SubmittedFinding> = {}): SubmittedFinding {
	return {
		class: "DEFECT",
		basis: "witness",
		path: "a.ts",
		line: 1,
		title: "空输入抛错",
		expected: "返回 0",
		observed: "TypeError: reduce of empty array",
		evidence: { command: "true", output: "never printed" },
		...overrides,
	};
}

function okValidate(input: AuditReport): ValidationResult {
	return { violations: [], downgrades: [], report: input, reportBytes: JSON.stringify(input).length };
}

function newState(): SubmitState {
	return {
		attempts: 0,
		violations: [],
		witnessChecked: 0,
		targetedChecked: 0,
		downgraded: 0,
		rerunMs: 0,
		salvagedAccept: false,
	};
}

async function submit(
	report: AuditReport,
	options: {
		cwd: string;
		validate?: (report: AuditReport) => ValidationResult;
		maxAttempts?: number;
		requireTrigger?: boolean;
	},
) {
	const state = newState();
	const tool = createSubmitReportTool({
		cwd: options.cwd,
		headSha: "H",
		state,
		maxAttempts: options.maxAttempts ?? 2,
		validate: options.validate ?? okValidate,
		requireTrigger: options.requireTrigger,
	});
	const result = await tool.execute("call-1", report, undefined, undefined, undefined as never);
	return {
		state,
		accepted: (result.details as { accepted?: boolean }).accepted === true,
		codes: (result.details as { violations?: Array<{ code: string }> }).violations?.map((v) => v.code) ?? [],
		text: (result.content?.[0] as { text?: string }).text ?? "",
	};
}

describe("witness 复跑对账:三档判据", () => {
	it("档 1:归一化子串命中(原判据保留)", () => {
		const run = { output: "Test Suites: 13 passed, 13 total", exitCode: 0 };
		expect(witnessOutputMatches(run, "13 passed", "anything")).toBe(true);
	});

	it("档 2:按行命中抗计时漂移(observed 多行,过半命中即通过)", () => {
		const run = { output: "suite foo ok\n37 passed in 0.5s\nsummary: all green", exitCode: 0 };
		const observed = "suite foo ok\n37 passed in 0.29s\nsummary: all green";
		// 3 行里 2 行逐字命中,只有计时后缀漂移 → ≥⌈3/2⌉=2 → 通过;档 1(整体子串)过不了
		expect(witnessOutputMatches(run, observed, "npx vitest run a.test.ts")).toBe(true);
	});

	it("命中行全是样板/短行 → 档 2 仍不通过(防搭便车;注意 test-runner 会走档3 计数对账)", () => {
		const run = { output: "1 passed\nTests: 0 failed\nreal content follows", exitCode: 0 };
		const observed = "我编的第三行不是输出\nTests: 0 failed";
		// 非 runner 命令 → 只剩档 1/2 可依:1/2 行命中但唯一命中行是样板行 → 不构成
		// "observed 来自这条命令"的证据。(runner 命令会走档 3 的 0=0 计数对账,那是有意的
		// 语义对账 —— 计数声明是真实的,honest。)
		expect(witnessOutputMatches(run, observed, "node scripts/inspect.js")).toBe(false);
	});

	it("档 2 不足半数行命中 → 不通过", () => {
		const run = { output: "completely unrelated output", exitCode: 0 };
		const observed = "line one missing\nline two missing\nline three missing";
		expect(witnessOutputMatches(run, observed, "npx vitest run a.test.ts")).toBe(false);
	});

	it("档 3:测试运行器的失败数语义对账(observed 与真实输出的文本可完全不同)", () => {
		const run = { output: "Tests: 2 failed | 11 passed (13)", exitCode: 1 };
		expect(witnessOutputMatches(run, "две tests failed: 2 failed", "npx vitest run a.test.ts")).toBe(true);
		// 失败数不同 → 不通过(把无关的伪造摘录挡住)
		expect(witnessOutputMatches(run, "3 failed somewhere", "npx vitest run a.test.ts")).toBe(false);
	});

	it("非测试运行器命令没有档 3", () => {
		const run = { output: "completely unrelated output", exitCode: 0 };
		expect(witnessOutputMatches(run, "2 failed", "git diff base")).toBe(false);
	});
});

describe("SubmitReport witness 复跑与降级", () => {
	let cwd = "";

	beforeEach(() => {
		cwd = fs.mkdtempSync(path.join(os.tmpdir(), "verify2-submit-"));
	});

	afterEach(() => {
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it("非零退出的诚实复现被接受(exit 1 + observed 命中)", async () => {
		const out = await submit(
			reportOf({
				findings: [
					defect({
						evidence: {
							command: `node -e "console.error('TypeError: reduce of empty array'); process.exit(1)"`,
							output: "TypeError: reduce of empty array",
						},
					}),
				],
			}),
			{ cwd },
		);
		expect(out.accepted).toBe(true);
		expect(out.state.witnessChecked).toBe(1);
	});

	it("非绑定的 witness 对不上(退出码 0 + 编造 observed)→ 降级为 reasoning 并接受,不再整份拒收", async () => {
		const out = await submit(
			reportOf({
				findings: [defect({ evidence: { command: "echo real output", output: "fabricated" } })],
			}),
			{ cwd },
		);
		expect(out.accepted).toBe(true);
		expect(out.state.report?.findings[0]?.basis).toBe("reasoning");
		expect(out.state.downgraded).toBe(1);
		expect(out.text).toContain("downgraded/truncated to advisory");
		expect(out.text).toContain("WITNESS_OUTPUT_MISMATCH");
		expect(out.state.witnessChecked).toBe(1);
	});

	it("check 级证言:DIVERGED 与 ALIGNED 复跑对不上都降级;命中的 ALIGNED 保留 witness", async () => {
		const diverged = await submit(
			reportOf({
				checks: [
					check({ evidence: { command: "echo FABRICATED_OUTPUT", output: "FABRICATED_OUTPUT fabricated" } }),
				],
			}),
			{ cwd },
		);
		expect(diverged.accepted).toBe(true);
		expect(diverged.state.report?.checks[0]?.basis).toBe("reasoning");
		expect(diverged.state.witnessChecked).toBe(1);

		// ALIGNED check 的 witness 同样复跑;编造的 observed 对不上 → 降级 reasoning。
		const alignedMismatch = await submit(
			reportOf({
				checks: [check({ status: "ALIGNED", evidence: { command: "echo real", output: "not in output" } })],
			}),
			{ cwd },
		);
		expect(alignedMismatch.accepted).toBe(true);
		expect(alignedMismatch.state.report?.checks[0]?.basis).toBe("reasoning");
		expect(alignedMismatch.state.witnessChecked).toBe(1);

		// 真跑过、observed 命中的 ALIGNED witness 保留 basis(复跑只核事实,不因观察面丢证据)。
		const alignedHit = await submit(
			reportOf({
				checks: [check({ status: "ALIGNED", evidence: { command: "echo real_output", output: "real_output" } })],
			}),
			{ cwd },
		);
		expect(alignedHit.accepted).toBe(true);
		expect(alignedHit.state.report?.checks[0]?.basis).toBe("witness");
		expect(alignedHit.state.witnessChecked).toBe(1);
	});

	it("RunStore 计数按桶各记一份:同一命令既当 targeted 又当 ALIGNED witness 时两个口径都算", async () => {
		const command = `node -e "console.log('shared-evidence')"`;
		const out = await submit(
			reportOf({
				checks: [check({ status: "ALIGNED", evidence: { command, output: "shared-evidence" } })],
				targeted_tests: [{ file: "tests/a.test.ts", command, outcome: "pass", failed: 0 }],
			}),
			{ cwd },
		);
		expect(out.accepted).toBe(true);
		expect(out.state.targetedChecked).toBe(1);
		// 旧实现"计数归首个 fetch 的桶"会把这次复跑只算进 targeted,witnesses= 系统性低估
		expect(out.state.witnessChecked).toBe(1);
	});

	it("身份违规(RUN_*)先弹回:报告里的复跑命令一条都不执行", async () => {
		const marker = path.join(cwd, "identity-skip-marker");
		const out = await submit(
			reportOf({
				checks: [check({ status: "ALIGNED", evidence: { command: `touch ${marker}`, output: "x" } })],
			}),
			{
				cwd,
				validate: (report) => ({
					violations: [{ code: "RUN_HEAD_MISMATCH", message: "head 对不上" }],
					downgrades: [],
					report,
					reportBytes: 0,
				}),
			},
		);
		expect(out.codes).toContain("RUN_HEAD_MISMATCH");
		expect(out.state.witnessChecked).toBe(0);
		expect(out.state.rerunMs).toBe(0);
		expect(fs.existsSync(marker)).toBe(false);
	});

	it("RunStore 键归一:空白差异的同命令只真跑一次", async () => {
		const out = await submit(
			reportOf({
				findings: [
					defect({ evidence: { command: `node -e "console.log('line')"`, output: "line" } }),
					defect({
						path: "b.ts",
						line: 2,
						title: "t2",
						evidence: { command: `node  -e    "console.log('line')"`, output: "line" },
					}),
				],
			}),
			{ cwd },
		);
		expect(out.accepted).toBe(true);
		expect(out.state.witnessChecked).toBe(1);
	});

	it("失败 targeted 测试绑定的 witness(REQUIRED blocker)对不上 → 仍然拒收", async () => {
		// targeted 复跑退出码与 outcome=fail 一致(排除干扰码),只让 witness observed 对不上
		const command = `node -e "console.log('boom'); process.exit(1)" # vitest run a.test.ts`;
		const out = await submit(
			reportOf({
				targeted_tests: [{ file: "a.test.ts", command, outcome: "fail", failed: 1 }],
				findings: [defect({ evidence: { command, output: "totally fabricated" } })],
			}),
			{ cwd },
		);
		expect(out.accepted).toBe(false);
		expect(out.codes).toEqual(["WITNESS_OUTPUT_MISMATCH"]);
		expect(out.text).toContain("承担修复轮触发");
	});

	it("命令跑不起来(非绑定)→ WITNESS_COMMAND_FAILED 降级接受", async () => {
		const missing = path.join(cwd, "does-not-exist");
		const out = await submit(reportOf({ findings: [defect({ evidence: { command: "true", output: "x" } })] }), {
			cwd: missing,
		});
		expect(out.accepted).toBe(true);
		expect(out.state.report?.findings[0]?.basis).toBe("reasoning");
		expect(out.state.downgraded).toBe(1);
	});

	it("同一命令的 finding 与 check 只跑一次;跨 attempts(第二次提交)也不重跑", async () => {
		const command = `node -e "console.log('shared repro line')"`;
		const report = reportOf({
			checks: [check({ evidence: { command, output: "shared repro line" } })],
			findings: [defect({ evidence: { command, output: "shared repro line" } })],
		});
		const state = newState();
		const tool = createSubmitReportTool({ cwd, headSha: "H", state, maxAttempts: 3, validate: okValidate });
		await tool.execute("c-1", report, undefined, undefined, undefined as never);
		await tool.execute("c-2", report, undefined, undefined, undefined as never);
		expect(state.witnessChecked).toBe(1);
		expect(state.attempts).toBe(2);
	});

	it("targeted_tests 复跑 exit 0 且 outcome=pass → 接受", async () => {
		const out = await submit(
			reportOf({
				targeted_tests: [
					{
						file: "a.test.ts",
						command: `node -e "process.exit(0)" # vitest run a.test.ts`,
						outcome: "pass",
						failed: 0,
					},
				],
			}),
			{ cwd },
		);
		expect(out.accepted).toBe(true);
		expect(out.state.targetedChecked).toBe(1);
	});

	it("outcome 与复跑退出码不符 → TARGETED_OUTCOME_MISMATCH 仍拒收", async () => {
		const out = await submit(
			reportOf({
				targeted_tests: [
					{
						file: "a.test.ts",
						command: `node -e "process.exit(1)" # vitest run a.test.ts`,
						outcome: "pass",
						failed: 0,
					},
				],
			}),
			{ cwd },
		);
		expect(out.accepted).toBe(false);
		expect(out.codes).toEqual(["TARGETED_OUTCOME_MISMATCH"]);
		expect(out.text).toContain("TARGETED_OUTCOME_MISMATCH");
	});

	it("targeted 命令没跑起来(cwd 不可用)→ TARGETED_COMMAND_FAILED 仍拒收", async () => {
		const missing = path.join(cwd, "does-not-exist");
		const out = await submit(
			reportOf({
				targeted_tests: [{ file: "a.test.ts", command: "node --test a.test.ts", outcome: "pass", failed: 0 }],
			}),
			{ cwd: missing },
		);
		expect(out.accepted).toBe(false);
		expect(out.codes).toEqual(["TARGETED_COMMAND_FAILED"]);
	});
});

describe("salvage:attempts 用尽的保底接受", () => {
	let cwd = "";

	beforeEach(() => {
		cwd = fs.mkdtempSync(path.join(os.tmpdir(), "verify2-salvage-"));
	});

	afterEach(() => {
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it("非身份类硬违规在 attempts 用尽后降级接受(salvagedAccept)", async () => {
		const hard: ValidationResult["violations"] = [
			{ code: "TARGETED_SHAPE", message: "targeted_tests[0]: outcome=pass 时 failed 必须为 0" },
		];
		const out = await submit(reportOf({}), {
			cwd,
			maxAttempts: 1,
			validate: (input) => ({ violations: hard, downgrades: [], report: input, reportBytes: 0 }),
		});
		expect(out.accepted).toBe(true);
		expect(out.state.salvagedAccept).toBe(true);
		expect(out.state.report).toBeDefined();
		expect(out.text).toContain("Salvaged");
		expect(out.text).toContain("advisory");
	});

	it("身份类违规(RUN 三元组)用尽也不保底接受", async () => {
		const identity: ValidationResult["violations"] = [
			{ code: "RUN_HEAD_MISMATCH", message: 'run.head_sha 必须是 "X"' },
		];
		const out = await submit(reportOf({}), {
			cwd,
			maxAttempts: 1,
			validate: (input) => ({ violations: identity, downgrades: [], report: input, reportBytes: 0 }),
		});
		expect(out.accepted).toBe(false);
		expect(out.state.salvagedAccept).toBe(false);
		expect(out.text).toContain("Report rejected");
	});
});

describe("复跑 shell 解析(fish 等非 POSIX 家族回退 bash)", () => {
	it("保留 POSIX 家族用户 shell", () => {
		expect(resolveWitnessShell("/bin/bash")).toBe("/bin/bash");
		expect(resolveWitnessShell("/usr/bin/zsh")).toBe("/usr/bin/zsh");
		expect(resolveWitnessShell("/bin/sh")).toBe("/bin/sh");
	});
	it("非 POSIX 家族(fish/pwsh 等)与未设置时回退 bash", () => {
		expect(resolveWitnessShell("/usr/bin/fish")).toBe("bash");
		expect(resolveWitnessShell("pwsh")).toBe("bash");
		expect(resolveWitnessShell(undefined)).toBe("bash");
	});
});

describe("witness pipefail 与 targeted 文本佐证", () => {
	let cwd = "";

	beforeEach(() => {
		cwd = fs.mkdtempSync(path.join(os.tmpdir(), "verify2-pipefail-"));
	});

	afterEach(() => {
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it("runWitnessCommand 用 pipefail 拿到首个非零 pipeline 段退出码", () => {
		const originalShell = process.env.SHELL;
		process.env.SHELL = "/bin/bash";
		try {
			expect(runWitnessCommand(cwd, "exit 3 | true").exitCode).toBe(3);
		} finally {
			if (originalShell === undefined) delete process.env.SHELL;
			else process.env.SHELL = originalShell;
		}
	});

	it("unsupported pipefail shell 上命令继续执行且原退出码语义保留", () => {
		const originalShell = process.env.SHELL;
		process.env.SHELL = "/bin/sh";
		try {
			// 这一探针只用于决定受控期望;dash 不支持 pipefail 时返回非零。
			const probe = runWitnessCommand(cwd, "set -o pipefail");
			const supportsPipefail = probe.exitCode === 0;
			const run = runWitnessCommand(cwd, "exit 3 | true");
			expect(run.exitCode).toBe(supportsPipefail ? 3 : 0);
			expect(run.problem).toBeUndefined();
		} finally {
			if (originalShell === undefined) delete process.env.SHELL;
			else process.env.SHELL = originalShell;
		}
	});

	it("outcome=pass 但复跑输出写失败数 → TARGETED_TEXT_FAILURE_MISMATCH", () => {
		const store = createRunStore(
			() => ({ output: "Tests 2 failed (2)", exitCode: 0 }),
			newState(),
			(command) => command,
		);
		const violations = verifyTargetedTestsWithRunner(
			reportOf({
				targeted_tests: [{ file: "a.test.ts", command: "vitest run a.test.ts", outcome: "pass", failed: 0 }],
			}),
			store,
		);
		expect(violations.map((v) => v.code)).toEqual(["TARGETED_TEXT_FAILURE_MISMATCH"]);
		expect(violations[0]!.message).toContain("2 failed");
	});

	it("outcome=pass 且复跑输出写 0 failed → 无新增 violation", () => {
		const store = createRunStore(
			() => ({ output: "Tests 0 failed | 10 passed", exitCode: 0 }),
			newState(),
			(command) => command,
		);
		const violations = verifyTargetedTestsWithRunner(
			reportOf({
				targeted_tests: [{ file: "a.test.ts", command: "vitest run a.test.ts", outcome: "pass", failed: 0 }],
			}),
			store,
		);
		expect(violations).toEqual([]);
	});

	it("outcome=fail、失败文字与非零 exit 一致 → 只走既有 outcome 对账", () => {
		const store = createRunStore(
			() => ({ output: "2 failed", exitCode: 2 }),
			newState(),
			(command) => command,
		);
		const violations = verifyTargetedTestsWithRunner(
			reportOf({
				targeted_tests: [{ file: "a.test.ts", command: "vitest run a.test.ts", outcome: "fail", failed: 2 }],
			}),
			store,
		);
		expect(violations).toEqual([]);
	});

	it("outcome=fail 但复跑 exit=0 且无失败文字 → TARGETED_OUTCOME_MISMATCH 兜底", () => {
		const store = createRunStore(
			() => ({ output: "all passed", exitCode: 0 }),
			newState(),
			(command) => command,
		);
		const violations = verifyTargetedTestsWithRunner(
			reportOf({
				targeted_tests: [{ file: "a.test.ts", command: "vitest run a.test.ts", outcome: "fail", failed: 1 }],
			}),
			store,
		);
		expect(violations.map((v) => v.code)).toEqual(["TARGETED_OUTCOME_MISMATCH"]);
	});
});

// ---------- 回归:缓存键引号感知(引号内空白是语义,引号外只是排版) ----------
describe("RunStore 键归一:引号感知", () => {
	let cwd = "";

	beforeEach(() => {
		cwd = fs.mkdtempSync(path.join(os.tmpdir(), "verify2-key-"));
	});

	afterEach(() => {
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it("normalizeCommandKey:引号外空格/制表折叠、引号内空白与引号外换行原样、转义对保留", () => {
		expect(normalizeCommandKey('grep  "foo  bar"   f.txt')).toBe('grep "foo  bar" f.txt');
		expect(normalizeCommandKey("  grep 'foo  bar' f.txt  ")).toBe("grep 'foo  bar' f.txt");
		// 引号内单/双空格语义不同 → 键不同
		expect(normalizeCommandKey('grep "foo bar" f.txt')).not.toBe(normalizeCommandKey('grep "foo  bar" f.txt'));
		// 引号外换行是命令分隔符,与参数空格不同义 —— 原样保留,不并入折叠
		expect(normalizeCommandKey("echo a\necho   b")).toBe("echo a\necho b");
		expect(normalizeCommandKey("echo a  \n  echo b")).toBe("echo a\n echo b");
		expect(normalizeCommandKey("echo a\necho b")).not.toBe(normalizeCommandKey("echo a echo b"));
		// 成对识别转义 —— \" 不当引号边界,转义对整体保留
		const escaped = 'node -e "console.log(\\"x\\")"';
		expect(normalizeCommandKey(escaped)).toBe(escaped);
		expect(normalizeCommandKey('node  -e   "console.log(\\"x\\")"')).toBe(normalizeCommandKey(escaped));
		expect(normalizeCommandKey(escaped)).not.toBe('node -e "console.log("x")"');
	});

	it("同引号内空白的两条 witness 命令各自复跑;引号外空格变体共享缓存(集成)", async () => {
		const out = await submit(
			reportOf({
				findings: [
					defect({ title: "t1", evidence: { command: `node -e "console.log('x  y')"`, output: "x  y" } }),
					// 引号内双空格 → 输出不同 → 不得共享首条输出(否则诚实 witness 被误降)
					defect({
						path: "b.ts",
						line: 2,
						title: "t2",
						evidence: { command: `node -e "console.log('x y')"`, output: "x y" },
					}),
					// t1 的引号外空格变体(引号内容相同)→ shell 语义等价 → 与 t1 共享缓存,只真跑一次
					defect({
						path: "c.ts",
						line: 3,
						title: "t3",
						evidence: { command: `node   -e    "console.log('x  y')"`, output: "x  y" },
					}),
				],
			}),
			{ cwd },
		);
		expect(out.accepted).toBe(true);
		// 3 条 witness:两个不同键(t1/t3 同键共享、t2 独立)→ 真跑 2 次
		expect(out.state.witnessChecked).toBe(2);
		expect(out.state.report?.findings.every((f) => f.basis === "witness")).toBe(true);
	});
});

// ---------- 复跑面谓词:ALIGNED 随开关,修复面恒复跑 ----------
describe("isRerunWitnessCheck(单一谓词 + 逃生门)", () => {
	it("DIVERGED/UNCOVERED 恒复跑;ALIGNED 随 RERUN_ALIGNED;UNCHECKED/NOT_APPLICABLE 恒不复跑", () => {
		for (const flag of [true, false]) {
			expect(isRerunWitnessCheck("DIVERGED", flag)).toBe(true);
			expect(isRerunWitnessCheck("UNCOVERED", flag)).toBe(true);
			expect(isRerunWitnessCheck("UNCHECKED", flag)).toBe(false);
			expect(isRerunWitnessCheck("NOT_APPLICABLE", flag)).toBe(false);
		}
		expect(isRerunWitnessCheck("ALIGNED", true)).toBe(true);
		expect(isRerunWitnessCheck("ALIGNED", false)).toBe(false);
		// 默认参数读 env(未设 = 开)
		expect(isRerunWitnessCheck("ALIGNED")).toBe(true);
	});
});

// ---------- trigger 强校验在 witness 复跑降级之后 ----------
describe("SubmitReport trigger 强校验时序", () => {
	let cwd = "";

	beforeEach(() => {
		cwd = fs.mkdtempSync(path.join(os.tmpdir(), "verify2-submit-"));
	});

	afterEach(() => {
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it("无 trigger 但复跑对不上账的 witness 被降级 → 不因 trigger 拒收(不叠加惩罚)", async () => {
		const out = await submit(
			reportOf({
				findings: [
					defect({
						evidence: { command: `node -e "console.log('real output')"`, output: "fabricated output" },
					}),
				],
			}),
			{ cwd, requireTrigger: true },
		);
		expect(out.accepted).toBe(true);
		expect(out.state.report?.findings[0]?.basis).toBe("reasoning");
		expect(out.codes).not.toContain("FINDING_SHAPE");
	});

	it("无 trigger 且复跑吻合的 witness → FINDING_SHAPE 拒收(强校验照常)", async () => {
		const out = await submit(
			reportOf({
				findings: [
					defect({
						evidence: { command: `node -e "console.log('real output')"`, output: "real output" },
					}),
				],
			}),
			{ cwd, requireTrigger: true },
		);
		expect(out.accepted).toBe(false);
		expect(out.codes).toContain("FINDING_SHAPE");
	});

	it("requireTrigger 缺省:无 trigger 的报告不拒收(基线行为)", async () => {
		const out = await submit(
			reportOf({
				findings: [
					defect({
						evidence: { command: `node -e "console.log('real output')"`, output: "real output" },
					}),
				],
			}),
			{ cwd },
		);
		expect(out.accepted).toBe(true);
	});
});
