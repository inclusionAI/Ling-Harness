// 投递链语义矩阵(CI 固化):把"哪些码硬拒、哪些码降级接受"钉进测试。
// 来源:对观察到的提交模式的归纳。
// 固定的是分类学(硬码在任何策略下不得被接受),不是对特定任务的特判。
import { describe, expect, it } from "vitest";
import { classifyReport } from "../extensions/lingcode/verification-v2/classify.ts";
import type { AuditReport, SubmittedFinding } from "../extensions/lingcode/verification-v2/schema.ts";
import { coerceSubmitReport } from "../extensions/lingcode/verification-v2/schema.ts";
import { type AuditContext, validateReport } from "../extensions/lingcode/verification-v2/validate.ts";

const BASE = "abc1234";
const HEAD = "def5678";
const DIGEST = "fnv1a:deadbeef";
const TASK = "Expose queue stats via `queue_info()` with numeric fields: `queued`, `active`, `done`, and `failed`.";

const FILES: Record<string, string> = {
	"src/other.ts": "export function queueInfo(): Record<string, number> {\n\treturn { queued: 0 };\n}\n",
	"src/x.ts": "export function impl(): number {\n\treturn 1;\n}\n",
};

function ctx(): AuditContext {
	return {
		cwd: "/repo",
		baseRef: BASE,
		headSha: HEAD,
		packDigest: DIGEST,
		changedFiles: ["src/x.ts"],
		taskText: TASK,
		readAtBase: (file) => FILES[file],
		readFromDisk: (file) => FILES[file],
	};
}

function minimalReport(): AuditReport {
	return {
		schema: "lingcode.audit/2",
		run: { base_ref: BASE, head_sha: HEAD, pack_digest: DIGEST },
		reading: { goal: "暴露 queue 统计信息(≥8 字)", deliverables: [], constraints: [], process: [] },
		checks: [
			{
				id: "c1",
				source: { kind: "quote", text: "Expose queue stats via `queue_info()`" },
				expectation: "E",
				where: "src/x.ts:10",
				observed: "O",
				status: "ALIGNED",
				basis: "authority",
				evidence: { quote: "Expose queue stats via `queue_info()`" },
			},
		],
		not_checked: [],
		findings: [],
		notes: [],
		targeted_tests: [
			{ file: "tests/queue.test.ts", command: "node --test tests/queue.test.ts", outcome: "pass", failed: 0 },
		],
	};
}

/** 身份类码命中时,无论其余多干净都不得出现"可接受的分类"。 */
describe("投递链语义矩阵(硬拒码 + 降级全类目)", () => {
	it("身份硬码:run 三元组对不上 → 永不进入接受分类(violation 非空)", () => {
		for (const patch of [
			(report: AuditReport) => {
				report.run.base_ref = "wrong";
			},
			(report: AuditReport) => {
				report.run.head_sha = "wrong";
			},
			(report: AuditReport) => {
				report.run.pack_digest = "wrong";
			},
		]) {
			const report = minimalReport();
			patch(report);
			const report0 = report.not_checked ?? [];
			expect(validateReport(report, ctx()).violations.length).toBeGreaterThan(0);
			expect(report0).not.toBeNull();
		}
	});

	it("常见证据码全部走降级通道(违拒收=0),各自产生对应 downgrade 注记", () => {
		const scenarios: Array<{ name: string; mutate: (report: AuditReport) => void; code: string }> = [
			{
				name: "body量超限(原 REPORT_TOO_LARGE 硬拦)",
				mutate: (report) => {
					report.reading.goal = "g".repeat(32 * 1024);
				},
				code: "__none__", // 体积不再是任何 violation/downgrade,只进 reportBytes 计量
			},
			{
				name: "quote 不在请求原文",
				mutate: (report) => {
					report.checks[0]!.source = { kind: "quote", text: "不在这份请求原文里的引用" };
				},
				code: "QUOTE_NOT_IN_TASK",
			},
			{
				name: "authority 引用落 diff 内(修复面,钉在 DIVERGED)",
				mutate: (report) => {
					report.checks[0]!.status = "DIVERGED";
					report.checks[0]!.evidence = { ref: "src/x.ts:1", quote: "export const x = 1;" };
				},
				code: "CITATION_IN_DIFF",
			},
			{
				name: "ALIGNED 引用落 diff 内(观察面同样走严格校验)",
				mutate: (report) => {
					report.checks[0]!.evidence = { ref: "src/x.ts:1", quote: "export const x = 1;" };
				},
				code: "CITATION_IN_DIFF",
			},
			{
				name: "authority 缺 quote(修复面,DIVERGED)",
				mutate: (report) => {
					report.checks[0]!.status = "DIVERGED";
					report.checks[0]!.evidence = { ref: "src/other.ts:1" };
				},
				code: "QUOTE_REQUIRED",
			},
			{
				name: "inferred 缺 reasoning",
				mutate: (report) => {
					report.checks[0]!.source = { kind: "inferred", text: "" };
				},
				code: "INFERRED_NEEDS_REASONING",
			},
			{
				name: "witness 缺 output",
				mutate: (report) => {
					report.checks[0]!.basis = "witness";
					report.checks[0]!.evidence = { command: "node -e 0" };
				},
				code: "WITNESS_SHAPE",
			},
			{
				name: "UNCOVERED 用 witness",
				mutate: (report) => {
					report.checks[0]!.status = "UNCOVERED";
					report.checks[0]!.basis = "witness";
					report.checks[0]!.where = "no change found";
				},
				code: "UNCOVERED_BASIS",
			},
		];
		for (const scenario of scenarios) {
			const report = minimalReport();
			scenario.mutate(report);
			const result = validateReport(report, ctx());
			expect(result.violations, scenario.name).toEqual([]);
			if (scenario.code !== "__none__") {
				expect(
					result.downgrades.map((d) => d.code),
					scenario.name,
				).toContain(scenario.code);
			}
		}
	});

	it("结构/targeted 承接硬码仍拒收(不是过程性,是语义本体)", () => {
		const scenarios: Array<{ name: string; mutate: (report: AuditReport) => void; code: string }> = [
			{
				name: "expectation 空白",
				mutate: (report) => {
					report.checks[0]!.observed = " ";
				},
				code: "CHECK_SHAPE",
			},
			{
				name: "checks 为空",
				mutate: (report) => {
					report.checks = [];
				},
				code: "NO_CHECKS",
			},
			{
				name: "失败 targeted 无 witness finding 承接",
				mutate: (report) => {
					report.targeted_tests = [
						{ file: "a.test.ts", command: "vitest run a.test.ts", outcome: "fail", failed: 1 },
					];
				},
				code: "TARGETED_FAILURE_UNREPORTED",
			},
		];
		for (const scenario of scenarios) {
			const report = minimalReport();
			scenario.mutate(report);
			const result = validateReport(report, ctx());
			expect(
				result.violations.map((v) => v.code),
				scenario.name,
			).toContain(scenario.code);
			expect(result.downgrades, scenario.name).not.toContain(
				expect.objectContaining({ code: scenario.code }) as never,
			);
		}
	});

	it("降级报告经 classify 后无 P0/P1 authority|witness 条目(降级从不进修复轮)", () => {
		const report = minimalReport();
		// 一条坏引用的 authority finding(会被降级)+ 一条完好 witness finding(不降级)
		const bad: SubmittedFinding = {
			class: "DEFECT",
			basis: "authority",
			path: "a.ts",
			line: 1,
			title: "引用不在请求原文",
			expected: "E",
			observed: "O",
			evidence: { quote: "请求原文里没有的句子" },
		};
		report.findings = [bad];
		const result = validateReport(report, ctx());
		const classified = classifyReport({ report: result.report });
		expect(result.downgrades.map((d) => d.code)).toContain("QUOTE_NOT_IN_TASK");
		// 被降级的 authority → P2 advisory
		expect(classified.findings.every((finding) => finding.priority === "P2")).toBe(true);
		expect(classified.action).toBe("clear");
	});

	it("wire 宽松形经 coerce 收敛:裸字符串 check/not_checked 与缺省 schema 可被接受", () => {
		const raw = {
			run: { base_ref: BASE, head_sha: HEAD, pack_digest: DIGEST },
			reading: { goal: "暴露 queue 统计信息(≥8 字)", deliverables: [], constraints: [], process: [] },
			checks: ["观察了一处行为,未及逐项核对"],
			not_checked: ["并发路径"],
			targeted_tests: [
				{ file: "tests/queue.test.ts", command: "node --test tests/queue.test.ts", outcome: "pass", failed: 0 },
			],
			findings: [],
			notes: [],
		};
		const coerced = coerceSubmitReport(raw as never);
		expect(coerced.schema).toBe("lingcode.audit/2");
		expect(coerced.checks[0]).toMatchObject({ status: "UNCHECKED", basis: "reasoning" });
		expect(coerced.not_checked[0]).toMatchObject({ reason: "(not stated)" });
		const result = validateReport(coerced, ctx());
		expect(result.violations).toEqual([]);
		// 规范化的 check 进 classify 是 advisory,不产生 P0/P1
		const classified = classifyReport({ report: result.report });
		expect(classified.action).not.toBe("rework");
	});
});
