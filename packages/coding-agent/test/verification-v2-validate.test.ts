// verification-v2 校验单测:两条机械规则(quote 逐字 / 引用出 diff)+ 形状与上限。
// 投递链改造后:证据弱化 → 降级(不拒收);超上限 → 截断(不拒收);体积闸删除。
import { describe, expect, it } from "vitest";
import {
	CHECKS_MAX,
	DELIVERABLES_MAX,
	NOT_CHECKED_MAX,
	NOTES_MAX,
} from "../extensions/lingcode/verification-v2/constants.ts";
import type { AuditReport } from "../extensions/lingcode/verification-v2/schema.ts";
import {
	type AuditContext,
	checkTriggerRequirement,
	validateReport,
} from "../extensions/lingcode/verification-v2/validate.ts";

const BASE = "abc1234";
const HEAD = "def5678";
const DIGEST = "fnv1a:deadbeef";
const TASK = "Expose queue stats via `queue_info()` with numeric fields: `queued`, `active`, `done`, and `failed`.";

const FILES: Record<string, string> = {
	"src/other.ts": "export function queueInfo(): Record<string, number> {\n\treturn { queued: 0 };\n}\n",
	// 改动集内文件的 base 版本(真实 git 环境下 `git show base:src/x.ts` 有内容):
	// ALIGNED 与 DIVERGED 一样拒"出 diff"引用(CITATION_IN_DIFF)。
	"src/x.ts": "export function impl(): number {\n\treturn 1;\n}\n",
};

function makeContext(overrides: Partial<AuditContext> = {}): AuditContext {
	return {
		cwd: "/repo",
		baseRef: BASE,
		headSha: HEAD,
		packDigest: DIGEST,
		changedFiles: ["src/x.ts"],
		taskText: TASK,
		readAtBase: (file) => FILES[file],
		readFromDisk: (file) => FILES[file],
		...overrides,
	};
}

function makeReport(): AuditReport {
	return {
		schema: "lingcode.audit/2",
		run: { base_ref: BASE, head_sha: HEAD, pack_digest: DIGEST },
		reading: {
			goal: "暴露 queue 统计信息",
			deliverables: ["queue_info()"],
			constraints: ["字段名: queued/active/done/failed"],
			process: [],
		},
		targeted_tests: [
			{ file: "tests/queue.test.ts", command: "node --test tests/queue.test.ts", outcome: "pass", failed: 0 },
		],
		checks: [
			{
				id: "c1",
				source: { kind: "quote", text: "Expose queue stats via `queue_info()`" },
				expectation: "存在 queue_info() 且返回四个数值字段",
				where: "src/x.ts:10",
				observed: "已导出并返回 queued/active/done/failed",
				status: "ALIGNED",
				basis: "authority",
				evidence: { quote: "Expose queue stats via `queue_info()`" },
			},
		],
		not_checked: [],
		findings: [],
		notes: [],
	};
}

function run(report: AuditReport, ctx: AuditContext = makeContext()) {
	return validateReport(report, ctx);
}

function codes(report: AuditReport, ctx: AuditContext = makeContext()) {
	return run(report, ctx).violations.map((violation) => violation.code);
}

function dgCodes(report: AuditReport, ctx: AuditContext = makeContext()) {
	return run(report, ctx).downgrades.map((downgrade) => downgrade.code);
}

describe("validateReport:身份底线(拒收不变)", () => {
	it("合规报告 → 无 violations 无 downgrades", () => {
		const result = run(makeReport());
		expect(result.violations).toEqual([]);
		expect(result.downgrades).toEqual([]);
		expect(result.reportBytes).toBeGreaterThan(0);
	});

	it("run 回显不符 → RUN_*_MISMATCH", () => {
		const report = makeReport();
		report.run.base_ref = "other";
		expect(codes(report)).toContain("RUN_BASE_MISMATCH");
	});

	it("reading.goal 过短 → READING_SHAPE", () => {
		const report = makeReport();
		report.reading.goal = "短";
		expect(codes(report)).toContain("READING_SHAPE");
	});
});

describe("validateReport:体积闸删除(只计量不拒收)", () => {
	it("超大报告不再拒收;reportBytes 计量;原文不截断", () => {
		const report = makeReport();
		report.reading.goal = "x".repeat(64 * 1024);
		const result = run(report);
		expect(result.violations.map((v) => v.code)).not.toContain("REPORT_TOO_LARGE");
		expect(result.reportBytes).toBeGreaterThan(64 * 1024);
		// 体积不再是闸,报告本体不动
		expect(result.report.reading.goal).toHaveLength(64 * 1024);
	});
});

describe("validateReport:证据弱化 → 降级(不拒收)", () => {
	it("quote 来源不在请求原文 → QUOTE_NOT_IN_TASK 降级,check.basis 弱化为 reasoning", () => {
		const report = makeReport();
		report.checks[0]!.source = { kind: "quote", text: "支持并发写入与事务回滚" };
		const result = run(report);
		expect(result.violations).toEqual([]);
		expect(dgCodes(report)).toContain("QUOTE_NOT_IN_TASK");
		expect(result.report.checks[0]!.basis).toBe("reasoning");
	});

	it("inferred 来源缺 reasoning → INFERRED_NEEDS_REASONING 降级", () => {
		const report = makeReport();
		report.checks[0]!.source = { kind: "inferred", text: "" };
		expect(result_codes_to_downgrade(report)).toEqual(["INFERRED_NEEDS_REASONING"]);
	});

	it("authority 引用落在改动集内(CITATION_IN_DIFF)→ 降级(修复面:status=DIVERGED)", () => {
		const report = makeReport();
		report.checks[0]!.status = "DIVERGED";
		report.checks[0]!.evidence = { ref: "src/x.ts:10", quote: "export function queueInfo()" };
		expect(codes(report)).toEqual([]);
		expect(dgCodes(report)).toContain("CITATION_IN_DIFF");
	});

	it("authority 引用出 diff 但 quote 不在文件 → QUOTE_NOT_IN_FILE 降级(修复面:status=DIVERGED)", () => {
		const report = makeReport();
		report.checks[0]!.status = "DIVERGED";
		report.checks[0]!.evidence = { ref: "src/other.ts:1", quote: "const doesNotExist = 1;" };
		expect(dgCodes(report)).toContain("QUOTE_NOT_IN_FILE");
		expect(codes(report)).toEqual([]);
	});

	it("authority 引用逐字命中 base 文件 → 通过(无降级)", () => {
		const report = makeReport();
		report.checks[0]!.evidence = { ref: "src/other.ts:1", quote: "export function queueInfo()" };
		const result = run(report);
		expect(result.violations).toEqual([]);
		expect(result.downgrades).toEqual([]);
	});

	it("pre_image 形式(git show <base>:path)允许引用改动集内路径", () => {
		const report = makeReport();
		report.checks[0]!.evidence = { ref: `git show ${BASE}:src/other.ts`, quote: "return { queued: 0 }" };
		expect(run(report).downgrades).toEqual([]);
	});

	it("authority 缺 quote → QUOTE_REQUIRED 降级(修复面:status=DIVERGED)", () => {
		const report = makeReport();
		report.checks[0]!.status = "DIVERGED";
		report.checks[0]!.evidence = { ref: "src/other.ts:1" };
		expect(dgCodes(report)).toContain("QUOTE_REQUIRED");
	});

	it("ALIGNED 也走完整引用校验 —— quote 不在文件/出 diff/缺 evidence 都降级", () => {
		const noQuoteCheck = makeReport();
		noQuoteCheck.checks[0]!.evidence = { ref: "src/other.ts:1", quote: "const doesNotExist = 1;" };
		const result = run(noQuoteCheck);
		expect(result.violations).toEqual([]);
		expect(result.downgrades.map((d) => d.code)).toContain("QUOTE_NOT_IN_FILE");
		expect(result.report.checks[0]!.basis).toBe("reasoning");

		const inDiff = makeReport();
		inDiff.checks[0]!.evidence = { ref: "src/x.ts:10", quote: "export function impl(): number {" };
		expect(dgCodes(inDiff)).toContain("CITATION_IN_DIFF");

		const bare = makeReport();
		bare.checks[0]!.evidence = undefined;
		expect(dgCodes(bare)).toContain("EVIDENCE_REQUIRED");
		expect(run(bare).report.checks[0]!.basis).toBe("reasoning");

		// 逐字命中 base 文件的 ALIGNED 引用仍通过(严格校验不是一律降级)
		const ok = makeReport();
		ok.checks[0]!.evidence = { ref: "src/other.ts:1", quote: "export function queueInfo()" };
		expect(run(ok).downgrades).toEqual([]);
	});

	it("ALIGNED 的 ref 读不到 → CITATION_UNREADABLE 降级", () => {
		const report = makeReport();
		report.checks[0]!.evidence = { ref: "src/missing.ts:1", quote: "anything" };
		const result = run(report);
		expect(result.downgrades.map((d) => d.code)).toContain("CITATION_UNREADABLE");
		expect(result.report.checks[0]!.basis).toBe("reasoning");
	});

	it("witness check 缺 command/output → WITNESS_SHAPE 降级为 reasoning", () => {
		const report = makeReport();
		report.checks[0]!.basis = "witness";
		report.checks[0]!.evidence = { command: "node -e 'process.exit(0)'" };
		const result = run(report);
		expect(result.violations).toEqual([]);
		expect(result.downgrades.map((d) => d.code)).toContain("WITNESS_SHAPE");
		expect(result.report.checks[0]!.basis).toBe("reasoning");
	});

	it("UNCOVERED + witness → UNCOVERED_BASIS 降级;UNCOVERED + authority 缺证据 → EVIDENCE_REQUIRED/EVIDENCE 降级;UNCOVERED + authority 命中请求原文 → 通过", () => {
		const asWitness = makeReport();
		asWitness.checks[0]!.status = "UNCOVERED";
		asWitness.checks[0]!.basis = "witness";
		asWitness.checks[0]!.where = "no change found";
		expect(dgCodes(asWitness)).toContain("UNCOVERED_BASIS");

		const missingQuote = makeReport();
		missingQuote.checks[0]!.status = "UNCOVERED";
		missingQuote.checks[0]!.where = "no change found";
		missingQuote.checks[0]!.evidence = {};
		const downgrade = run(missingQuote);
		expect(downgrade.violations).toEqual([]);
		expect(downgrade.downgrades.map((d) => d.code)).toContain("QUOTE_REQUIRED");
		// 降级后 UNCOVERED+reasoning:classify 恒 P2,不进修复清单
		expect(downgrade.report.checks[0]!.basis).toBe("reasoning");

		const ok = makeReport();
		ok.checks[0]!.status = "UNCOVERED";
		ok.checks[0]!.where = "no change found";
		ok.checks[0]!.evidence = { quote: "and `failed`" };
		expect(run(ok).downgrades).toEqual([]);
	});

	it("降级后的 authority finding 不再撞 NON_DEFECT_CHECKS_REQUIRED(自动降级豁免)", () => {
		const report = makeReport();
		report.findings = [
			{
				class: "DEFECT",
				basis: "authority",
				path: "src/x.ts",
				line: 3,
				title: "空输入返回 0",
				expected: "抛错",
				observed: "返回 0",
				evidence: { quote: "请求里根本没有这句原文" }, // 不在请求原文 → 降级
			},
		];
		const result = run(report);
		expect(result.violations.map((v) => v.code)).not.toContain("NON_DEFECT_CHECKS_REQUIRED");
		expect(result.downgrades.map((d) => d.code)).toContain("QUOTE_NOT_IN_TASK");
		expect(result.report.findings[0]!.basis).toBe("reasoning");
	});

	it("模型显式交的 basis=reasoning 缺排查 → 降级记 advisory,不再拒收", () => {
		const report = makeReport();
		report.findings = [
			{
				class: "DEFECT",
				basis: "reasoning",
				path: "src/x.ts",
				line: 3,
				title: "空输入返回 0",
				expected: "抛错",
				observed: "返回 0",
				evidence: {},
			},
		];
		const result = run(report);
		expect(result.violations).toEqual([]);
		expect(result.downgrades.map((d) => d.code)).toContain("NON_DEFECT_CHECKS_REQUIRED");
		// 排查齐了 → 无注记
		const diligent = makeReport();
		diligent.findings = [
			{
				class: "DEFECT",
				basis: "reasoning",
				path: "src/x.ts",
				line: 3,
				title: "空输入返回 0",
				expected: "抛错",
				observed: "返回 0",
				evidence: {},
				non_defect_checks: ["checked upstream", "not documented", "no external contract"],
			},
		];
		expect(run(diligent).downgrades).toEqual([]);
	});
});

describe("validateReport:target-linked witness finding 永不降级", () => {
	it("绑定失败 targeted 的 witness finding 缺 output → 保持 WITNESS_SHAPE 拒收(非降级)", () => {
		const report = makeReport();
		report.targeted_tests = [{ file: "a.test.ts", command: "vitest run a.test.ts", outcome: "fail", failed: 1 }];
		report.checks = [];
		report.findings = [
			{
				class: "DEFECT",
				basis: "witness",
				path: "a.test.ts",
				line: 1,
				title: "targeted 失败",
				expected: "pass",
				observed: "1 failed",
				evidence: { command: "vitest run a.test.ts" }, // 缺 output
			},
		];
		expect(codes(report)).toContain("WITNESS_SHAPE");
		expect(dgCodes(report)).not.toContain("WITNESS_SHAPE");
	});

	it("同落点绑定转移:targeted 豁免仍查询失败命令集,不因降级语义放水", () => {
		const report = makeReport();
		report.targeted_tests = [{ file: "a.test.ts", command: "vitest run a.test.ts", outcome: "fail", failed: 2 }];
		report.checks = [
			{
				id: "c1",
				source: { kind: "quote", text: "Expose queue stats via `queue_info()`" },
				expectation: "E",
				where: "a.test.ts:1",
				observed: "2 failed",
				status: "DIVERGED",
				basis: "witness",
				evidence: { command: "vitest run a.test.ts", output: "2 failed" },
			},
		];
		// witness check 数(1)不超上限;链接成立的 REQUIRED blocker 不占 witness 名额 → 无 LIMIT_WITNESS
		expect(codes(report)).not.toContain("LIMIT_WITNESS");
	});
});

describe("validateReport:列表超上限 → 截断 + 降级注记(不拒收)", () => {
	it("reading.deliverables 13 条 → 截断 12 条 + LIMIT_DELIVERABLES_TRUNCATED,不再整份拒收", () => {
		const report = makeReport();
		report.reading.deliverables = Array.from({ length: DELIVERABLES_MAX + 1 }, (_, i) => `d${i}`);
		const result = run(report);
		expect(result.violations).toEqual([]);
		expect(result.downgrades.map((d) => d.code)).toContain("LIMIT_DELIVERABLES_TRUNCATED");
		expect(result.report.reading.deliverables).toHaveLength(DELIVERABLES_MAX);
	});

	it("checks 超 CHECKS_MAX 只砍 checks 尾部,not_checked/notes 不被共享预算牵连", () => {
		const report = makeReport();
		const base = makeReport().checks[0]!;
		report.checks = Array.from({ length: CHECKS_MAX + 2 }, (_, i) => ({ ...base, id: `c${i}` }));
		report.not_checked = Array.from({ length: 3 }, (_, i) => ({ item: `i${i}`, reason: "no time" }));
		report.notes = [
			{ category: "QUALITY", path: "src/x.ts", line: 1, title: "n1", rationale: "r" },
			{ category: "OBSERVATION", path: "src/x.ts", line: 2, title: "n2", rationale: "r" },
		];
		const result = run(report);
		expect(result.violations).toEqual([]);
		expect(result.downgrades.map((d) => d.code)).toContain("LIMIT_CHECKS_TRUNCATED");
		expect(result.report.checks).toHaveLength(CHECKS_MAX);
		expect(result.report.checks.at(-1)!.id).toBe(`c${CHECKS_MAX - 1}`);
		expect(result.report.not_checked).toHaveLength(3);
		expect(result.report.notes).toHaveLength(2);
		// 截断注记走 downgrades 明细,不追加进 not_checked(防自撞上限)
	});

	it("not_checked/notes 各自按独立上限截尾,checks 不受牵连", () => {
		const report = makeReport();
		report.not_checked = Array.from({ length: NOT_CHECKED_MAX + 2 }, (_, i) => ({
			item: `i${i}`,
			reason: "no time",
		}));
		report.notes = Array.from({ length: NOTES_MAX + 1 }, (_, i) => ({
			category: "QUALITY" as const,
			path: "src/x.ts",
			line: i,
			title: `n${i}`,
			rationale: "r",
		}));
		const result = run(report);
		expect(result.violations).toEqual([]);
		expect(result.downgrades.map((d) => d.code)).toContain("LIMIT_NOT_CHECKED_TRUNCATED");
		expect(result.downgrades.map((d) => d.code)).toContain("LIMIT_NOTES_TRUNCATED");
		expect(result.report.not_checked).toHaveLength(NOT_CHECKED_MAX);
		expect(result.report.notes).toHaveLength(NOTES_MAX);
		expect(result.report.checks).toHaveLength(1);
	});

	it("id 重复 / expectation 空白 / not_checked 空白 / rationale 空白 → 仍拒收(语义底线)", () => {
		const dup = makeReport();
		dup.checks = [dup.checks[0]!, { ...dup.checks[0]! }];
		expect(codes(dup)).toContain("DUPLICATE_CHECK_ID");

		const blank = makeReport();
		blank.checks[0]!.observed = "  ";
		expect(codes(blank)).toContain("CHECK_SHAPE");

		const notChecked = makeReport();
		notChecked.not_checked = [{ item: "并发行为", reason: "   " }];
		expect(codes(notChecked)).toContain("NOT_CHECKED_SHAPE");

		const notes = makeReport();
		notes.notes = [{ category: "QUALITY", path: "src/x.ts", line: 2, title: "格式不一致", rationale: "" }];
		expect(codes(notes)).toContain("NOTE_SHAPE");

		const empty = makeReport();
		empty.checks = [];
		expect(codes(empty)).toContain("NO_CHECKS");
	});
});

describe("validateReport:targeted 承接对账(拒收不变)", () => {
	it("targeted_tests 缺失(空数组)且无 not_checked 说明 → TARGETED_TESTS_REQUIRED", () => {
		const report = makeReport();
		report.targeted_tests = [];
		expect(codes(report)).toContain("TARGETED_TESTS_REQUIRED");
	});

	it("targeted_tests 空可以用 not_checked(test)逃生舱,但必须说明跑不了的原因", () => {
		const report = makeReport();
		report.targeted_tests = [];
		report.not_checked = [
			{
				item: "no runnable test for this feature",
				reason: "no vitest binary in this environment - cannot run tests",
			},
		];
		expect(codes(report)).not.toContain("TARGETED_TESTS_REQUIRED");

		const lazy = makeReport();
		lazy.targeted_tests = [];
		lazy.not_checked = [{ item: "I didn't test the encoding path", reason: "out of scope for this report" }];
		expect(codes(lazy)).toContain("TARGETED_TESTS_REQUIRED");
	});

	it("targeted_tests 命令不是测试运行器 → TARGETED_NOT_TEST_RUNNER", () => {
		const report = makeReport();
		report.targeted_tests = [{ file: "a.ts", command: "grep -rn cache src/", outcome: "pass", failed: 0 }];
		expect(codes(report)).toContain("TARGETED_NOT_TEST_RUNNER");
	});

	it("outcome 与 failed 数自相矛盾 → TARGETED_SHAPE", () => {
		const pass = makeReport();
		pass.targeted_tests = [{ file: "a.test.ts", command: "vitest run a.test.ts", outcome: "pass", failed: 2 }];
		expect(codes(pass)).toContain("TARGETED_SHAPE");

		const fail = makeReport();
		fail.targeted_tests = [{ file: "a.test.ts", command: "vitest run a.test.ts", outcome: "fail", failed: 0 }];
		expect(codes(fail)).toContain("TARGETED_SHAPE");
	});

	it("失败的目标测试必须有同命令 witness finding 承接 → TARGETED_FAILURE_UNREPORTED", () => {
		const missing = makeReport();
		missing.targeted_tests = [{ file: "a.test.ts", command: "vitest run a.test.ts", outcome: "fail", failed: 1 }];
		expect(codes(missing)).toContain("TARGETED_FAILURE_UNREPORTED");
		expect(dgCodes(missing)).not.toContain("TARGETED_FAILURE_UNREPORTED");

		const covered = makeReport();
		covered.findings = [
			{
				class: "DEFECT",
				basis: "witness",
				path: "a.test.ts",
				line: 1,
				title: "fallback 分支缺覆盖",
				expected: "2 passed",
				observed: "1 failed",
				evidence: { command: "vitest run a.test.ts", output: "1 failed" },
			},
		];
		expect(codes(covered)).not.toContain("TARGETED_FAILURE_UNREPORTED");
	});

	it("命令吞退出码(|| true)→ TARGETED_SHAPE", () => {
		const report = makeReport();
		report.targeted_tests = [
			{ file: "a.test.ts", command: "vitest run a.test.ts || true", outcome: "pass", failed: 0 },
		];
		expect(codes(report)).toContain("TARGETED_SHAPE");
	});

	it("多行命令末行接恒零命令同样吞码(回归补充)", () => {
		for (const mask of ["vitest run a.test.ts\ntrue", "vitest run a.test.ts\necho done", "pytest a.py\n:"]) {
			const report = makeReport();
			report.targeted_tests = [{ file: "a.test.ts", command: mask, outcome: "pass", failed: 0 }];
			expect(codes(report), mask).toContain("TARGETED_SHAPE");
		}
		for (const real of [
			"pytest a.py\npytest b.py",
			"cat > /tmp/run.sh <<'EOF'\necho running\nvitest run a.test.ts\nEOF\nbash /tmp/run.sh",
			"cat > /tmp/run.sh <<'EOF'\ntrue\nEOF",
			"vitest run a.test.ts\n",
		]) {
			const report = makeReport();
			report.targeted_tests = [{ file: "a.test.ts", command: real, outcome: "pass", failed: 0 }];
			expect(codes(report), real).not.toContain("TARGETED_SHAPE");
		}
		const bare = makeReport();
		bare.targeted_tests = [{ file: "a.test.ts", command: "true", outcome: "pass", failed: 0 }];
		expect(codes(bare)).not.toContain("TARGETED_SHAPE");
	});

	it("targeted 失败绑定的 witness finding 不占 WITNESS_MAX 名额", () => {
		const report = makeReport();
		const failCmd = "vitest run a.test.ts";
		report.targeted_tests = [{ file: "a.test.ts", command: failCmd, outcome: "fail", failed: 2 }];
		report.checks = [1, 2].map((i) => ({
			id: `c${i}`,
			source: { kind: "quote" as const, text: "Expose queue stats via `queue_info()`" },
			expectation: "E",
			where: "src/x.ts:1",
			observed: "O",
			status: "DIVERGED" as const,
			basis: "witness" as const,
			evidence: { command: `node -e 'console.log(${i})'`, output: `${i}` },
		}));
		report.findings = [
			{
				class: "DEFECT" as const,
				basis: "witness" as const,
				path: "a.test.ts",
				line: 1,
				title: "targeted 失败",
				expected: "pass",
				observed: "2 failed",
				evidence: { command: failCmd, output: "2 failed" },
			},
		];
		expect(codes(report)).not.toContain("LIMIT_WITNESS");
	});

	it("witness 名额只对 findings 计数;check 级 witness 不占名额", () => {
		const report = makeReport();
		// 3 个 DIVERGED witness check:旧口径会撞 WITNESS_MAX=2 整份拒收;新口径 check 不计 → 通过
		report.checks = [1, 2, 3].map((i) => ({
			id: `c${i}`,
			source: { kind: "quote" as const, text: "Expose queue stats via `queue_info()`" },
			expectation: "E",
			where: "src/x.ts:1",
			observed: "O",
			status: "DIVERGED" as const,
			basis: "witness" as const,
			evidence: { command: `node -e 'console.log(${i})'`, output: `out${i}` },
		}));
		expect(codes(report)).not.toContain("LIMIT_WITNESS");
	});

	it("findings 侧 witness 超名额仍拒收;第 3 个缺 output 的降级后不再占名额", () => {
		const over = makeReport();
		over.findings = [1, 2, 3].map((i) => ({
			class: "DEFECT" as const,
			basis: "witness" as const,
			path: `src/f${i}.ts`,
			line: i,
			title: `t${i}`,
			expected: "E",
			observed: "O",
			evidence: { command: `node -e 'console.log(${i})'`, output: `${i}` },
		}));
		expect(codes(over)).toContain("LIMIT_WITNESS");

		const downgradeCase = makeReport();
		// 第 3 条缺 output → 降级为 reasoning 后 witness 计数回落到 2 → 不再拒收
		downgradeCase.findings = [1, 2, 3].map((i) => ({
			class: "DEFECT" as const,
			basis: "witness" as const,
			path: `src/f${i}.ts`,
			line: i,
			title: `t${i}`,
			expected: "E",
			observed: "O",
			evidence: i < 3 ? { command: `node -e 'console.log(${i})'`, output: `${i}` } : { command: "true" },
		}));
		const result = run(downgradeCase);
		expect(result.violations.map((v) => v.code)).not.toContain("LIMIT_WITNESS");
		expect(result.downgrades.map((d) => d.code)).toContain("WITNESS_SHAPE");
	});
});

/** helper:违规侧与降级侧唯一的降级码(快速断言单码场景)。 */
function result_codes_to_downgrade(report: AuditReport): string[] {
	const result = run(report);
	expect(result.violations).toEqual([]);
	return result.downgrades.map((d) => d.code);
}

// ---------- 回归:豁免载体永不截断(截断不得自造拒收) ----------
describe("not_checked 截断 × targeted 豁免的交互", () => {
	it("尾部豁免 not_checked(测试跑不了)不被截断,空 targeted_tests 不再误拒", () => {
		const report = makeReport();
		report.not_checked = [
			...Array.from({ length: NOT_CHECKED_MAX + 1 }, (_, i) => ({ item: `fill ${i}`, reason: "no time" })),
			{
				item: "no runnable test for this feature",
				reason: "no vitest binary in this environment - cannot run tests",
			},
		];
		report.targeted_tests = []; // 环境跑不了测试 → 合法空 targeted
		const result = run(report);
		expect(result.violations.map((v) => v.code)).not.toContain("TARGETED_TESTS_REQUIRED");
		expect(result.downgrades.map((d) => d.code)).toContain("LIMIT_NOT_CHECKED_TRUNCATED");
		// 豁免条目在尾部也不会被截掉(钉住);可牺牲条目按尾部截断
		const items = result.report.not_checked.map((n) => n.item);
		expect(items).toContain("no runnable test for this feature");
		expect(result.report.not_checked.length).toBeLessThanOrEqual(NOT_CHECKED_MAX);
	});
});

// ---------- 豁免载体计额 + 钉住上限 2 ----------
describe("豁免计额与钉住上限", () => {
	it("waive 形刷量仍受独立上限约束:3 条豁免只钉住前 2,第 3 条按普通条目尾部牺牲", () => {
		const report = makeReport();
		report.not_checked = [
			...Array.from({ length: NOT_CHECKED_MAX + 1 }, (_, i) => ({ item: `fill ${i}`, reason: "no time" })),
			...Array.from({ length: 3 }, (_, i) => ({
				item: `no runnable test ${i} for this feature`,
				reason: "cannot run tests in this environment",
			})),
		];
		report.targeted_tests = [];
		const result = run(report);
		expect(result.downgrades.map((d) => d.code)).toContain("LIMIT_NOT_CHECKED_TRUNCATED");
		// 豁免占额度:钉住 2 条后总量仍压回 NOT_CHECKED_MAX(不是 8 + 豁免数)
		expect(result.report.not_checked.length).toBeLessThanOrEqual(NOT_CHECKED_MAX);
		const waivedKept = result.report.not_checked.filter(
			(n) => /no runnable test/.test(n.item) && n.reason.includes("cannot"),
		).length;
		expect(waivedKept).toBe(2);
		expect(result.violations.map((v) => v.code)).not.toContain("TARGETED_TESTS_REQUIRED");
	});
});

// ---------- DEEP_REVIEW trigger 强校验 ----------
describe("checkTriggerRequirement:trigger 形状检查", () => {
	function authorityFinding(trigger?: string) {
		return {
			class: "DEFECT" as const,
			basis: "authority" as const,
			path: "src/x.ts",
			line: 3,
			title: "空输入返回 0",
			expected: "抛错",
			observed: "返回 0",
			// src/other.ts 在被引文件集内、不在改动集 → 引用合法,stays authority
			evidence: { ref: "src/other.ts", quote: "queueInfo" },
			...(trigger ? { trigger } : {}),
		};
	}
	function witnessFinding(trigger?: string) {
		return {
			class: "DEFECT" as const,
			basis: "witness" as const,
			path: "src/x.ts",
			line: 3,
			title: "空输入返回 0",
			expected: "抛错",
			observed: "返回 0",
			evidence: { command: "node -e 'print(0)'", output: "0" },
			...(trigger ? { trigger } : {}),
		};
	}
	function triggerCodes(report: AuditReport) {
		return checkTriggerRequirement(report).map((violation) => violation.code);
	}

	it("authority 缺 trigger → FINDING_SHAPE;带 trigger 通过", () => {
		const missing = makeReport();
		missing.findings = [authorityFinding()];
		expect(triggerCodes(missing)).toContain("FINDING_SHAPE");

		const ok = makeReport();
		ok.findings = [authorityFinding("empty array input -> TypeError at src/x.ts:12")];
		expect(triggerCodes(ok)).toEqual([]);
	});

	it("witness 缺 trigger → FINDING_SHAPE;带 trigger 通过", () => {
		const missing = makeReport();
		missing.findings = [witnessFinding()];
		expect(triggerCodes(missing)).toContain("FINDING_SHAPE");

		const ok = makeReport();
		ok.findings = [witnessFinding("run with no args -> non-zero exit")];
		expect(triggerCodes(ok)).toEqual([]);
	});

	it("reasoning 项不要求 trigger(恒 advisory,不进修复清单)", () => {
		const report = makeReport();
		report.findings = [{ ...witnessFinding(), basis: "reasoning" as const }];
		expect(triggerCodes(report)).toEqual([]);
	});

	it("validate 层降级为 reasoning 的项不再要求 trigger(按最终 basis)", () => {
		const report = makeReport();
		report.findings = [
			{
				class: "DEFECT",
				basis: "authority",
				path: "src/x.ts",
				line: 3,
				title: "空输入返回 0",
				expected: "抛错",
				observed: "返回 0",
				evidence: { quote: "请求里根本没有这句原文" }, // 不在请求原文 → 降级 reasoning
			},
		];
		const result = run(report, makeContext());
		expect(result.downgrades.map((d) => d.code)).toContain("QUOTE_NOT_IN_TASK");
		expect(result.report.findings[0]!.basis).toBe("reasoning");
		expect(triggerCodes(result.report)).toEqual([]);
	});

	it("失败 targeted 绑定的 REQUIRED blocker:文案不给降为 reasoning 的误导出路", () => {
		const report = makeReport();
		report.targeted_tests = [{ file: "a.test.ts", command: "vitest run a.test.ts", outcome: "fail", failed: 1 }];
		report.findings = [witnessFinding(undefined)];
		report.findings[0]!.evidence = { command: "vitest run a.test.ts", output: "1 failed" };
		const violations = checkTriggerRequirement(report);
		expect(violations.map((v) => v.code)).toEqual(["FINDING_SHAPE"]);
		expect(violations[0]!.message).toContain("REQUIRED blocker");
		expect(violations[0]!.message).not.toContain("降为 reasoning(advisory)");
	});
});
