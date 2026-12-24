// verification-v2 裁决与摘要单测:priority 只看 status/basis、action 三态、notes 不参与 action。
import { describe, expect, it } from "vitest";
import { classifyReport, computeRepairRadiusWarning } from "../extensions/lingcode/verification-v2/classify.ts";
import { CHECKS_MAX } from "../extensions/lingcode/verification-v2/constants.ts";
import {
	AUDITOR_SYSTEM_PROMPT,
	buildReworkBudgetExhaustedText,
	buildReworkText,
	buildSoftDeadlineSteer,
} from "../extensions/lingcode/verification-v2/prompt.ts";
import { renderDigest } from "../extensions/lingcode/verification-v2/render.ts";
import type { AuditReport, Check, SubmittedFinding } from "../extensions/lingcode/verification-v2/schema.ts";

function check(overrides: Partial<Check> = {}): Check {
	return {
		id: "c1",
		source: { kind: "quote", text: "Expose queue stats via `queue_info()`" },
		expectation: "queue_info() 返回四个数值字段",
		where: "src/x.ts:10",
		observed: "返回 queued/active",
		status: "ALIGNED",
		basis: "authority",
		evidence: { quote: "Expose queue stats via `queue_info()`" },
		...overrides,
	};
}

function defect(overrides: Partial<SubmittedFinding> = {}): SubmittedFinding {
	return {
		class: "DEFECT",
		basis: "witness",
		path: "src/x.ts",
		line: 3,
		title: "空输入返回 0",
		expected: "抛错",
		observed: "返回 0",
		evidence: { command: "node -e 'console.log(0)'", output: "0" },
		...overrides,
	};
}

function reportOf(overrides: Partial<AuditReport> = {}): AuditReport {
	return {
		schema: "lingcode.audit/2",
		run: { base_ref: "BASE", head_sha: "HEAD", pack_digest: "DIGEST" },
		reading: { goal: "暴露队列统计", deliverables: [], constraints: [], process: [] },
		checks: [],
		not_checked: [],
		findings: [],
		notes: [],
		...overrides,
	};
}

describe("classifyReport targetedLinked 豁免", () => {
	it("targeted 失败绑定的 finding 不占 P0P1_MAX,继续在修复清单里", () => {
		const failCmd = "vitest run a.test.ts";
		const normal = (i: number): SubmittedFinding =>
			defect({
				path: `src/f${i}.ts`,
				line: i,
				evidence: { command: `node -e 'console.log(${i})'`, output: `${i}` },
			});
		const report = reportOf({
			targeted_tests: [{ file: "a.test.ts", command: failCmd, outcome: "fail", failed: 3 }],
			findings: [
				normal(1),
				normal(2),
				normal(3),
				defect({ path: "a.test.ts", evidence: { command: failCmd, output: "3 failed" } }),
			],
		});
		const result = classifyReport({ report });
		// P0P1_MAX=3: 三个普通 witness P0 占满;第 4 个(targeted 绑定)仍要 P0
		const linked = result.findings.find((f) => f.targetedLinked);
		expect(linked?.priority).toBe("P0");
		expect(result.demoted).toBe(0);
		expect(result.action).toBe("rework");
	});

	it("targeted witness 与派生 DIVERGED 同落点被去重时,豁免传递给存活衍生项", () => {
		// 病灶: 提交的 targeted witness finding 在 dedup 里被 continue 丢弃前没拿到 targetedLinked,
		// 存活的 DIVERGED 无豁免 → 会被 P0P1_MAX 降 P2 挤出修复清单, 第 4 个失败测试被吞。
		const failCmd = "vitest run a.test.ts";
		const normal = (i: number): SubmittedFinding =>
			defect({
				path: `src/f${i}.ts`,
				line: i,
				evidence: { command: `node -e 'console.log(${i})'`, output: `${i}` },
			});
		const report = reportOf({
			targeted_tests: [{ file: "a.test.ts", command: failCmd, outcome: "fail", failed: 3 }],
			checks: [
				{
					id: "c1",
					source: { kind: "quote", text: "Expose queue stats via `queue_info()`" },
					expectation: "应通过",
					where: "a.test.ts:1",
					observed: "3 failed",
					status: "DIVERGED",
					basis: "witness",
					evidence: { command: failCmd, output: "3 failed" },
				},
			],
			findings: [
				normal(1),
				normal(2),
				normal(3),
				// 与派生 DIVERGED 同落点 a.test.ts:1 → 会被去重丢弃
				defect({ path: "a.test.ts", line: 1, evidence: { command: failCmd, output: "3 failed" } }),
			],
		});
		const result = classifyReport({ report });
		expect(result.counters.dedupedFindings).toBe(1);
		// 存活的派生 DIVERGED 应带上豁免, 不被降级
		const survivor = result.findings.find((f) => f.path === "a.test.ts" && f.line === 1);
		expect(survivor?.targetedLinked).toBe(true);
		expect(survivor?.priority).toBe("P0");
		expect(result.demoted).toBe(0);
		expect(result.action).toBe("rework");
	});
});

describe("classifyReport", () => {
	it("UNCOVERED → P0 并触发一轮修复", () => {
		const result = classifyReport({
			report: reportOf({
				checks: [
					check({
						status: "UNCOVERED",
						where: "no change found",
						expectation: "queue_keys() 暴露排序后的 key",
						evidence: { quote: "Expose queue keys via `queue_keys()`" },
					}),
				],
			}),
		});
		expect(result.findings).toHaveLength(1);
		expect(result.findings[0]!.class).toBe("UNCOVERED");
		expect(result.findings[0]!.priority).toBe("P0");
		expect(result.action).toBe("rework");
		expect(result.counters.uncovered).toBe(1);
	});

	it("DIVERGED:witness → P0 触发;authority → P1 触发;reasoning → P2 不触发", () => {
		const witness = classifyReport({
			report: reportOf({
				checks: [check({ status: "DIVERGED", basis: "witness", evidence: { command: "x", output: "y" } })],
			}),
		});
		expect(witness.findings[0]!.priority).toBe("P0");
		expect(witness.action).toBe("rework");

		const authority = classifyReport({ report: reportOf({ checks: [check({ status: "DIVERGED" })] }) });
		expect(authority.findings[0]!.priority).toBe("P1");
		expect(authority.action).toBe("rework");

		const reasoning = classifyReport({
			report: reportOf({ checks: [check({ status: "DIVERGED", basis: "reasoning", evidence: {} })] }),
		});
		expect(reasoning.findings[0]!.priority).toBe("P2");
		expect(reasoning.action).toBe("clear");
	});

	it("提交的 DEFECT:witness → P0 触发;reasoning → P2 不触发", () => {
		const witness = classifyReport({ report: reportOf({ findings: [defect()] }) });
		expect(witness.findings[0]!.class).toBe("DEFECT");
		expect(witness.findings[0]!.priority).toBe("P0");
		expect(witness.action).toBe("rework");
		expect(witness.counters.witnesses).toBe(1);

		const reasoning = classifyReport({
			report: reportOf({
				findings: [
					defect({
						basis: "reasoning",
						evidence: {},
						non_defect_checks: ["checked upstream", "not documented", "no external contract"],
					}),
				],
			}),
		});
		expect(reasoning.findings[0]!.priority).toBe("P2");
		expect(reasoning.action).toBe("clear");
	});

	it("UNCOVERED:basis=reasoning 是 advisory(P2),不占名额也不进修复清单", () => {
		const alone = classifyReport({
			report: reportOf({
				checks: [check({ status: "UNCOVERED", basis: "reasoning", where: "no change found", evidence: {} })],
			}),
		});
		expect(alone.findings[0]!.priority).toBe("P2");
		expect(alone.action).toBe("clear");

		const mixed = classifyReport({
			report: reportOf({
				checks: [
					check({ id: "c1", status: "DIVERGED", where: "a.ts:1" }),
					check({ id: "c2", status: "UNCOVERED", basis: "reasoning", where: "no change found", evidence: {} }),
				],
			}),
		});
		expect(mixed.action).toBe("rework");
		expect(mixed.findings.filter((finding) => finding.priority !== "P2")).toHaveLength(1);
		expect(buildReworkText(mixed.findings)).not.toContain("UNCOVERED");
	});

	it("UNCHECKED / NOT_APPLICABLE 不产生 finding;notes 不参与 action", () => {
		const result = classifyReport({
			report: reportOf({
				checks: [check({ id: "c1", status: "UNCHECKED" }), check({ id: "c2", status: "NOT_APPLICABLE" })],
				not_checked: [{ item: "并发行为", reason: "环境无并发测试工具" }],
				notes: [{ category: "QUALITY", path: "src/x.ts", line: 9, title: "格式不一致", rationale: "两套写法" }],
			}),
		});
		expect(result.findings).toHaveLength(0);
		expect(result.notes).toHaveLength(1);
		expect(result.counters.unchecked).toBe(1);
		expect(result.counters.notApplicable).toBe(1);
		expect(result.counters.notChecked).toBe(1);
		expect(result.action).toBe("clear");
	});

	it("同一落点的 DEFECT 与派生 DIVERGED 去重(一个缺陷可能被报两次)", () => {
		const result = classifyReport({
			report: reportOf({
				checks: [check({ status: "DIVERGED", where: "src/x.ts:3(对照 util.ts:2)" })],
				findings: [defect({ path: "src/x.ts", line: 3 })],
			}),
		});
		expect(result.findings).toHaveLength(1);
		expect(result.counters.dedupedFindings).toBe(1);
	});

	it("落点串带说明时仍能解析出 path:line", () => {
		const result = classifyReport({
			report: reportOf({ checks: [check({ status: "DIVERGED", where: "calc.ts:5-14(对照 util.ts:2-10)" })] }),
		});
		expect(result.findings[0]!.path).toBe("calc.ts");
		expect(result.findings[0]!.line).toBe(5);
	});

	it("P0/P1 名额上限:溢出降 P2 并记录 demoted", () => {
		const checks = Array.from({ length: 5 }, (_unused, index) =>
			check({
				id: `c${index + 1}`,
				status: "DIVERGED",
				basis: "witness",
				where: `src/x.ts:${index * 10 + 1}`,
				evidence: { command: "x", output: "y" },
			}),
		);
		const result = classifyReport({ report: reportOf({ checks }) });
		expect(result.findings.filter((finding) => finding.priority !== "P2")).toHaveLength(3);
		expect(result.demoted).toBe(2);
	});

	it("邻域合并:同文件 ±5 行内同类派生项只占一个名额,先入者(带引用)存活", () => {
		const result = classifyReport({
			report: reportOf({
				checks: [
					check({ id: "c1", status: "DIVERGED", where: "src/x.ts:10" }),
					check({ id: "c2", status: "DIVERGED", where: "src/x.ts:14" }),
					check({ id: "c3", status: "DIVERGED", where: "src/x.ts:40" }),
				],
			}),
		});
		expect(result.findings).toHaveLength(2);
		expect(result.findings.map((f) => f.line).sort((a, b) => a - b)).toEqual([10, 40]);
		expect(result.demoted).toBe(0);
	});

	it("邻域合并:UNCOVERED 与 DIVERGED 同区域不互并(缺口与走偏是两个语义)", () => {
		const result = classifyReport({
			report: reportOf({
				checks: [
					check({ id: "c1", status: "DIVERGED", where: "src/x.ts:10" }),
					check({ id: "c2", status: "UNCOVERED", where: "src/x.ts:12" }),
				],
			}),
		});
		expect(result.findings).toHaveLength(2);
		expect(result.findings.map((f) => f.class).sort()).toEqual(["DIVERGED", "UNCOVERED"]);
	});

	it("邻域合并:提交 DEFECT 落入派生项邻域(差 3 行)→ 合并省名额;差 6 行 → 各占其位", () => {
		const near = classifyReport({
			report: reportOf({
				checks: [check({ id: "c1", status: "DIVERGED", where: "src/x.ts:10" })],
				findings: [defect({ path: "src/x.ts", line: 13 })],
			}),
		});
		expect(near.findings).toHaveLength(1);
		expect(near.counters.dedupedFindings).toBe(1);

		const far = classifyReport({
			report: reportOf({
				checks: [check({ id: "c1", status: "DIVERGED", where: "src/x.ts:10" })],
				findings: [defect({ path: "src/x.ts", line: 16 })],
			}),
		});
		expect(far.findings).toHaveLength(2);
		expect(far.counters.dedupedFindings).toBe(0);

		// 另一文件同偏移不并
		const otherFile = classifyReport({
			report: reportOf({
				checks: [check({ id: "c1", status: "DIVERGED", where: "src/x.ts:10" })],
				findings: [defect({ path: "other/y.ts", line: 10 })],
			}),
		});
		expect(otherFile.findings).toHaveLength(2);
	});

	it("邻域合并:空落点(no change found)之间永不合并", () => {
		const result = classifyReport({
			report: reportOf({
				checks: [
					check({ id: "c1", status: "UNCOVERED", where: "no change found", basis: "reasoning", evidence: {} }),
					check({ id: "c2", status: "UNCOVERED", where: "no change found", basis: "reasoning", evidence: {} }),
				],
			}),
		});
		expect(result.findings).toHaveLength(2);
	});

	it("没有报告 → blocked(不猜)", () => {
		const result = classifyReport({ blockedReason: "timed out before a report was submitted" });
		expect(result.action).toBe("blocked");
		expect(result.findings).toHaveLength(0);
	});
});

describe("computeRepairRadiusWarning(只告警)", () => {
	it("rework 后新增且不在 fix 清单内的文件 → 告警;半径内/旧改动集内的文件不报", () => {
		const warning = computeRepairRadiusWarning({
			fixPaths: ["src/parser.ts"],
			prevFiles: ["src/parser.ts", "src/old.ts"],
			currentFiles: ["src/parser.ts", "src/old.ts", "src/new-outside.ts", "./tests/followup.ts"],
		});
		expect(warning).toEqual(["src/new-outside.ts", "tests/followup.ts"]);
	});

	it("修复只动了 fix 清单内文件(或已有文件) → 空告警", () => {
		const warning = computeRepairRadiusWarning({
			fixPaths: ["src/parser.ts"],
			prevFiles: ["src/parser.ts", "src/old.ts"],
			currentFiles: ["src/parser.ts", "src/old.ts"],
		});
		expect(warning).toEqual([]);
	});

	it("渲染:repair radius 告警进 digest,advisory 措辞", () => {
		const digest = renderDigest({
			baseRef: "abc1234",
			headSha: "def5678",
			result: classifyReport({ report: reportOf({}) }),
			taskId: "audit-7",
			turns: 1,
			tokens: 1,
			durationMs: 1,
			repairRadius: ["src/outside.ts"],
		});
		expect(digest).toContain("repair radius (advisory)");
		expect(digest).toContain("src/outside.ts");
	});
});

describe("renderDigest", () => {
	it("摘要含 not a verification、not_checked 段与 findings/notes 分块", () => {
		const report = reportOf({
			checks: [check({ status: "DIVERGED" })],
			not_checked: [{ item: "并发写入", reason: "没有可用的并发测试工具" }],
			notes: [
				{ category: "OBSERVATION", path: "src/x.ts", line: 4, title: "边界行为变化", rationale: "下游依赖旧文本" },
			],
		});
		const result = classifyReport({ report });
		const digest = renderDigest({
			baseRef: "abc1234deadbeef",
			headSha: "def5678deadbeef",
			report,
			result,
			taskId: "audit-1",
			turns: 9,
			tokens: 1234,
			durationMs: 12_300,
		});
		expect(digest).toContain("not a verification");
		expect(digest).toContain("not checked (1)");
		expect(digest).toContain("findings (1)");
		expect(digest).toContain("notes (1) - advisory only");
		expect(digest).toContain("P1");
		expect(digest.split("\n").length).toBeLessThanOrEqual(20);
		expect(digest).toContain("agentId: audit-1");
	});

	it("blocked 且有半成品时,摘要带 partial 段(标注无引用支撑)", () => {
		const result = classifyReport({ blockedReason: "no report submitted (the reviewer never called SubmitReport)" });
		const digest = renderDigest({
			baseRef: "abc1234",
			headSha: "def5678",
			result,
			taskId: "audit-4",
			turns: 30,
			tokens: 1,
			durationMs: 10,
			partialExcerpt: "示例发现:截断后的 id 可能撞名……",
		});
		expect(digest).toContain("partial (unsubmitted, unsupported");
		expect(digest).toContain("示例发现:截断后的 id 可能撞名");
	});

	it("blocked 时摘要写明原因", () => {
		const result = classifyReport({ blockedReason: "VERIFIER_MUTATION: the reviewer created a commit (HEAD moved)" });
		const digest = renderDigest({
			baseRef: "abc1234",
			headSha: "def5678",
			result,
			taskId: "audit-3",
			turns: 1,
			tokens: 1,
			durationMs: 10,
		});
		expect(digest).toContain("blocked");
		expect(digest).toContain("VERIFIER_MUTATION");
	});
});

describe("classifyReport salvage(保底投递全 advisory)", () => {
	it("salvaged 报告的 findings 一律降 P2、不触发修复轮,无论其 basis 是 witness 还是 targetedLinked", () => {
		const failCmd = "vitest run a.test.ts";
		const report = reportOf({
			targeted_tests: [{ file: "a.test.ts", command: failCmd, outcome: "fail", failed: 1 }],
			findings: [defect({ evidence: { command: failCmd, output: "1 failed" } })],
			checks: [check({ status: "DIVERGED", basis: "witness", evidence: { command: "node -e 1", output: "1" } })],
		});
		const result = classifyReport({ report, salvaged: true });
		expect(result.salvaged).toBe(true);
		// REQUIRED blocker 也不豁免:salvaged 是"报告可信度打折"的全局事实
		expect(result.findings.every((finding) => finding.priority === "P2")).toBe(true);
		expect(result.action).toBe("clear");
		// 修复清单为空 → 修复文案不再催促
		expect(buildReworkText(result.findings)).toContain("Fix only these:\n\n");
	});

	it("salvaged + blockedReason → action=blocked 且 digest 用 advisory 措辞(不带 act on)", () => {
		const report = reportOf({
			checks: [check({ status: "DIVERGED", basis: "witness", evidence: { command: "x", output: "y" } })],
		});
		const blocked = classifyReport({
			report,
			blockedReason: "timed out before a report was submitted",
			salvaged: true,
		});
		expect(blocked.action).toBe("blocked");
		expect(blocked.salvaged).toBe(true);
		const digest = renderDigest({
			baseRef: "abc1234",
			headSha: "def5678",
			report,
			result: blocked,
			taskId: "audit-5",
			turns: 40,
			tokens: 1,
			durationMs: 10,
			downgraded: 2,
		});
		expect(digest).toContain("salvaged:");
		expect(digest).toContain("advisory leads only, no fix round");
		expect(digest).not.toContain("act on the P0/P1 lines");
		expect(digest).toContain("downgraded (2)");
	});

	it("非 salvaged 的正常报告仍是 act on 措辞,downgraded 行只在有计数时出现", () => {
		const report = reportOf({
			checks: [check({ status: "DIVERGED" })],
		});
		const normal = classifyReport({ report });
		const digest = renderDigest({
			baseRef: "abc1234",
			headSha: "def5678",
			report,
			result: normal,
			taskId: "audit-6",
			turns: 5,
			tokens: 1,
			durationMs: 10,
		});
		expect(digest).toContain("act on the P0/P1 lines");
		expect(digest).not.toContain("downgraded (");
		expect(digest).not.toContain("salvaged:");
	});
});

describe("文案层:预算重标与配额合并(回滚后)", () => {
	it("AUDITOR_SYSTEM_PROMPT:checks 独立上限 + REFUTED 自驳 + 两段式时间纪律 + witness 全复跑", () => {
		expect(AUDITOR_SYSTEM_PROMPT).toContain(`up to ${CHECKS_MAX}`);
		expect(AUDITOR_SYSTEM_PROMPT).toContain("refute it yourself");
		expect(AUDITOR_SYSTEM_PROMPT).toContain("two stages");
		// 复跑面与严格引用不再收窄(ALIGNED 的"可读即可/不复跑"措辞已删)
		expect(AUDITOR_SYSTEM_PROMPT).toContain("The harness re-runs it");
		expect(AUDITOR_SYSTEM_PROMPT).not.toContain("ALIGNED observations a readable reference");
		expect(AUDITOR_SYSTEM_PROMPT).not.toContain("NOT re-run");
	});

	it("buildReworkBudgetExhaustedText:列剩余 P0/P1(修复面边界同 buildReworkText)+ 明确不再自动派发", () => {
		const result = classifyReport({
			report: reportOf({
				checks: [
					check({
						id: "c1",
						status: "DIVERGED",
						basis: "witness",
						where: "a.ts:1",
						evidence: { command: "x", output: "y" },
					}),
					check({ id: "c2", status: "DIVERGED", basis: "reasoning", where: "a.ts:99", evidence: {} }),
				],
			}),
		});
		const text = buildReworkBudgetExhaustedText(result.findings);
		expect(text).toContain("will not run automatically again");
		expect(text).toContain("a.ts:1");
		expect(text).not.toContain("a.ts:99"); // reasoning 永不进清单(与 buildReworkText 同边界)
		expect(text).toContain("Do not run AuditSpec again");
		// 无剩余 P0/P1 时不空喊清单
		expect(buildReworkBudgetExhaustedText([])).not.toContain("Remaining P0/P1");
	});

	it("收口档不逼立即提交(不再承诺稍后单独提交令)", () => {
		expect(buildSoftDeadlineSteer(900)).toContain("Wrap-up phase");
		expect(buildSoftDeadlineSteer(900)).toContain("open no new probes");
		expect(buildSoftDeadlineSteer(900)).not.toContain("submit order");
	});
});

// ---------- 回归:合并的强度语义与占位公平(交互面回归,非独立机制测试) ----------
describe("邻域合并的强度语义(弱项不得吞强项)", () => {
	it("先入 reasoning 派生项被后入 witness 替换(真复现优先),不因 first-in-wins 永久不可见", () => {
		const result = classifyReport({
			report: reportOf({
				checks: [
					check({ id: "c1", status: "DIVERGED", basis: "reasoning", where: "foo.ts:40", evidence: {} }),
					check({
						id: "c2",
						status: "DIVERGED",
						basis: "witness",
						where: "foo.ts:43",
						evidence: { command: "node -e 1", output: "1" },
					}),
				],
			}),
		});
		expect(result.findings).toHaveLength(1);
		expect(result.findings[0]!.basis).toBe("witness");
		expect(result.findings[0]!.priority).toBe("P0");
		expect(result.findings[0]!.derivedFrom).toBe("c2");
		expect(result.action).toBe("rework");
	});

	it("完整场景:targeted 失败绑定的 REQUIRED blocker 不被弱邻域吞掉", () => {
		const failCmd = "vitest run a.test.ts";
		const result = classifyReport({
			report: reportOf({
				targeted_tests: [{ file: "a.test.ts", command: failCmd, outcome: "fail", failed: 2 }],
				checks: [
					check({ id: "c1", status: "DIVERGED", basis: "reasoning", where: "foo.ts:40", evidence: {} }),
					check({
						id: "c2",
						status: "DIVERGED",
						basis: "witness",
						where: "foo.ts:43",
						evidence: { command: failCmd, output: "2 failed" },
					}),
				],
				findings: [
					// 同命令的 REQUIRED blocker:弱 reasoning survivor 旧逻辑会吞掉它且 targetedLinked 转移为空操作
					defect({ path: "foo.ts", line: 43, evidence: { command: failCmd, output: "2 failed" } }),
				],
			}),
		});
		expect(result.action).toBe("rework");
		// 修复面里必须有一条 witness P0(来自派生 c2 或被替换后的 blocker),且豁免仍在
		const hotWitness = result.findings.find((f) => f.priority === "P0" && f.basis === "witness");
		expect(hotWitness).toBeDefined();
		expect(result.demoted).toBe(0);
	});

	it("弱 survivor 让位强提交项:witness DEFECT(P0)替换邻域内 reasoning 派生 P2", () => {
		const result = classifyReport({
			report: reportOf({
				checks: [check({ id: "c1", status: "DIVERGED", basis: "reasoning", where: "foo.ts:40", evidence: {} })],
				findings: [defect({ path: "foo.ts", line: 43 })],
			}),
		});
		expect(result.findings).toHaveLength(1);
		expect(result.findings[0]!.class).toBe("DEFECT");
		expect(result.findings[0]!.priority).toBe("P0");
		expect(result.findings[0]!.basis).toBe("witness");
		expect(result.action).toBe("rework");
	});

	it("同强保先入(witness P0 已在 → 相邻 witness DEFECT P0 并入其位,豁免可转移)", () => {
		const failCmd = "vitest run a.test.ts";
		const result = classifyReport({
			report: reportOf({
				targeted_tests: [{ file: "a.test.ts", command: failCmd, outcome: "fail", failed: 1 }],
				checks: [
					check({
						id: "c1",
						status: "DIVERGED",
						basis: "witness",
						where: "foo.ts:40",
						evidence: { command: failCmd, output: "1 failed" },
					}),
				],
				findings: [defect({ path: "foo.ts", line: 43, evidence: { command: failCmd, output: "1 failed" } })],
			}),
		});
		expect(result.findings).toHaveLength(1);
		expect(result.counters.dedupedFindings).toBe(1);
		const survivor = result.findings[0]!;
		expect(survivor.basis).toBe("witness");
		expect(survivor.priority).toBe("P0");
		expect(survivor.targetedLinked).toBe(true);
		expect(result.demoted).toBe(0);
	});
});

describe("空 path 占位公平", () => {
	it("空 path 同 class+同 title 的重复说明条目归并为一行", () => {
		const result = classifyReport({
			report: reportOf({
				findings: [
					defect({
						path: "",
						line: 0,
						title: "空输入返回 0",
						basis: "authority" as const,
						evidence: { quote: "请求原文" },
					}),
					defect({
						path: "",
						line: 0,
						title: "空输入返回 0",
						basis: "authority" as const,
						evidence: { quote: "请求原文" },
					}),
					defect({
						path: "",
						line: 0,
						title: "另一个不同的缺陷",
						basis: "authority" as const,
						evidence: { quote: "请求原文别的句子" },
					}),
				],
			}),
		});
		expect(result.findings).toHaveLength(2);
		expect(result.counters.dedupedFindings).toBe(1);
	});

	it("同 P1 名额竞争时空 path 条目排在可定位项之后(定位项不被挤出修复清单)", () => {
		const empty = (i: number) =>
			defect({
				path: "",
				line: 0,
				title: `未定位说明 ${i}`,
				basis: "authority" as const,
				evidence: { quote: "请求原文" },
			});
		const result = classifyReport({
			report: reportOf({
				findings: [
					empty(1),
					empty(2),
					empty(3),
					defect({
						path: "src/located.ts",
						line: 8,
						title: "真实定位缺陷",
						basis: "authority" as const,
						evidence: { quote: "请求原文" },
					}),
				],
			}),
		});
		const located = result.findings.find((f) => f.path === "src/located.ts");
		expect(located?.priority).toBe("P1");
		expect(result.demoted).toBe(1); // 被挤出去的是空 path 条目
		const demotedIsUnlocated = result.findings.some((f) => !f.path && f.priority === "P2");
		expect(demotedIsUnlocated).toBe(true);
		expect(buildReworkText(result.findings)).toContain("src/located.ts");
	});
});

// ---------- 回归:让位比较的 priority 轴与空 path 归并的强度保护 ----------
describe("让位比较改 priority 轴", () => {
	it("UNCOVERED 臂不反转:先入 authority P0 不被后到 witness 替换(witness 派生 P2)", () => {
		const result = classifyReport({
			report: reportOf({
				checks: [
					check({
						id: "c1",
						status: "UNCOVERED",
						basis: "authority" as const,
						where: "foo.ts:40",
						evidence: { quote: "请求原文" },
					}),
					check({
						id: "c2",
						status: "UNCOVERED",
						basis: "witness" as const,
						where: "foo.ts:43",
						evidence: { command: "node -e 1", output: "1" },
					}),
				],
			}),
		});
		expect(result.findings).toHaveLength(1);
		expect(result.findings[0]!.basis).toBe("authority");
		expect(result.findings[0]!.priority).toBe("P0");
		expect(result.action).toBe("rework");
	});

	it("UNCOVERED 反方向仍让位:先入 witness P2 被后到 authority P0 替换(salvage/raw 通道可达的场景)", () => {
		const result = classifyReport({
			report: reportOf({
				checks: [
					check({
						id: "c1",
						status: "UNCOVERED",
						basis: "witness" as const,
						where: "foo.ts:43",
						evidence: { command: "node -e 1", output: "1" },
					}),
					check({
						id: "c2",
						status: "UNCOVERED",
						basis: "authority" as const,
						where: "foo.ts:40",
						evidence: { quote: "请求原文" },
					}),
				],
			}),
		});
		expect(result.findings).toHaveLength(1);
		expect(result.findings[0]!.basis).toBe("authority");
		expect(result.findings[0]!.priority).toBe("P0");
	});
});

describe("空 path 归并的强度保护", () => {
	it("REQUIRED blocker 同 title 空 path:后到 witness P0 替换先入 reasoning,豁免随行", () => {
		const failCmd = "vitest run a.test.ts";
		const result = classifyReport({
			report: reportOf({
				targeted_tests: [{ file: "a.test.ts", command: failCmd, outcome: "fail", failed: 1 }],
				findings: [
					defect({ path: "", line: 0, title: "空输入返回 0", basis: "reasoning" as const, evidence: {} }),
					defect({
						path: "",
						line: 0,
						title: "空输入返回 0",
						basis: "witness" as const,
						evidence: { command: failCmd, output: "1 failed" },
					}),
				],
			}),
		});
		expect(result.findings).toHaveLength(1);
		expect(result.findings[0]!.basis).toBe("witness");
		expect(result.findings[0]!.priority).toBe("P0");
		expect(result.findings[0]!.targetedLinked).toBe(true);
		expect(result.action).toBe("rework");
	});

	it("同 title 空 path 弱后到不强:witness 先入保留,reasoning 归并掉(豁免不丢)", () => {
		const failCmd = "vitest run a.test.ts";
		const result = classifyReport({
			report: reportOf({
				targeted_tests: [{ file: "a.test.ts", command: failCmd, outcome: "fail", failed: 1 }],
				findings: [
					defect({
						path: "",
						line: 0,
						title: "空输入返回 0",
						basis: "witness" as const,
						evidence: { command: failCmd, output: "1 failed" },
					}),
					defect({ path: "", line: 0, title: "空输入返回 0", basis: "reasoning" as const, evidence: {} }),
				],
			}),
		});
		expect(result.findings).toHaveLength(1);
		expect(result.findings[0]!.basis).toBe("witness");
		expect(result.findings[0]!.targetedLinked).toBe(true);
	});

	it("title 超过 160 字符仍归并(P2 键对称:两侧都过 slice(0,160))", () => {
		const longTitle = "同一个很长的未定位缺陷说明。".repeat(20); // >160 chars
		const result = classifyReport({
			report: reportOf({
				findings: [
					defect({ path: "", line: 0, title: longTitle, basis: "reasoning" as const, evidence: {} }),
					defect({ path: "", line: 0, title: `${longTitle}(注:重复)`, basis: "reasoning" as const, evidence: {} }),
				],
			}),
		});
		// 前缀相同但整个 title >160 → 两侧 slice 后仍 ≡ 同一键?切片后两串只在 >160 段不同 → slice 相同 → 归并
		expect(result.findings).toHaveLength(1);
	});
});

// ---------- digest 双口径措辞与 REQUIRED carve-out ----------
describe("双口径与 carve-out 文案", () => {
	it("AUDITOR_SYSTEM_PROMPT:targeted 绑定的 witness 不匹配仍拒收(不承诺全降级)", () => {
		expect(AUDITOR_SYSTEM_PROMPT).toContain("still rejects the report");
	});

	it("renderDigest:witnesses 双口径显示 harness re-ran N(只计跑了,不称 verified)", () => {
		const report = reportOf({
			checks: [check({ status: "DIVERGED", basis: "witness", evidence: { command: "x", output: "y" } })],
		});
		const result = classifyReport({ report });
		const digest = renderDigest({
			baseRef: "abc1234",
			headSha: "def5678",
			report,
			result,
			taskId: "audit-8",
			turns: 3,
			tokens: 1,
			durationMs: 10,
			witnessVerified: 1,
		});
		expect(digest).toContain("witnesses 1 (harness re-ran 1)");
		expect(digest).not.toContain("harness verified");
	});
});

// ---------- trigger 透传与展示 ----------
describe("DEEP_REVIEW trigger 透传与展示", () => {
	function digestOf(result: ReturnType<typeof classifyReport>) {
		return renderDigest({
			baseRef: "BASE",
			headSha: "HEAD",
			result,
			taskId: "audit-1",
			turns: 1,
			tokens: 1,
			durationMs: 1,
		});
	}

	it("on:提交 finding 的 trigger 进入 AuditFinding;digest 打 when 行;rework 清单带 when", () => {
		const report = reportOf({
			findings: [defect({ trigger: "empty input -> returns 0 instead of throwing" })],
		});
		const result = classifyReport({ report, deepReview: true });
		expect(result.findings[0]?.trigger).toBe("empty input -> returns 0 instead of throwing");
		expect(digestOf(result)).toContain("when: empty input -> returns 0");
		expect(buildReworkText(result.findings)).toContain("(when: empty input -> returns 0");
	});

	it("关闭时:trigger 零透传", () => {
		const report = reportOf({ findings: [defect({ trigger: "anything" })] });
		const result = classifyReport({ report, deepReview: false });
		expect(result.findings[0]?.trigger).toBeUndefined();
		expect(digestOf(result)).not.toContain("when:");
		expect(buildReworkText(result.findings)).not.toContain("(when:");
	});

	it("强项替换 survivor 时:强项无 trigger 则继承 survivor 的", () => {
		// 先入 authority P1 带 trigger,后入 witness P0 同落点无 trigger → witness 替换并继承 trigger
		const report = reportOf({
			findings: [
				defect({
					basis: "authority",
					trigger: "cold cache -> stale value",
					evidence: { ref: "src/other.ts", quote: "queueInfo" },
				}),
				defect({ basis: "witness", evidence: { command: "node -e 'print(1)'", output: "1" } }),
			],
		});
		const result = classifyReport({ report, deepReview: true });
		const survivor = result.findings.find((f) => f.path === "src/x.ts");
		expect(survivor?.basis).toBe("witness");
		expect(survivor?.trigger).toBe("cold cache -> stale value");
	});

	it("平局合并:派生 survivor 胜出时,提交方的 trigger 不得静默丢弃", () => {
		// 派生 DIVERGED witness(P0,恒无 trigger,src/x.ts:12)先入;提交 witness DEFECT
		// (P0,同文件 ±5 行,带 trigger)后入 → 平局保派生 survivor,trigger 必须转移。
		const report = reportOf({
			checks: [
				check({
					status: "DIVERGED",
					where: "src/x.ts:12",
					basis: "witness",
					evidence: { command: "true", output: "never printed" },
				}),
			],
			findings: [defect({ line: 10, trigger: "empty input -> TypeError in reduce" })],
		});
		const result = classifyReport({ report, deepReview: true });
		const survivor = result.findings.find((f) => f.class === "DIVERGED");
		expect(survivor?.trigger).toBe("empty input -> TypeError in reduce");
		expect(buildReworkText(result.findings)).toContain("(when: empty input -> TypeError in reduce)");
		expect(result.counters.dedupedFindings).toBe(1);
	});

	it("P2/advisory finding 的 trigger 不进 digest when 行(修复面谓词)", () => {
		const report = reportOf({ findings: [defect({ basis: "reasoning", trigger: "anything" })] });
		const result = classifyReport({ report, deepReview: true });
		expect(digestOf(result)).not.toContain("when:");
	});
});
