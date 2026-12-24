/** 裁决(纯函数):把模型自列的 checks 与提交的 DEFECT 合成 findings,算 priority 与 action。
 *
 * 模型只交事实与判断;priority 与 action 由这里算。`notes` 永不参与 action。
 * 没有"公开面"检索——那属于机械提取,已随候选包一起删除;priority 只看 status/basis。
 */

import { DEEP_REVIEW, P0P1_MAX } from "./constants.ts";
import {
	type AuditAction,
	type AuditCounters,
	type AuditFinding,
	type AuditReport,
	type CheckBasis,
	type Note,
	type Priority,
	targetedFailureCommands,
} from "./schema.ts";

export interface ClassifyResult {
	findings: AuditFinding[];
	notes: Note[];
	counters: AuditCounters;
	action: AuditAction;
	blockedReason?: string;
	/** 因名额上限被降级为 P2(advisory)的条数。 */
	demoted: number;
	/**  salvage:报告未经完整校验/验证即保底投递 → 本轮 findings 全部强制降为 P2(advisory),
	 *  永不进修复清单。打开此标志的来源:硬超时/attempts 用尽后从未被接受(用 lastSubmitted)/
	 *  submit-tool 的 salvagedAccept。 */
	salvaged?: boolean;
}

export interface ClassifyInput {
	report?: AuditReport;
	blockedReason?: string;
	salvaged?: boolean;
	/** DEEP_REVIEW 开关:关闭时 trigger 不透传,保持默认产出。
	 *  纯函数注入;缺省读 env 常量,单测可直连两分支。 */
	deepReview?: boolean;
}

/** 修复半径(只告警不阻断):rework 给出的 fix 清单 path 集合之外、且不在上一轮改动集里的
 *  新增改动文件 = 修复跑出了清单半径(复查后大改往往偏离原修复目标)。
 *  返回告警文件清单(空 = 半径内)。 */
export function computeRepairRadiusWarning(input: {
	fixPaths: readonly string[];
	prevFiles: readonly string[];
	currentFiles: readonly string[];
}): string[] {
	const prev = new Set(input.prevFiles.map((file) => file.replace(/^\.\//, "")));
	const fix = new Set(input.fixPaths.map((file) => file.replace(/^\.\//, "")));
	return input.currentFiles
		.map((file) => file.replace(/^\.\//, ""))
		.filter((file) => !prev.has(file) && !fix.has(file))
		.filter((file) => file.length > 0);
}

function priorityOf(status: "DIVERGED" | "UNCOVERED", basis: CheckBasis): Priority {
	// UNCOVERED 只有引用到需求原文(authority)才是确定缺口 → ;
	// 仅推理的缺口是疑似项,按主 agent 合同恒 advisory(),不占  名额、不进修复清单。
	if (status === "UNCOVERED") return basis === "authority" ? "P0" : "P2";
	// 有复现的分歧优先;只有权威引用的分歧次之;只有推理的不进修复名单。
	if (basis === "witness") return "P0";
	if (basis === "authority") return "P1";
	return "P2";
}

function defectPriority(basis: CheckBasis): Priority {
	if (basis === "witness") return "P0";
	if (basis === "authority") return "P1";
	return "P2";
}

function classRank(finding: AuditFinding): number {
	if (finding.class === "UNCOVERED") return 0;
	if (finding.class === "DIVERGED") return 1;
	return 2;
}

function priorityRank(priority: Priority): number {
	return priority === "P0" ? 0 : priority === "P1" ? 1 : 2;
}

/** 落点解析要宽容:模型有时会写 "calc.ts:5-14(对照 util.ts:2-10)" 这类带说明的串。 */
function splitLocation(ref: string): { path: string; line: number } {
	const match = /([\w./@-]+):(\d+)/.exec(ref.trim());
	if (!match?.[1]) return { path: "", line: 0 };
	return { path: match[1], line: Number.parseInt(match[2] ?? "0", 10) || 0 };
}

/** 邻域合并半径:同文件 |Δline| ≤ 5 视为同一落点。
 *  动机: ≤3 的名额里,同根因的相邻行报三条会挤掉真问题(demote 通道可能因此占用名额);
 *  空 path 不参与合并(否则全部互相命中)。 */
const NEIGHBOR_LINES = 5;

function nearLocation(existing: { path: string; line: number }, candidate: { path: string; line: number }): boolean {
	return (
		existing.path.length > 0 &&
		existing.path === candidate.path &&
		Math.abs(existing.line - candidate.line) <= NEIGHBOR_LINES
	);
}

/** 派生项合并的让位比较(-1):按派生后的 priority 比较,不再按 strengthRank(basis) ——
 *  UNCOVERED 臂的 priorityOf 方向与 basis 强度相反(authority→、其余→,且 UNCOVERED+witness
 *  经 salvage 原始提交通道可达),按 basis 会让弱  替换掉强 。
 *  DIVERGED 臂序 witness  < authority  < reasoning  与 priorityRank 一致,行为不变。 */
function replaces(finding: AuditFinding, existing: AuditFinding): boolean {
	return priorityRank(finding.priority) < priorityRank(existing.priority);
}

/** 空 path 项的去重键:归一化 title。pre-commit 的 `:0` 键互并被本轮
 *  `path.length > 0` 守卫删掉,空 path 重复说明条目须按 title 归并,否则占满  名额。 */
const titleKey = (title: string): string => title.toLowerCase().replace(/\s+/g, " ").trim();

/** 修复轮触发谓词(单一事实源): × authority|witness。
 *  classify 的 action 计算与 prompt 侧修复清单(buildReworkText / buildReworkBudgetExhaustedText)
 *  统一消费 —— 此前两份逐 token 相同的拷贝仅靠注释持守不变量。 */
export function isFixRoundTrigger(finding: { priority: string; basis: string }): boolean {
	return (
		(finding.priority === "P0" || finding.priority === "P1") &&
		(finding.basis === "authority" || finding.basis === "witness")
	);
}

export function classifyReport(input: ClassifyInput): ClassifyResult {
	// 关闭时 trigger 零透传(模块常量可被入参覆盖,单测直连两分支)。
	const deepReview = input.deepReview ?? DEEP_REVIEW;
	const counters: AuditCounters = {
		checks: 0,
		aligned: 0,
		diverged: 0,
		uncovered: 0,
		unchecked: 0,
		notApplicable: 0,
		witnesses: 0,
		notChecked: 0,
		inferredSources: 0,
		dedupedFindings: 0,
		reportBytes: 0,
	};
	const report = input.report;
	if (!report) {
		return {
			findings: [],
			notes: [],
			counters,
			action: "blocked",
			blockedReason: input.blockedReason ?? "no report submitted",
			demoted: 0,
		};
	}

	const findings: AuditFinding[] = [];
	counters.checks = report.checks.length;
	counters.notChecked = report.not_checked?.length ?? 0;
	//  删体积闸后的计量:接受路径的字节数从这里进 telemetry/埋点。
	counters.reportBytes = Buffer.byteLength(JSON.stringify(report), "utf-8");

	for (const check of report.checks) {
		if (check.source.kind === "inferred") counters.inferredSources++;
		switch (check.status) {
			case "ALIGNED":
				counters.aligned++;
				if (check.basis === "witness") counters.witnesses++;
				break;
			case "DIVERGED": {
				counters.diverged++;
				if (check.basis === "witness") counters.witnesses++;
				const location = splitLocation(check.where);
				// 邻域合并(同类,强度感知):同文件 ±5 行内已有同 class 派生项 → 去重;
				// 让位看派生后的 priority(replaces)—— 先入弱项必须给强项让位,同强保先入(带请求原文/权威引用)。
				const derived: AuditFinding = {
					class: "DIVERGED",
					basis: check.basis,
					priority: priorityOf("DIVERGED", check.basis),
					path: location.path,
					line: location.line,
					title: check.expectation.slice(0, 140) || check.id,
					expected: check.expectation,
					observed: check.observed,
					evidence: check.evidence ?? {},
					derivedFrom: check.id,
				};
				const clash = findings.findIndex((f) => f.class === "DIVERGED" && nearLocation(f, location));
				if (clash === -1) findings.push(derived);
				else if (replaces(derived, findings[clash]!)) findings[clash] = derived;
				break;
			}
			case "UNCOVERED": {
				counters.uncovered++;
				const location = splitLocation(check.where);
				// 让位规则与 DIVERGED 臂同源(replaces):UNCOVERED 的 priority 方向与 basis 强度相反
				// (authority→、其余→),按 priority 比较后先入的 authority  不会被后到的 witness 替换。
				const derived: AuditFinding = {
					class: "UNCOVERED",
					basis: check.basis,
					priority: priorityOf("UNCOVERED", check.basis),
					path: location.path,
					line: location.line,
					title: check.expectation.slice(0, 140) || check.id,
					expected: check.expectation,
					observed: check.observed,
					evidence: check.evidence ?? {},
					derivedFrom: check.id,
				};
				const clash = findings.findIndex((f) => f.class === "UNCOVERED" && nearLocation(f, location));
				if (clash === -1) findings.push(derived);
				else if (replaces(derived, findings[clash]!)) findings[clash] = derived;
				break;
			}
			case "UNCHECKED":
				counters.unchecked++;
				break;
			default:
				counters.notApplicable++;
				break;
		}
	}

	// 去重:提交 DEFECT 落入任一派生项的邻域(同文件 ±5 行)视为同一个问题(可能同时出现),
	// 保留先入的派生项(它带请求原文/权威引用),避免同一缺陷在清单里占三行。
	// targeted 失败绑定的 witness finding:机械要求的 REQUIRED blocker,
	// 不占  名额 —— 否则第 4 个失败测试会被降  挤出修复清单,逼模型少报。
	// 衍生项与提交 finding 命中同一邻域时也要把豁免传递给存活项,否则 cover 它的
	// DIVERGED 没带 targetedLinked, 反而会被名词额 demote 出修复清单。
	const targetedCommands = targetedFailureCommands(report);
	const isTargetedLinked = (finding: { basis: CheckBasis; evidence?: { command?: string } }) =>
		finding.basis === "witness" && targetedCommands.has(finding.evidence?.command?.trim() ?? "");
	for (const finding of report.findings) {
		// 归并判定:有落点走 nearLocation;空 path 走同 class+归一化 title
		// (键两侧都过 slice(0,160),存储侧已截断)。两种命中共用同一 survivor 逻辑 —— 空 path 的
		// REQUIRED blocker 与邻域命中同受"强项让位 + targetedLinked 转移"保护,不再被弱项无条件吞掉。
		const normalizedTitle = titleKey(finding.title.slice(0, 160));
		const survivorIndex = !finding.path
			? findings.findIndex((f) => f.class === "DEFECT" && !f.path && titleKey(f.title) === normalizedTitle)
			: findings.findIndex((f) => nearLocation(f, finding));
		if (survivorIndex !== -1) {
			const survivor = findings[survivorIndex]!;
			// 弱 survivor(如 reasoning)不得吞掉强提交项(target 失败绑定的 REQUIRED
			// blocker 场景);强提交项替换 survivor(承接双方 targetedLinked),同强保 survivor(带请求原文引用)。
			const incomingPriority = defectPriority(finding.basis);
			if (priorityRank(incomingPriority) < priorityRank(survivor.priority)) {
				// trigger 选择提出来(手抄字面量里嵌二级三元是 optional 字段静默丢失高发位,
				// targetedLinked 同款);关闭时不透传。
				const replacementTrigger = deepReview ? finding.trigger || survivor.trigger : undefined;
				findings[survivorIndex] = {
					class: "DEFECT",
					basis: finding.basis,
					priority: incomingPriority,
					path: finding.path,
					line: finding.line,
					title: finding.title.slice(0, 160),
					expected: finding.expected,
					observed: finding.observed,
					// DEEP_REVIEW:强项替换 survivor 时 trigger 随强项;强项没写则继承 survivor 的。
					...(replacementTrigger ? { trigger: replacementTrigger } : {}),
					evidence: finding.evidence,
					...(isTargetedLinked(finding) || survivor.targetedLinked ? { targetedLinked: true } : {}),
				};
				counters.dedupedFindings++;
				continue;
			}
			// 被覆盖丢弃前, 若本条是绑定的 targeted witness, 把豁免转给同归并位的存活项。
			if (isTargetedLinked(finding) && !survivor.targetedLinked) survivor.targetedLinked = true;
			// 平局保 survivor(常见为派生项,恒无 trigger)时,提交方被强校验要求写出的
			// trigger 不得静默丢弃 —— 要求了却不消费等于修复清单既无复现命令语境也无场景。
			if (deepReview && finding.trigger && !survivor.trigger) survivor.trigger = finding.trigger;
			counters.dedupedFindings++;
			continue;
		}
		if (finding.basis === "witness") counters.witnesses++;
		const targetedLinked = isTargetedLinked(finding);
		findings.push({
			class: "DEFECT",
			basis: finding.basis,
			priority: defectPriority(finding.basis),
			path: finding.path,
			line: finding.line,
			title: finding.title.slice(0, 160),
			expected: finding.expected,
			observed: finding.observed,
			...(deepReview && finding.trigger ? { trigger: finding.trigger } : {}),
			evidence: finding.evidence,
			...(targetedLinked ? { targetedLinked } : {}),
		});
	}

	// 同 priority/class 内可定位项排在空落点项之前 —— hot 名额优先给修复清单能指路的条目。
	const locatedRank = (finding: AuditFinding): number => (finding.path.length > 0 ? 0 : 1);
	findings.sort(
		(a, b) =>
			priorityRank(a.priority) - priorityRank(b.priority) ||
			classRank(a) - classRank(b) ||
			locatedRank(a) - locatedRank(b),
	);

	//  名额:溢出降 (记录但不扩修复清单);targetedLinked 豁免。
	let demoted = 0;
	let hot = 0;
	for (const finding of findings) {
		if (finding.priority === "P2" || finding.targetedLinked) continue;
		hot++;
		if (hot > P0P1_MAX) {
			finding.priority = "P2";
			demoted++;
		}
	}

	// salvage 口径:salvaged 报告(超时保底/attempts 用尽保底接受)的 findings 一律
	// 强制降为 P2:它们没有完整的 witness 复跑/证据校验背书,渲染层也不得再出现 "act on"措辞。
	// 该口径同时压死修复轮触发(triggers 只收 authority/witness),永不自动 rework。
	// targetedLinked 的 REQUIRED blocker 也不豁免:salvaged 是"报告可信度打折"的全局事实。
	const salvaged = input.salvaged === true;
	if (salvaged) {
		for (const finding of findings) {
			if (finding.priority !== "P2") finding.priority = "P2";
		}
	}

	const triggers = findings.some(isFixRoundTrigger);

	if (input.blockedReason) {
		return {
			findings,
			notes: report.notes ?? [],
			counters,
			action: "blocked",
			blockedReason: input.blockedReason,
			demoted,
			...(salvaged ? { salvaged: true } : {}),
		};
	}
	return {
		findings,
		notes: report.notes ?? [],
		counters,
		action: triggers ? "rework" : "clear",
		demoted,
		...(salvaged ? { salvaged: true } : {}),
	};
}
