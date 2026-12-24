// 能力面回归(通用化 fixture,不引用真实仓库):
// 三类形态(公开 API 缺失 / 字面量命名背离 / 返回形状背离)的复核产出必须走通
// "quote→authority→P0/P1→修复清单" 全链;编译冒烟的失败数语义补位可解析。
import { describe, expect, it } from "vitest";
import { classifyReport } from "../extensions/lingcode/verification-v2/classify.ts";
import { AUDITOR_SYSTEM_PROMPT, buildReworkText } from "../extensions/lingcode/verification-v2/prompt.ts";
import type { AuditReport, Check } from "../extensions/lingcode/verification-v2/schema.ts";
import { compileFailureCount, witnessOutputMatches } from "../extensions/lingcode/verification-v2/submit-tool.ts";
import { type AuditContext, validateReport } from "../extensions/lingcode/verification-v2/validate.ts";

function contextFor(taskText: string): AuditContext {
	return {
		cwd: "/repo",
		baseRef: "b",
		headSha: "h",
		packDigest: "d",
		changedFiles: ["src/pipeline.rs"],
		taskText,
		readAtBase: () => undefined,
		readFromDisk: () => undefined,
	};
}

function reportOf(_taskText: string, checks: Check[]): AuditReport {
	return {
		schema: "lingcode.audit/2",
		run: { base_ref: "b", head_sha: "h", pack_digest: "d" },
		reading: { goal: "goal enough for the request reading", deliverables: [], constraints: [], process: [] },
		checks,
		not_checked: [],
		findings: [],
		notes: [],
		targeted_tests: [
			{ file: "tests/feature.test.ts", command: "vitest run tests/feature.test.ts", outcome: "pass", failed: 0 },
		],
	};
}

describe("task-literal coverage 指引钉进复核员提示词", () => {
	it("AUDITOR_SYSTEM_PROMPT 含字面 API 面/同仓锚点/整句引用三条硬指引", () => {
		expect(AUDITOR_SYSTEM_PROMPT).toContain("literal API surface");
		expect(AUDITOR_SYSTEM_PROMPT).toContain("existing sibling function or module");
		expect(AUDITOR_SYSTEM_PROMPT).toContain("cite the full request sentence that pins it down");
	});

	it("编译冒烟进 witness 指引(公开入口构建 + 覆盖仓库自有测试文件)", () => {
		expect(AUDITOR_SYSTEM_PROMPT).toContain("public-entry build or type check");
		expect(AUDITOR_SYSTEM_PROMPT).toContain("go test -run '^$' ./...");
		expect(AUDITOR_SYSTEM_PROMPT).toContain("base version");
	});

	it("弱证据只降级 advisory,不再整份拒收(投递链语义保留)", () => {
		expect(AUDITOR_SYSTEM_PROMPT).toContain("Weak or missing evidence no longer rejects");
		expect(AUDITOR_SYSTEM_PROMPT).toContain("A partial submitted report survives the clock");
	});
});

describe("三型 fixture:quote→authority→P0/P1→修复清单 全链", () => {
	it("公开入口缺失型(请求原文钉死入口,实现缺该符号)→ UNCOVERED/authority → P0 进修复清单", () => {
		const task =
			"Add batch processing support. Expose the public entry point `Pipeline::open_batch_handle` so callers can start a cancellable batch.";
		const report = reportOf(task, [
			{
				id: "c1",
				source: { kind: "quote", text: "Expose the public entry point `Pipeline::open_batch_handle`" },
				expectation: "head 提供 Pipeline::open_batch_handle 公开方法",
				where: "no change found",
				observed: "改动集里没有该符号(git grep 0 命中)",
				status: "UNCOVERED",
				basis: "authority",
				evidence: { quote: "Expose the public entry point `Pipeline::open_batch_handle`" },
			},
		]);
		const validated = validateReport(report, contextFor(task));
		expect(validated.violations).toEqual([]);
		expect(validated.downgrades).toEqual([]); // 引用是请求原文 → 不降级,authority 站得住
		const classified = classifyReport({ report: validated.report });
		expect(classified.findings[0]?.priority).toBe("P0");
		expect(classified.action).toBe("rework");
		expect(buildReworkText(classified.findings)).toContain("open_batch_handle");
	});

	it("常量命名背离型(请求原文写出常量全名,实现自造别名)→ UNCOVERED/quote → P0 进修复清单", () => {
		const task =
			"Report diagnostics under `Level.WARN` (severity WARN). The check output must use `Level.WARN`, matching the constant named in the request.";
		const report = reportOf(task, [
			{
				id: "c1",
				source: { kind: "quote", text: "must use `Level.WARN`, matching the constant" },
				expectation: "Level.WARN 常量名与请求原文逐字一致",
				where: "src/checks/severity.py:12",
				observed: "实现造了 Level.WARNING 别名,原常量缺失",
				status: "UNCOVERED",
				basis: "authority",
				evidence: { quote: "must use `Level.WARN`, matching the constant" },
			},
		]);
		const validated = validateReport(report, contextFor(task));
		expect(validated.violations).toEqual([]);
		const classified = classifyReport({ report: validated.report });
		expect(classified.findings[0]?.priority).toBe("P0");
		expect(classified.action).toBe("rework");
	});

	it("返回形状背离型(请求原文钉死返回类型,实现返回裸标量列表)→ DIVERGED/authority → P1 进修复清单", () => {
		const task =
			"build_row must return `RowRecord` objects (the request pins the return shape), named exactly as written: columns -> List[RowRecord].";
		const report = reportOf(task, [
			{
				id: "c1",
				source: { kind: "quote", text: "columns -> List[RowRecord]" },
				expectation: "columns 返回 List[RowRecord] 对象",
				where: "src/report/row.py:88",
				observed: "实现返回 List[str];消费端访问 .id 直接 AttributeError",
				status: "DIVERGED",
				basis: "authority",
				evidence: { quote: "columns -> List[RowRecord]" },
			},
		]);
		const validated = validateReport(report, contextFor(task));
		expect(validated.violations).toEqual([]);
		const classified = classifyReport({ report: validated.report });
		expect(classified.findings[0]?.priority).toBe("P1");
		expect(classified.action).toBe("rework");
		const rework = buildReworkText(classified.findings);
		expect(rework).toContain("RowRecord");
	});
});

describe("编译器失败数解析(插件内)", () => {
	it("rustc 终端行 / Found N errors / could not compile 兜底 三型都可解析", () => {
		expect(compileFailureCount("error[E0308]: mismatched types\nerror: aborting due to 2 previous errors")).toBe(2);
		expect(compileFailureCount("src/a.ts:1:1 - error TS2322 (2322)\nFound 3 errors")).toBe(3);
		expect(compileFailureCount("error: could not compile `demo` (lib) due to previous error")).toBe(1);
		expect(compileFailureCount("everything fine")).toBeUndefined();
	});

	it("witness 对账:非 test-runner 的 go build 命令按编译失败数放行(计数相等即通过)", () => {
		const run = {
			output:
				"src/pipeline.rs:518: no method named `open_batch_handle`\nerror: could not compile `demo` (lib test)\nerror: aborting due to 1 previous errors",
			exitCode: 101,
		};
		// observed 摘录与真实输出的文本完全不同,但解析出的失败数一致 → 档 3 通过
		expect(witnessOutputMatches(run, "build broken: Found 1 error", "cargo check")).toBe(true);
		expect(witnessOutputMatches(run, "build broken: Found 2 errors", "cargo check")).toBe(false);
	});
});
