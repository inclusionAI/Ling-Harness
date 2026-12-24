/** verification-v2 报告 schema(TypeBox 单一事实源)。
 *
 * 设计原则(定版):**检查项由模型自己列**,harness 不替它枚举。
 * 结构上只保留三样东西:
 * - `reading`:模型对请求原文的结构化理解(目标/交付物/约束/流程指令);
 * - `checks[]`:模型自造的检查清单(每条要么逐字引用请求原文,要么说明依据);
 * - `not_checked[]`:模型自陈"我没查什么、为什么"——这一项是本机制的价值所在。
 * - `targeted_tests[]`:定位并显式跑过的 feature 测试(增补项:task→test 覆盖缺口)。
 *
 * harness 只有两条机械校验,且都作用在**模型产出**上,不生成内容:
 * 1. `source.kind === "quote"` 的 text 必须逐字出现在请求原文里;
 * 2. `basis === "authority"` 的引用必须落在改动集之外(或 `git show <base>:path`)。
 */

import { type Static, Type } from "typebox";
import {
	CHECKS_MAX,
	DEEP_REVIEW,
	FINDINGS_MAX,
	NOT_CHECKED_MAX,
	NOTES_MAX,
	RERUN_ALIGNED_WITNESS,
	TARGETED_TESTS_MAX,
	WAIVER_PIN_MAX,
} from "./constants.ts";
// CHECKS_MAX/NOT_CHECKED_MAX/NOTES_MAX 等上限仅在 validate 层截断,schema 层不再 maxItems 拒收;
// import 仅供 loose 侧描述文案。

export const SCHEMA_ID = "lingcode.audit/2";

export const CHECK_STATUS = ["ALIGNED", "DIVERGED", "UNCOVERED", "UNCHECKED", "NOT_APPLICABLE"] as const;
export const CHECK_BASES = ["authority", "witness", "reasoning"] as const;
export const NOTE_CATEGORIES = ["QUALITY", "OBSERVATION"] as const;
export const FINDING_CLASSES = ["UNCOVERED", "DIVERGED", "DEFECT"] as const;
export const PRIORITIES = ["P0", "P1", "P2"] as const;

export type CheckStatus = (typeof CHECK_STATUS)[number];
export type CheckBasis = (typeof CHECK_BASES)[number];
export type NoteCategory = (typeof NOTE_CATEGORIES)[number];
export type FindingClass = (typeof FINDING_CLASSES)[number];
export type Priority = (typeof PRIORITIES)[number];

/** 修复面单一谓词:checks 的 DIVERGED/UNCOVERED(可能进修复轮的 check)。
 *  严格证据校验与提示词不再按修复面分层(ALIGNED 同样走完整校验/复跑);
 *  它作为"修复面"的定义被 isRerunWitnessCheck 复用。 */
export function isFixFaceCheck(status: CheckStatus): boolean {
	return status === "DIVERGED" || status === "UNCOVERED";
}

/** 复跑面单一谓词:
 *  findings 之外,checks 里哪些 status 的 witness 要真跑 = 修复面 + ALIGNED(观察面)。
 *  LINGCODE_VERIFY2_RERUN_ALIGNED=0 时收窄回修复面(参数只为单测锚住两条分支,默认读 env)。
 *  注:UNCOVERED 属修复面,但 UNCOVERED+basis=witness 在 validate.checkCheck 已降级为 reasoning,
 *  实际到不了复跑 —— 保留在谓词里是为"修复面"只有一份定义,不为复跑面再造第二个口径。 */
export function isRerunWitnessCheck(status: CheckStatus, rerunAligned = RERUN_ALIGNED_WITNESS): boolean {
	return isFixFaceCheck(status) || (rerunAligned && status === "ALIGNED");
}

const CheckStatusSchema = Type.Union([
	Type.Literal("ALIGNED"),
	Type.Literal("DIVERGED"),
	Type.Literal("UNCOVERED"),
	Type.Literal("UNCHECKED"),
	Type.Literal("NOT_APPLICABLE"),
]);

const CheckBasisSchema = Type.Union([Type.Literal("authority"), Type.Literal("witness"), Type.Literal("reasoning")]);

const EvidenceSchema = Type.Object({
	/** 权威引用:仓库内路径(:line)或 "git show <base>:<path>"。省略表示依据是请求原文。 */
	ref: Type.Optional(Type.String()),
	/** 逐字原文:ref 省略时校验请求原文,给了 ref 时校验该文件(base 版本)。 */
	quote: Type.Optional(Type.String()),
	/** basis=witness:可跑命令与其真实输出(harness 会复跑核验)。 */
	command: Type.Optional(Type.String()),
	output: Type.Optional(Type.String()),
});

export const ReadingSchema = Type.Object({
	goal: Type.String({ description: "≤400:这次任务要达成什么。" }),
	deliverables: Type.Array(Type.String(), { description: "交付物(代码/文件/行为)。" }),
	constraints: Type.Array(Type.String(), {
		description: "约束:请求原文里写死的名字/形状/错误串/顺序/边界,以及'不要动什么'。",
	}),
	process: Type.Array(Type.String(), {
		description: "流程类指令:开分支、提交、跑测试、先汇报。它们不是交付物要求。",
	}),
});

export const CheckSchema = Type.Object({
	id: Type.String({ description: "c1..cN,自编号,报告内唯一。" }),
	source: Type.Object({
		kind: Type.Union([Type.Literal("quote"), Type.Literal("inferred")]),
		text: Type.String({ description: "kind=quote:text 必须逐字来自请求原文。" }),
		reasoning: Type.Optional(Type.String({ description: "kind=inferred:为什么值得查。" })),
	}),
	expectation: Type.String({ description: "期望的行为/形状;依据来自哪一层。" }),
	where: Type.String({ description: "实现落点 path:line;没有对应改动写 'no change found'。" }),
	observed: Type.String({ description: "代码/命令实际表现的。" }),
	status: CheckStatusSchema,
	basis: CheckBasisSchema,
	evidence: Type.Optional(EvidenceSchema),
});

export const NotCheckedSchema = Type.Object({
	item: Type.String({ description: "没查的东西(需求/文件/行为)。" }),
	reason: Type.String({ description: "为什么没查(没时间/环境缺工具/超出本次改动)。" }),
});

/** 提交时只允许 DEFECT;UNCOVERED / DIVERGED 由 harness 从 checks 派生。
 *  trigger 的 wire 面按 DEEP_REVIEW 分叉:关闭时的工具 input_schema 保持默认,
 *  模型看不到该字段;类型面恒为 full(optional trigger),关闭时由 classify 门控不透传。 */
const SubmittedFindingPreFields = {
	class: Type.Literal("DEFECT"),
	basis: CheckBasisSchema,
	path: Type.String(),
	line: Type.Number(),
	title: Type.String({ description: "≤160。" }),
	expected: Type.String(),
	observed: Type.String(),
};
const SubmittedFindingPostFields = {
	evidence: EvidenceSchema,
	non_defect_checks: Type.Optional(
		Type.Array(Type.String(), {
			description: "basis=reasoning 必填(≥3 条):已修/有意为之/不可行动/超出契约 的排查。",
		}),
	),
};
const SubmittedFindingFullSchema = Type.Object({
	...SubmittedFindingPreFields,
	trigger: Type.Optional(
		Type.String({
			description:
				'basis=authority|witness 必填:具体输入/状态 → 错误结果,如 "empty array input -> TypeError at line 12"。',
		}),
	),
	...SubmittedFindingPostFields,
});

/** wire schema 构造器(按 DEEP_REVIEW 选择字段集;导出供变体测试直连两分支)。 */
export function buildSubmittedFindingSchema(deepReview: boolean): typeof SubmittedFindingFullSchema {
	if (deepReview) return SubmittedFindingFullSchema;
	return Type.Object({
		...SubmittedFindingPreFields,
		...SubmittedFindingPostFields,
	}) as typeof SubmittedFindingFullSchema;
}

export const SubmittedFindingSchema = buildSubmittedFindingSchema(DEEP_REVIEW);

/** targeted_tests 单条: 定位并显式跑过的 feature 测试文件及其真实结果。
 *  outcome 会被 harness 复跑核验(退出码对账);失败项必须同时出现在 findings 里。 */
export const TargetedTestSchema = Type.Object({
	file: Type.String({ description: "描述本 feature 的测试文件路径(相对仓库根)。" }),
	command: Type.String({ description: "运行该测试文件的命令(测试运行器;harness 会复跑)。" }),
	outcome: Type.Union([Type.Literal("pass"), Type.Literal("fail")], {
		description: "该文件这次运行的结果:harness 复跑对账退出码,不一致会拒收。",
	}),
	failed: Type.Number({
		description: "失败用例数;outcome=pass 时必须为 0。解析不出精确数时填你看到的失败个数的最佳估计。",
	}),
});

export const NoteSchema = Type.Object({
	category: Type.Union([Type.Literal("QUALITY"), Type.Literal("OBSERVATION")]),
	path: Type.String(),
	line: Type.Number(),
	title: Type.String({ description: "≤160。" }),
	rationale: Type.String({ description: "必填:后果可陈述。" }),
});

/** 严格内部报告(schema 层不再查上限/字面量,全交 validate/截断;类型供 harness 内部流转)。 */
export const AuditReportSchema = Type.Object({
	schema: Type.Literal(SCHEMA_ID),
	run: Type.Object({
		base_ref: Type.String({ description: "回显候选包给的 base ref。" }),
		head_sha: Type.String({ description: "回显候选包给的 head sha。" }),
		pack_digest: Type.String({ description: "回显候选包给的 digest。" }),
	}),
	reading: ReadingSchema,
	checks: Type.Array(CheckSchema),
	not_checked: Type.Array(NotCheckedSchema),
	findings: Type.Array(SubmittedFindingSchema),
	/** 定位并运行过的 feature 测试(空数组 = 没有任何可运行/可定位的测试,必须在 not_checked 说明)。 */
	targeted_tests: Type.Optional(Type.Array(TargetedTestSchema)),
	notes: Type.Optional(Type.Array(NoteSchema)),
});

/** 工具入口的宽松 wire schema():shape 违规不再在 schema 层整份拒收 ——
 * - `schema` 可省(execute 补默认值;run 三元组对账仍在 validate 层);
 * - `not_checked`/`checks` 元素接受裸字符串(execute 规范化;规范化的 check 恒 UNCHECKED/reasoning=advisory);
 * - 各列表超上限不再 maxItems 整份拒收,挪 validate 层截断+降级注记。
 * 只保留"无法解析成报告"的底线:run/reading 结构必在。 */
const LooseNotCheckedSchema = Type.Union([NotCheckedSchema, Type.String()]);
const LooseCheckSchema = Type.Union([CheckSchema, Type.String()]);

export const SubmitReportSchema = Type.Object({
	schema: Type.Optional(Type.String({ description: "报告 schema id;省略时按默认处理。" })),
	run: Type.Object({
		base_ref: Type.String(),
		head_sha: Type.String(),
		pack_digest: Type.String(),
	}),
	reading: ReadingSchema,
	checks: Type.Array(LooseCheckSchema, {
		description: `自列检查清单(≤${CHECKS_MAX},超上限由 harness 截断);元素可以是完整 check 对象,也接受一句字符串(恒为 UNCHECKED/reasoning,advisory)。`,
	}),
	not_checked: Type.Array(LooseNotCheckedSchema, {
		description: `没查什么、为什么(≤${NOT_CHECKED_MAX},超上限截断;承载"测试跑不了"豁免的前 ${Math.min(WAIVER_PIN_MAX, NOT_CHECKED_MAX)} 条钉住不截断,仍计入上限);元素可以是 {item,reason} 或一句话字符串。`,
	}),
	findings: Type.Array(SubmittedFindingSchema, {
		description: `只交 class=DEFECT 的确凿缺陷(≤${FINDINGS_MAX},超上限截断埋点)。`,
	}),
	targeted_tests: Type.Optional(
		Type.Array(TargetedTestSchema, {
			description: `定位并运行过的 feature 测试(≤${TARGETED_TESTS_MAX},超上限截断埋点)。`,
		}),
	),
	notes: Type.Optional(Type.Array(NoteSchema, { description: `≤${NOTES_MAX},超上限截断埋点。` })),
});

/** wire → 内部报告规范化(submit-tool 唯一入口调用):
 *  - schema 缺省补 SCHEMA_ID(真实值错的交 RUN_DIGEST_* 之外的 validate?不 —— schema 字段
 *    本身不再校验,run.* 三对账仍在);
 *  - checks 元素为裸字符串 → 规范成 UNCHECKED/reasoning 的 advisory check(不丢弃,可见但绝不进修复清单);
 *  - not_checked 元素为裸字符串 → {item, reason:"(not stated)"}。
 *  其余字段按 wire 原样透传(结构错误由 SubmitReportSchema 型别拦在 execute 之前)。 */
export function coerceSubmitReport(raw: unknown): AuditReport {
	const source = raw as Partial<AuditReport> & {
		checks?: Array<Check | string>;
		not_checked?: Array<NotChecked | string>;
	};
	const checks: Check[] = (source.checks ?? []).map((item, index) =>
		typeof item === "string" || item instanceof String
			? {
					id: `s${index + 1}`, // 字符串规范项用 s 前缀,不与模型原生 c1..cN 撞 DUPLICATE_CHECK_ID
					source: { kind: "inferred", text: String(item), reasoning: "(auto-normalized from a plain string)" },
					expectation: String(item),
					where: "no change found",
					observed: "(auto-normalized from a plain string)",
					status: "UNCHECKED",
					basis: "reasoning",
				}
			: item,
	);
	const notChecked: NotChecked[] = (source.not_checked ?? []).map((item) =>
		typeof item === "string" || item instanceof String ? { item: String(item), reason: "(not stated)" } : item,
	);
	return {
		...(source as AuditReport),
		...(source.schema ? {} : { schema: SCHEMA_ID }),
		checks,
		not_checked: notChecked,
	};
}

export type AuditReport = Static<typeof AuditReportSchema>;
export type Reading = Static<typeof ReadingSchema>;
export type Check = Static<typeof CheckSchema>;
export type NotChecked = Static<typeof NotCheckedSchema>;
export type SubmittedFinding = Static<typeof SubmittedFindingSchema>;
export type Note = Static<typeof NoteSchema>;
export type Evidence = Static<typeof EvidenceSchema>;
export type TargetedTest = Static<typeof TargetedTestSchema>;

/** 失败 targeted 项的命令集(去空白后代入比对);validate/classify 共用,
 *  这些 finding 是机械要求的 REQUIRED blocker,不占 witness 预算。 */
export function targetedFailureCommands(report: Pick<AuditReport, "targeted_tests">): Set<string> {
	return new Set(
		(report.targeted_tests ?? []).filter((entry) => entry.outcome === "fail").map((entry) => entry.command.trim()),
	);
}

/** harness 侧最终 finding(派生 + 提交合并后)。 */
export interface AuditFinding {
	class: FindingClass;
	basis: CheckBasis;
	priority: Priority;
	path: string;
	line: number;
	title: string;
	expected: string;
	observed: string;
	/** 具体输入/状态 → 错误结果(DEEP_REVIEW 的 trigger;仅提交 finding 携带,派生项无)。 */
	trigger?: string;
	evidence: Evidence;
	/** 派生来源:check id;提交的 finding 无此字段。 */
	derivedFrom?: string;
	/** 与 targeted_tests 失败项同命令绑定的 finding:REQUIRED blocker,
	 *  不占 WITNESS_MAX / _MAX 名额 —— 否则 3 个失败测试会逼模型少报失败。 */
	targetedLinked?: boolean;
}

export interface AuditCounters {
	checks: number;
	aligned: number;
	diverged: number;
	uncovered: number;
	unchecked: number;
	notApplicable: number;
	witnesses: number;
	notChecked: number;
	inferredSources: number;
	/** 因与派生 finding 同落点被合并掉的提交 DEFECT 数。 */
	dedupedFindings: number;
	/** 报告字节数(删体积闸后的计量;下一轮数据直接从 telemetry 拿接受率/体积分)。 */
	reportBytes: number;
}

export type AuditAction = "clear" | "rework" | "blocked";
