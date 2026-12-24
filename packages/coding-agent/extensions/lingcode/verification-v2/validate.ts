/** 校验(纯函数):只验**模型产出**,不生成检查项。
 *
 * 机械规则都作用在**模型产出**上,不生成内容(其余是形状与上限):
 * 1. `source.kind === "quote"` 的 text 必须逐字出现在请求原文里 —— 防"自造需求";
 * 2. `basis === "authority"` 的引用必须落在改动集之外(或 `git show <base>:path`)——
 *    防"用实现自证"(实现不能作为它自己应该长什么样的权威);
 * 3. `targeted_tests` 至少一条描述本 feature 的测试(空 = 必须在 not_checked 说明),
 *    且每条失败必须有同命令的 witness finding 承接(保证进入修复轮)。
 *
 * 校验结果三分类(投递链改造):
 * - **violations**:阻断拒收。只剩身份(run 三元组)、结构底线(NO_CHECKS/形状空白)、
 *   targeted 承接、witness 名额这些"过程性拒收救不回"的硬事实;
 * - **downgrades**:证据弱化注记,已就地应用到返回的 report 上(basis→reasoning=advisory;
 *   超上限列表截断)。模型看到的是接受+降级计数,不再是整份拒收;
 * - **report**:规范化(截断+降级后)的 clone,接受时存 state.report。
 *
 * 安全边界不变:降级项 basis=reasoning → classify 恒不进修复清单(fix-list 只收
 * authority/witness),拒收没有任何额外安全收益(唯一例外见下)。
 * targeted 失败绑定的 witness finding 永不 basis 降级 —— validate 要求失败
 * targeted 项由 basis=witness 同命令 finding 承接,降级会让失败测试悄悄从修复轮消失
 * 并复活 TARGETED_FAILURE_UNREPORTED 拒收。
 */

import { isTestRunnerCommand } from "../shared/test-evidence.ts";
import {
	CHECKS_MAX,
	CONSTRAINTS_MAX,
	DELIVERABLES_MAX,
	FINDINGS_MAX,
	NOT_CHECKED_MAX,
	NOTES_MAX,
	PROCESS_MAX,
	TARGETED_TESTS_MAX,
	WAIVER_PIN_MAX,
	WITNESS_MAX,
} from "./constants.ts";
import { normalizeText, quoteInTask } from "./intent.ts";
import { type AuditReport, type Check, type Evidence, type TargetedTest, targetedFailureCommands } from "./schema.ts";

export interface AuditContext {
	cwd: string;
	baseRef: string;
	headSha: string;
	packDigest: string;
	/** 改动集(相对 cwd 的路径)。 */
	changedFiles: readonly string[];
	/** 请求原文全文(opening + amendments)。 */
	taskText: string;
	/** 读 base ref 下的文件内容(`git show <base>:<path>`);读不到返回 undefined。 */
	readAtBase: (file: string) => string | undefined;
	/** 读磁盘上的文件(上游/未跟踪引用用);读不到返回 undefined。 */
	readFromDisk: (file: string) => string | undefined;
}

export interface Violation {
	code: string;
	message: string;
}

/** 降级注记(本应拒收、改为接受但弱化;明细进 digest+埋点,不上拒收列表)。 */
export interface Downgrade {
	code: string;
	message: string;
}

export interface ValidationResult {
	violations: Violation[];
	downgrades: Downgrade[];
	/** 截断+降级后的规范化报告(clone,字段可安全落盘)。 */
	report: AuditReport;
	/** 原始提交字节数(计量口径:截断/降级前)。 */
	reportBytes: number;
}

const PLACEHOLDER = /^[\s<[（(]*(?:\.\.\.|…|omitted|同上)?[\s>\]）)]*$/i;

/** not_checked 逃生舱: 只认"说了为什么跑不了"的条目 ——
 *  item 提到 test 且 item+reason 含"无法运行/环境缺失"语义;纯 "I didn't test X" 不算。 */
const WAIVE_ITEM_RE = /\btests?\b|测试/i;
const WAIVE_REASON_RE =
	/\b(?:cannot|can't|unable|unavailable|uninstalled|missing|absent|not installed|not found|no (?:matching|suitable|relevant|discoverable|runnable)|environment)\b|无法|不能|没有|缺少|不可用|无/i;

/** 豁免载体判定(与 checkTargetedTests 同一谓词):承载"测试跑不了"合法豁免的 not_checked
 *  条目永不参与截断 —— 否则截尾会把豁免条目砍掉,截断自己制造 TARGETED_TESTS_REQUIRED 拒收循环
 *  (attempts 耗尽 → salvage 全 advisory),违反"截到上限+注记、不拒收"不变量。
 *  豁免条目仍**计入** NOT_CHECKED_MAX(钉住不失额度),且只有前 WAIVER_PIN_MAX 条
 *  享受"永不截断" —— 第 3 条起按普通 not_checked 尾部牺牲,waive 形刷量不再有免费上界。 */
function isWaivedEntry(item: { item: string; reason: string }): boolean {
	return WAIVE_ITEM_RE.test(item.item) && WAIVE_REASON_RE.test(`${item.item} ${item.reason}`);
}

/** 引用读取层(原为"观察面可读性探测"):preimage 只走 base,其余 base 优先、磁盘兜底。
 *  它只承担读取(downgradeEvidence 与旧观察面分支共用),不再有"读出 diff 不降级"
 *  的语义 —— ALIGNED 与 DIVERGED 同样走 downgradeEvidence 的完整校验。
 *  返回 undefined = 引用不可读;内容本身只做存在性探测,不做 quote 匹配。 */
function refContent(ref: string, ctx: AuditContext): string | undefined {
	const at = refPathOf(ref);
	if (at === undefined) return undefined;
	if (isPreImageRef(ref)) return ctx.readAtBase(at);
	return ctx.readAtBase(at) ?? ctx.readFromDisk(at);
}

/** 命令把退出码吞掉的形态(`|| true` / `; true` / `&& true` 等):
 *  targeted 的 outcome 对账靠真实退出码, 吞码无效。只锚分隔符(`||`/`;`/`&&`)后接恒零命令,
 *  不拦命令首的 bare `true`(那可能是真实测试)。`:` 是 shell 空命令恒零, 末尾无词边界故单列(不挂 `\b`)。 */
const EXIT_CODE_MASK_RE = /(?:\|\||;|&&)\s*(?:true\b|exit\s+0\b|echo\b|printf\b|:(?=\s|$))/;

/** 换行分隔的吞码形态(回归补充): 多行命令**末行**接恒零命令同样吞掉退出码
 *  (`vitest run a.test.ts\ntrue`), 原分隔符集合覆盖不到。只看最后一行:
 *  - 中间行的恒零命令不改退出码(退出码来自最后一条命令) → 不拦;
 *  - heredoc 体里的 `echo`/`true` 行不是最后一行(后面还有 `EOF`/后续命令) → 不误判;
 *  - 单行 bare `true` 无换行 → 不命中(与 EXIT_CODE_MASK_RE 同口径, 不锚串首)。 */
const EXIT_CODE_MASK_TAIL_RE = /\n[ \t]*(?:true\b|exit\s+0\b|echo\b|printf\b|:(?=\s|$))[^\n]*$/;

function isBlank(text: string | undefined): boolean {
	const t = (text ?? "").trim();
	return t.length === 0 || PLACEHOLDER.test(t);
}

function refPathOf(ref: string): string | undefined {
	const trimmed = ref.trim();
	const preimage = /^git show\s+(\S+):(.+)$/.exec(trimmed);
	if (preimage) return preimage[2];
	const noLine = trimmed.replace(/:\d+(?:-\d+)?$/, "");
	if (!noLine.includes("/") && /@/.test(noLine)) return undefined; // pkg@version
	return noLine.length > 0 ? noLine : undefined;
}

function isPreImageRef(ref: string): boolean {
	return /^git show\s+\S+:.+$/.test(ref.trim());
}

function sameFile(a: string, b: string): boolean {
	return a.replace(/^\.\//, "") === b.replace(/^\.\//, "");
}

function quotePresent(quote: string, content: string): boolean {
	const q = normalizeText(quote);
	if (q.length < 4) return false;
	return normalizeText(content).includes(q);
}

/**
 * 证据校验。ref 省略 = 依据请求原文;给了 ref = 依据该文件。
 * basis=witness 不走这里(命令由 submit-tool 复跑核验)。
 * :全部证据码改为**降级**(basis→reasoning,已就地应用)而非拒收 —— 证据弱的条目
 * 按 classify 恒  进不了修复清单,拒收只是把"能说清的部分"整份扔掉。
 */
function downgradeEvidence(
	where: string,
	evidence: Evidence | undefined,
	ctx: AuditContext,
	downgrades: Downgrade[],
): string {
	// 返回降级后的 basis 给调用方(其 finding/check 已按降级语义弱化)。
	if (!evidence) {
		downgrades.push({
			code: "EVIDENCE_REQUIRED",
			message: `${where}: basis=authority 需要 evidence.quote(ref 可省 = 引用请求原文)→ 已降级为 basis=reasoning(advisory)`,
		});
		return "reasoning";
	}
	const quote = evidence.quote?.trim();
	if (!quote) {
		downgrades.push({
			code: "QUOTE_REQUIRED",
			message: `${where}: 缺 evidence.quote(逐字原文)→ 已降级为 basis=reasoning(advisory)`,
		});
		return "reasoning";
	}
	// ref 省略 → 依据请求原文
	if (!evidence.ref?.trim()) {
		if (!quoteInTask(quote, ctx.taskText)) {
			downgrades.push({
				code: "QUOTE_NOT_IN_TASK",
				message: `${where}: quote 未逐字出现在请求原文里 → 已降级为 basis=reasoning(advisory)`,
			});
			return "reasoning";
		}
		return "authority";
	}
	const ref = evidence.ref.trim();
	const path = refPathOf(ref);
	if (path === undefined) {
		downgrades.push({
			code: "CITATION_UNREADABLE",
			message: `${where}: ref "${ref}" 不可读 → 已降级为 basis=reasoning(advisory)`,
		});
		return "reasoning";
	}
	if (isPreImageRef(ref)) {
		// 读取层委托 refContent(与 ALIGNED 观察面同一遍历);此处只保留语义分支与文案。
		const content = refContent(ref, ctx);
		if (content === undefined) {
			downgrades.push({
				code: "CITATION_UNREADABLE",
				message: `${where}: 读不到 ${path} 在 base ref 的内容 → 已降级为 basis=reasoning(advisory)`,
			});
			return "reasoning";
		}
		if (!quotePresent(quote, content)) {
			downgrades.push({
				code: "QUOTE_NOT_IN_FILE",
				message: `${where}: quote 未逐字出现在 ${path}(base 版本)里 → 已降级为 basis=reasoning(advisory)`,
			});
			return "reasoning";
		}
		return "authority";
	}
	// 出 diff:实现不能作为自己应该长什么样的权威
	if (ctx.changedFiles.some((file) => sameFile(file, path))) {
		downgrades.push({
			code: "CITATION_IN_DIFF",
			message: `${where}: ${path} 在本改动集内(实现不能自证)→ 已降级为 basis=reasoning(advisory)`,
		});
		return "reasoning";
	}
	const content = refContent(ref, ctx);
	if (content === undefined) {
		downgrades.push({
			code: "CITATION_UNREADABLE",
			message: `${where}: 读不到 ${path}(base 或磁盘)→ 已降级为 basis=reasoning(advisory)`,
		});
		return "reasoning";
	}
	if (!quotePresent(quote, content)) {
		downgrades.push({
			code: "QUOTE_NOT_IN_FILE",
			message: `${where}: quote 未逐字出现在 ${path} 里 → 已降级为 basis=reasoning(advisory)`,
		});
		return "reasoning";
	}
	return "authority";
}

function checkCheck(index: number, check: Check, ctx: AuditContext, downgrades: Downgrade[]): void {
	const where = `checks[${index}](${check.id})`;
	const demoteToReasoning = (code: string, message: string): void => {
		downgrades.push({ code, message: `${where}: ${message} → 已降级为 basis=reasoning(advisory)` });
		if (check.basis !== "reasoning") check.basis = "reasoning";
	};
	if (check.source.kind === "quote") {
		if (!quoteInTask(check.source.text, ctx.taskText)) {
			demoteToReasoning("QUOTE_NOT_IN_TASK", "source.text(kind=quote)未逐字出现在请求原文里");
		}
	} else if (isBlank(check.source.reasoning)) {
		demoteToReasoning("INFERRED_NEEDS_REASONING", "source.kind=inferred 缺 reasoning(为什么值得查)");
	}
	if (check.status !== "NOT_APPLICABLE" && (isBlank(check.expectation) || isBlank(check.observed))) {
		// 形状底线的第一个出口不是降级:expectation/observed 是 check 的语义本体,缺了无从 advisory 化
		return; // 由 violations 侧统一补 CHECK_SHAPE(见 validateReport 的二次形状巡检)
	}
	if (check.status === "UNCOVERED") {
		if (check.basis === "witness") {
			demoteToReasoning("UNCOVERED_BASIS", "UNCOVERED 不能用 basis=witness(没有可跑的实现)");
		} else if (check.basis === "authority") {
			if (downgradeEvidence(`${where}.evidence`, check.evidence, ctx, downgrades) === "reasoning") {
				check.basis = "reasoning";
			}
		}
		return;
	}
	if (check.status === "ALIGNED" || check.status === "DIVERGED") {
		if (check.basis === "authority") {
			// ALIGNED 也走完整 quote 逐字/出 diff 严格校验(观察面放宽与修复面复跑收窄无法
			// 分开归因,故一并还原);refContent/memoCtx 读取层不受影响。
			if (downgradeEvidence(`${where}.evidence`, check.evidence, ctx, downgrades) === "reasoning") {
				check.basis = "reasoning";
			}
		}
		// basis=witness 但缺 command/output:findings 侧同款降级(linked 除外)
		if (check.basis === "witness" && (isBlank(check.evidence?.command) || isBlank(check.evidence?.output))) {
			demoteToReasoning("WITNESS_SHAPE", "basis=witness 缺 evidence.command/output");
		}
	}
}

/** targeted_tests 机械校验:覆盖(submit 前必须真的定位/跑过 test)+ 失败必须进 findings。
 *  环境跑不了测试的出口是 not_checked(逃生舱只认 not_checked 里 item 含 test 的条目)。 */
function checkTargetedTests(report: AuditReport, violations: Violation[]): void {
	const entries = report.targeted_tests ?? [];
	if (entries.length === 0) {
		const waived = (report.not_checked ?? []).some(isWaivedEntry);
		if (!waived) {
			violations.push({
				code: "TARGETED_TESTS_REQUIRED",
				message:
					"targeted_tests 为空:先用 grep 在 tests/ test/ __tests__/ spec/ 里定位描述本 feature 的测试文件并显式运行它们,把文件/命令/结果记进 targeted_tests。确实没有可定位或环境跑不了的测试时,在 not_checked 里写一条 item 含 'test' 的条目说明原因",
			});
		}
		return;
	}
	entries.forEach((entry, index) => {
		checkTargetedEntry(index, entry, report, violations);
	});
}

function checkTargetedEntry(index: number, entry: TargetedTest, report: AuditReport, violations: Violation[]): void {
	const where = `targeted_tests[${index}](${entry.file.slice(0, 60)})`;
	if (isBlank(entry.file) || isBlank(entry.command)) {
		violations.push({ code: "TARGETED_SHAPE", message: `${where}: file 与 command 都必填` });
		return;
	}
	if (!isTestRunnerCommand(entry.command)) {
		violations.push({
			code: "TARGETED_NOT_TEST_RUNNER",
			message: `${where}: command 必须是真的测试运行器命令(vitest/jest/pytest/go test/...),不是查看类脚本`,
		});
	}
	if (EXIT_CODE_MASK_RE.test(entry.command) || EXIT_CODE_MASK_TAIL_RE.test(entry.command)) {
		violations.push({
			code: "TARGETED_SHAPE",
			message: `${where}: 命令用 || true 一类结构吞掉了测试运行器的退出码;outcome 对账靠真实退出码,去掉吞码结构直接运行`,
		});
	}
	if (!Number.isInteger(entry.failed) || entry.failed < 0) {
		violations.push({ code: "TARGETED_SHAPE", message: `${where}: failed 必须是 ≥0 的整数` });
		return;
	}
	if (entry.outcome === "pass" && entry.failed !== 0) {
		violations.push({
			code: "TARGETED_SHAPE",
			message: `${where}: outcome=pass 时 failed 必须为 0;真有失败就填 outcome=fail`,
		});
	}
	if (entry.outcome === "fail" && entry.failed === 0) {
		violations.push({ code: "TARGETED_SHAPE", message: `${where}: outcome=fail 时 failed 必须 > 0` });
	}
	// 失败的目标测试必须由 witness finding 承接(同命令),否则不会触发 implementer 的修复轮。
	if (entry.outcome === "fail") {
		const covered = report.findings.some(
			(finding) => finding.basis === "witness" && finding.evidence.command?.trim() === entry.command.trim(),
		);
		if (!covered) {
			violations.push({
				code: "TARGETED_FAILURE_UNREPORTED",
				message: `${where}: 报告了失败测试,但没有任何 findings 记录它 —— 每个失败的目标测试必须同时是 class=DEFECT、basis=witness 且 evidence.command 与这条完全一致的 finding`,
			});
		}
	}
}

/** 超上限截断(:maxItems 从 schema 挪到这里):截到上限 + 降级注记,不拒收。
 *  注记只进 downgrades 明细,不追加进 not_checked(否则自撞上限→再截断,同款)。 */
function truncateList<T>(
	items: T[] | undefined,
	keep: number,
	code: string,
	label: string,
	downgrades: Downgrade[],
): T[] {
	const list = items ?? [];
	if (list.length <= keep) return list;
	downgrades.push({
		code,
		message: `${label} ${list.length} 条超上限,截断保留前 ${keep} 条(其余在 artifact 原样落盘)`,
	});
	return list.slice(0, keep);
}

/** not_checked 截断(三个观察类列表各按独立上限,不再共享观察总额):超 NOT_CHECKED_MAX
 *  截尾 + 降级注记。豁免载体前 WAIVER_PIN_MAX 条钉住不截断(否则尾部截断会砍掉豁免条目,自己制造
 *  TARGETED_TESTS_REQUIRED 拒收循环);豁免条目仍计入上限(钉住不失额度,
 *  第 3 条起按普通条目尾部牺牲),保持原始顺序。注记只进 downgrades 明细,不追加进 not_checked。 */
function truncateNotChecked(report: AuditReport, downgrades: Downgrade[]): void {
	const list = report.not_checked ?? [];
	if (list.length <= NOT_CHECKED_MAX) return;
	// 钉住数不越配置上限(env 把 NOT_CHECKED_MAX 设到 1 时,钉住 1 条而不是 2 条):
	// 否则"截到上限+注记"的不变量破裂,注记里的上限与实际保留数自相矛盾。
	const pinMax = Math.min(WAIVER_PIN_MAX, NOT_CHECKED_MAX);
	const waiveCount = list.filter(isWaivedEntry).length;
	const pinned = new Set(list.filter(isWaivedEntry).slice(0, pinMax));
	const droppable = list.filter((item) => !pinned.has(item));
	const kept = new Set(droppable.slice(0, Math.max(0, NOT_CHECKED_MAX - pinned.size)));
	report.not_checked = list.filter((item) => pinned.has(item) || kept.has(item));
	downgrades.push({
		code: "LIMIT_NOT_CHECKED_TRUNCATED",
		message: `not_checked ${list.length} 条超上限 ${NOT_CHECKED_MAX},截断保留 ${pinned.size + kept.size} 条${
			waiveCount > 0 ? `(豁免载体钉住 ${pinned.size}/${waiveCount} 条,仍计额)` : ""
		}(其余在 artifact 原样落盘)`,
	});
}

export function validateReport(input: AuditReport, ctx: AuditContext): ValidationResult {
	const reportBytes = Buffer.byteLength(JSON.stringify(input), "utf-8");
	const report: AuditReport = structuredClone(input);
	const violations: Violation[] = [];
	const downgrades: Downgrade[] = [];
	// 引用读取 memo:同一报告里同一路径被 ALIGNED 可读性分支与修复面 downgradeEvidence
	// 重复读(base 版本走 git show = execFileSync);负结果也缓存。只包 validate 内部调用,不改 ctx 语义。
	const readMemo = new Map<string, string | undefined>();
	const memoCtx: AuditContext = {
		...ctx,
		readAtBase: (file) => {
			const key = `b:${file}`;
			if (!readMemo.has(key)) readMemo.set(key, ctx.readAtBase(file));
			return readMemo.get(key);
		},
		readFromDisk: (file) => {
			const key = `d:${file}`;
			if (!readMemo.has(key)) readMemo.set(key, ctx.readFromDisk(file));
			return readMemo.get(key);
		},
	};

	if (report.run.base_ref !== ctx.baseRef) {
		violations.push({ code: "RUN_BASE_MISMATCH", message: `run.base_ref 必须是 "${ctx.baseRef}"` });
	}
	if (report.run.head_sha !== ctx.headSha) {
		violations.push({ code: "RUN_HEAD_MISMATCH", message: `run.head_sha 必须是 "${ctx.headSha}"` });
	}
	if (report.run.pack_digest !== ctx.packDigest) {
		violations.push({ code: "RUN_DIGEST_MISMATCH", message: `run.pack_digest 必须是 "${ctx.packDigest}"` });
	}

	if (isBlank(report.reading.goal) || report.reading.goal.trim().length < 8) {
		violations.push({ code: "READING_SHAPE", message: "reading.goal 必填(≥8 字符):这次任务要达成什么" });
	}

	// 截断先行:后续全部逻辑(形状巡检/名额/targeted 承接/IO 复跑)都跑在截断后的规范形上。
	// checks/not_checked/notes 三个独立上限(not_checked 走豁免钉住版)。
	report.checks = truncateList(report.checks, CHECKS_MAX, "LIMIT_CHECKS_TRUNCATED", "checks", downgrades);
	truncateNotChecked(report, downgrades);
	report.findings = truncateList(report.findings, FINDINGS_MAX, "LIMIT_FINDINGS_TRUNCATED", "findings", downgrades);
	report.targeted_tests = truncateList(
		report.targeted_tests,
		TARGETED_TESTS_MAX,
		"LIMIT_TARGETED_TESTS_TRUNCATED",
		"targeted_tests",
		downgrades,
	);
	// 截断先于 targetedFailureCommands 计算,第 4 条及以后的失败项会失去 REQUIRED
	// blocker 豁免与承接校验;被截的失败项通常很少,可接受。
	report.notes = truncateList(report.notes, NOTES_MAX, "LIMIT_NOTES_TRUNCATED", "notes", downgrades);
	report.reading.deliverables = truncateList(
		report.reading.deliverables,
		DELIVERABLES_MAX,
		"LIMIT_DELIVERABLES_TRUNCATED",
		"reading.deliverables",
		downgrades,
	);
	report.reading.constraints = truncateList(
		report.reading.constraints,
		CONSTRAINTS_MAX,
		"LIMIT_CONSTRAINTS_TRUNCATED",
		"reading.constraints",
		downgrades,
	);
	report.reading.process = truncateList(
		report.reading.process,
		PROCESS_MAX,
		"LIMIT_PROCESS_TRUNCATED",
		"reading.process",
		downgrades,
	);

	if (report.checks.length === 0) {
		violations.push({
			code: "NO_CHECKS",
			message: "checks 不能为空:至少给出一条你自己列的检查项(或把它写进 not_checked 并说明原因)",
		});
	}
	// 形状底线的第二出口:check/finding 的 expectation/observed/where 空白没有 advisory 化的语义
	// 可言(它不是"证据弱"是"没说话"),保持拒收由模型补字段。
	const ids = new Set<string>();
	report.checks.forEach((check, index) => {
		const where = `checks[${index}](${check.id})`;
		if (ids.has(check.id)) {
			violations.push({ code: "DUPLICATE_CHECK_ID", message: `checks 里 id "${check.id}" 重复` });
		}
		ids.add(check.id);
		if (check.status !== "NOT_APPLICABLE" && (isBlank(check.expectation) || isBlank(check.observed))) {
			violations.push({
				code: "CHECK_SHAPE",
				message: `${where}: expectation 与 observed 都必填(status=${check.status})`,
			});
		}
		if (isBlank(check.where)) {
			violations.push({ code: "CHECK_SHAPE", message: `${where}: where 必填;没有对应改动写 "no change found"` });
		}
		checkCheck(index, check, memoCtx, downgrades);
	});

	checkTargetedTests(report, violations);

	(report.not_checked ?? []).forEach((item, index) => {
		if (isBlank(item.item) || isBlank(item.reason)) {
			violations.push({ code: "NOT_CHECKED_SHAPE", message: `not_checked[${index}]: item 与 reason 都必填` });
		}
	});

	// 豁免面:targeted 失败绑定的 witness finding 是机械要求的 REQUIRED blocker,永不降级
	// (降级会让失败测试从修复轮消失,并让下一次提交撞 TARGETED_FAILURE_UNREPORTED)。
	const targetLinkedCommands = targetedFailureCommands(report);
	const isTargetLinked = (finding: { basis: string; evidence?: { command?: string } }): boolean =>
		finding.basis === "witness" && targetLinkedCommands.has(finding.evidence?.command?.trim() ?? "");

	report.findings.forEach((finding, index) => {
		const where = `findings[${index}](${finding.title.slice(0, 40)})`;
		if (isBlank(finding.expected) || isBlank(finding.observed)) {
			violations.push({
				code: "FINDING_SHAPE",
				message: `${where}: expected 与 observed 都必填;写不出对照的只能进 notes`,
			});
		}
		if (finding.basis === "authority") {
			if (downgradeEvidence(`${where}.evidence`, finding.evidence, memoCtx, downgrades) === "reasoning") {
				finding.basis = "reasoning";
			}
		}
		if (finding.basis === "witness") {
			if (isTargetLinked(finding)) {
				// REQUIRED blocker:永不降级;且必须形状完整——它承担修复轮触发。
				if (isBlank(finding.evidence.command) || isBlank(finding.evidence.output)) {
					violations.push({
						code: "WITNESS_SHAPE",
						message: `${where}: 失败 targeted 测试绑定的 witness finding 缺 command/真实 output;它不降级(承担修复轮触发),必须补齐后重交`,
					});
				}
			} else if (isBlank(finding.evidence.command) || isBlank(finding.evidence.output)) {
				downgrades.push({
					code: "WITNESS_SHAPE",
					message: `${where}: basis=witness 缺 command/真实 output → 已降级为 basis=reasoning(advisory)`,
				});
				finding.basis = "reasoning";
			}
		}
		// DEEP_REVIEW=on 的 trigger 形状检查不在这里:见 checkTriggerRequirement ——
		// 它必须在 submit-tool 的 witness 复跑降级**之后**执行。
		// NON_DEFECT_CHECKS_REQUIRED:改降级不拒收 —— 它只作用于 basis=reasoning
		// 的条目,classify 恒  进不了修复清单,拒收没有安全收益只多一轮返修;
		// 排查纪律仍在复核员提示词(step 4 "Say why the obvious counter-explanations do not hold")。
		if (finding.basis === "reasoning" && (finding.non_defect_checks?.length ?? 0) < 3) {
			downgrades.push({
				code: "NON_DEFECT_CHECKS_REQUIRED",
				message: `${where}: basis=reasoning 且 non_defect_checks<3(已记为 advisory;修复清单不受影响)`,
			});
		}
	});

	(report.notes ?? []).forEach((note, index) => {
		if (isBlank(note.rationale)) {
			violations.push({ code: "NOTE_SHAPE", message: `notes[${index}]: rationale 必填(后果要可陈述)` });
		}
	});

	// witness 名额只对 findings 计数(check 级 witness 证据本是"顺手捞的旁证",占名额等于
	// 逼模型少列检查;是拒收的主因)。放在降级之后:证据弱化被降级为 reasoning 的项不再
	// 占名额。targeted 失败绑定的 witness finding 不占名额(否则第 3 个失败测试会被
	// LIMIT_WITNESS 逼成"少报失败")。计数器(counters.witnesses)仍两侧都算,它是展示口径。
	const witnesses = report.findings.filter(
		(finding) => finding.basis === "witness" && !targetLinkedCommands.has(finding.evidence.command?.trim() ?? ""),
	).length;
	if (witnesses > WITNESS_MAX) {
		violations.push({ code: "LIMIT_WITNESS", message: `witness 上限 ${WITNESS_MAX}(findings;targeted 绑定不占)` });
	}

	return { violations, downgrades, report, reportBytes };
}

export function formatViolations(violations: readonly Violation[]): string {
	return violations.map((violation) => `- [${violation.code}] ${violation.message}`).join("\n");
}

/** DEEP_REVIEW trigger 形状检查(修正调用时序)。
 *
 *  必须由 submit-tool 在 witness 复跑降级**之后**调用,不能在 validateReport 里做:
 *  verifyWitnesses 会把对不上账的非 REQUIRED witness 降为 reasoning(advisory),那类项不再要求
 *  trigger;若在纯函数段先按 witness 拒收,被复跑降级的项会白烧一次 repair attempt,极端情况下
 *  attempts 用尽 → 整份报告 salvage(全部 findings 降 ,真  陪葬)。
 *
 *  basis 判据是**当前**值(复跑已应用),失败 targeted 绑定的 REQUIRED blocker 保持 witness 且
 *  不能降级,文案不给"降为 reasoning"这条会复活 TARGETED_FAILURE_UNREPORTED 的误导出路。 */
export function checkTriggerRequirement(report: AuditReport): Violation[] {
	const violations: Violation[] = [];
	const targetCommands = targetedFailureCommands(report);
	report.findings.forEach((finding, index) => {
		if (finding.basis !== "authority" && finding.basis !== "witness") return;
		if (!isBlank(finding.trigger)) return;
		const where = `findings[${index}](${finding.title.slice(0, 40)})`;
		const requiredBlocker = finding.basis === "witness" && targetCommands.has(finding.evidence.command?.trim() ?? "");
		violations.push({
			code: "FINDING_SHAPE",
			message: requiredBlocker
				? `${where}: 失败 targeted 测试绑定的 finding 是 REQUIRED blocker(不能降为 reasoning);必须补 trigger(具体输入/状态 → 错误结果)后重交`
				: `${where}: basis=${finding.basis} 必须写 trigger(具体输入/状态 → 错误结果);写不出场景的降为 reasoning(advisory)或改放 notes`,
		});
	});
	return violations;
}
