/** SubmitReport 工具:报告的**唯一出口**(schema 化,不做散文解析)。
 *
 * 校验分两段:
 * 1. 纯函数段(validate.validateReport)——机械规则;证据弱化不拒收,降级为备注;
 * 2. IO 段(witness 复跑)——basis=witness 的命令必须真跑,输出必须对得上 observed(三档判据)。
 *
 * 拒收底线:身份(run 三元组)、targeted 承接、绑定的 REQUIRED blocker。其余违规在
 * REPAIR_ATTEMPTS 用尽后保底接受(:报告以 salvagedAccept 面貌落地,findings 全 advisory,
 * 永不触发修复轮)。
 */

import { spawnSync } from "node:child_process";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { isTestRunnerCommand, testFailureCount } from "../shared/test-evidence.ts";
import { WITNESS_TIMEOUT_MS } from "./constants.ts";
import {
	type AuditReport,
	coerceSubmitReport,
	isRerunWitnessCheck,
	SubmitReportSchema,
	targetedFailureCommands,
} from "./schema.ts";
import { checkTriggerRequirement, type Downgrade, type ValidationResult, type Violation } from "./validate.ts";

/** 身份类违规码:保底接受也绝不放行(报告描述的不是本次审计,采纳会误导主 agent)。 */
const IDENTITY_CODES = new Set(["RUN_BASE_MISMATCH", "RUN_HEAD_MISMATCH", "RUN_DIGEST_MISMATCH"]);

export interface SubmitState {
	attempts: number;
	report?: AuditReport;
	violations: Violation[];
	witnessChecked: number;
	/** 复跑过的 targeted_tests 命令数(去重后)。 */
	targetedChecked: number;
	/** 本次审计(跨提交累计)被应用的降级注记数(证据弱化→advisory / 截断)。 */
	downgraded: number;
	/** 本次审计(跨提交累计)花在 IO 复跑(targeted+witness,同步 spawnSync)上的墙钟 ms。
	 *  复跑循环阻塞事件循环,硬限定时器只能在循环结束后排期 —— 该字段是"阻塞是否顶穿硬限"的计量口径。 */
	rerunMs: number;
	/** 最后一次提交的规范化报告(接受与否都存;超时无产出的 salvage 保底投递来源)。 */
	lastSubmitted?: AuditReport;
	/** attempts 用尽后的保底接受:报告已落地,但 findings 全 advisory、永不触发修复轮。 */
	salvagedAccept: boolean;
}

export interface SubmitReportToolOptions {
	cwd: string;
	/** 当前审计的 head(缓存键组成;rework 换 head 后须整体换新实例)。 */
	headSha: string;
	validate: (report: AuditReport) => ValidationResult;
	state: SubmitState;
	maxAttempts: number;
	/** DEEP_REVIEW:authority/witness 的提交 finding 必须带 trigger。
	 *  检查放在 witness 复跑降级之后执行(降级为 reasoning 的项不再要求)。 */
	requireTrigger?: boolean;
}

export interface WitnessRun {
	/** 命令真实 stdout+stderr;复跑判据只看它是否含 observed。 */
	output: string;
	/** 命令没跑起来/被杀:只用于诊断与 violation 文案;输出命中仍是唯一通过条件。 */
	problem?: string;
	/** 退出码;spawn 失败/超时/被信号杀死时为 null(targeted_tests 的 outcome 对账用)。 */
	exitCode: number | null;
}

/** witness 复跑 shell 解析: POSIX 家族(bash/zsh/dash/ksh/sh)沿用用户 SHELL(pipefail
 *  前缀在不支持的 shell 上是安全 no-op);其它 shell(如 fish —— pipefail 前缀与 bash 方言
 *  命令串都可能失配)固定回退 bash, 命令本就是 bash 方言, 用 bash 复跑语义更忠实。 */
export function resolveWitnessShell(envValue: string | undefined): string {
	if (envValue && /(?:^|\/)(?:bash|zsh|dash|ksh|sh)(?:\.exe)?$/i.test(envValue)) return envValue;
	return "bash";
}

export function runWitnessCommand(cwd: string, command: string): WitnessRun {
	const shell = resolveWitnessShell(process.env.SHELL);
	const result = spawnSync(shell, ["-lc", `set -o pipefail 2>/dev/null; ${command}`], {
		cwd,
		encoding: "utf-8",
		timeout: WITNESS_TIMEOUT_MS,
		maxBuffer: 8 * 1024 * 1024,
	});
	const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
	// 非零退出码不代表复跑失败:缺陷复现脚本本来就会失败(复跑的通过条件只有
	// "observed 是真实输出子串")。超时/信号同样不单独判死,带进文案即可。
	const code = (result.error as NodeJS.ErrnoException | null)?.code;
	if (result.error && code !== "ETIMEDOUT") return { output, problem: result.error.message, exitCode: null };
	if (result.error) return { output, problem: `timed out after ${WITNESS_TIMEOUT_MS}ms`, exitCode: null };
	if (result.signal) return { output, problem: `killed by ${result.signal}`, exitCode: null };
	return { output, exitCode: result.status ?? null };
}

function normalize(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** 样板行词表 —— 测试输出里几乎恒有的总结行词汇(Tests:/PASS/OK/Ran…/exit code/计时尾)。
 *  命中行全是样板词或 <8 字符时,不构成"observed 来自这条命令"的实质证据(任何测试输出
 *  都能凑出这些行);判定法=剥掉数字后剩余单词全部落在词表内即样板行。 */
const BOILERPLATE_WORDS = new Set([
	"test",
	"tests",
	"suite",
	"suites",
	"unittest",
	"jest",
	"vitest",
	"passed",
	"failed",
	"pass",
	"fail",
	"ok",
	"skip",
	"skipped",
	"error",
	"errors",
	"failure",
	"failures",
	"ran",
	"done",
	"exit",
	"code",
	"success",
	"in",
	"s",
	"ms",
	"sec",
	"secs",
	"seconds",
]);

function isSubstantiveLine(line: string): boolean {
	const trimmed = line.trim();
	if (trimmed.length < 8) return false;
	const words = trimmed
		.replace(/\d+(?:[.,%]\d*)?/g, " ")
		.split(/[^\p{L}]+/u)
		.filter((word) => word.length > 0);
	if (words.length === 0) return false;
	return !words.every((word) => BOILERPLATE_WORDS.has(word.toLowerCase()));
}

/** 复跑缓存键的命令归一(+):只折叠**引号外的空格/制表** ——
 *  引号内的空白可能有语义(`grep "foo bar"` vs `grep "foo  bar"`、多行脚本);引号外的**换行原样
 *  保留**(它 `bash -lc` 下是命令分隔符,与参数空格不同义,不能并入折叠);成对识别 `\<char>`
 *  转义(引号内外都原样保留,避免被冒认的引号边界劈开)。键用途是复跑缓存:误分键的代价只是
 *  多跑一次,误合键会把首条输出喂给语义不同的命令(诚实 witness 误降/伪造变体误验)—— 宁分勿合。 */
export function normalizeCommandKey(command: string): string {
	let out = "";
	let quote: "" | "'" | '"' = "";
	let pendingSpace = false;
	const chars = [...command];
	for (let i = 0; i < chars.length; i++) {
		const ch = chars[i]!;
		if (quote !== "") {
			out += ch;
			if (ch === "\\" && i + 1 < chars.length) {
				out += chars[i + 1]!;
				i++; // 转义对整体保留,\x 或 \" 都不当引号边界
				continue;
			}
			if (ch === quote) quote = "";
			continue;
		}
		if (ch === "\\" && i + 1 < chars.length) {
			if (pendingSpace && out.length > 0) out += " ";
			pendingSpace = false;
			out += ch + chars[i + 1]!;
			i++;
			continue;
		}
		if (ch === '"' || ch === "'") {
			if (pendingSpace && out.length > 0) out += " ";
			pendingSpace = false;
			quote = ch;
			out += ch;
			continue;
		}
		if (ch === "\n" || ch === "\r") {
			pendingSpace = false; // 换行前的空格无意义:丢弃后原样保留换行
			out += ch;
			continue;
		}
		if (/\s/.test(ch)) {
			pendingSpace = true;
			continue;
		}
		if (pendingSpace && out.length > 0) out += " ";
		pendingSpace = false;
		out += ch;
	}
	return out.trim();
}

/** 复跑缓存(:同一命令整个审计只真跑一次,跨提交共享;键带 headSha
 *  —— rework 换 head 后是新的 tool 实例=新缓存,旧输出永远喂不到新树)。 */
export interface RunStore {
	/** 取复跑结果:缓存未命中就真跑一次;两个口径各按"本桶用到的去重命令数"计数。 */
	fetch(command: string, bucket: "witness" | "targeted"): WitnessRun;
}

export function createRunStore(
	spawn: (command: string) => WitnessRun,
	state: SubmitState,
	keyOf: (command: string) => string,
): RunStore {
	const runs = new Map<string, WitnessRun>();
	// 按桶各记一份(命令只真跑一次):同一命令既当 targeted 又当 witness 时,两边都要算它 ——
	// 旧实现"计数归首个 fetch 的桶"会让必失败 targeted 的 REQUIRED finding 复跑被记进
	// targetedChecked,`witnesses=` 系统性低估(telemetry 与 digest 的 harness re-ran N 都读它)。
	const counted = { witness: new Set<string>(), targeted: new Set<string>() };
	return {
		fetch(command, bucket) {
			const key = keyOf(command);
			if (!counted[bucket].has(key)) {
				counted[bucket].add(key);
				if (bucket === "witness") state.witnessChecked++;
				else state.targetedChecked++;
			}
			let run = runs.get(key);
			if (!run) {
				run = spawn(command);
				runs.set(key, run);
			}
			return run;
		},
	};
}

interface WitnessEntry {
	label: string;
	command: string;
	observed: string;
	/** 对账不过时的降级落点(basis→reasoning;非 REQUIRED 专属)。 */
	demote: () => void;
}

/** 所有需要复跑的 witness:提交的 findings + check 级 witness(复跑面谓词 schema.isRerunWitnessCheck)。
 *  只验 findings 会让 check 级编造证据未经复跑就升格 / 触发 rework;若把 ALIGNED 从复跑面删掉,
 *  而 ALIGNED 占全部 check 的 95% 以上,等于复跑面近乎清零,观察面造假由此无成本。
 *  LINGCODE_VERIFY2_RERUN_ALIGNED=0 时收窄回修复面(谓词那一份定义)。 */
function witnessEntries(report: AuditReport): WitnessEntry[] {
	const entries: WitnessEntry[] = [];
	report.findings.forEach((finding, index) => {
		if (finding.basis !== "witness") return;
		const command = finding.evidence.command?.trim();
		const observed = finding.evidence.output?.trim();
		if (!command || !observed) return;
		entries.push({
			label: `findings[${index}](${finding.title.slice(0, 40)})`,
			command,
			observed,
			demote: () => {
				finding.basis = "reasoning";
			},
		});
	});
	report.checks.forEach((check, index) => {
		if (check.basis !== "witness") return;
		if (!isRerunWitnessCheck(check.status)) return;
		const command = check.evidence?.command?.trim();
		const observed = check.evidence?.output?.trim();
		if (!command || !observed) return;
		entries.push({
			label: `checks[${index}](${check.id})`,
			command,
			observed,
			demote: () => {
				check.basis = "reasoning";
			},
		});
	});
	return entries;
}

/** 编译器失败数解析(插件内自建;shared/test-evidence 是共用契约,不为单点口径分叉)。
 *  只认三型终端形态,取最大值(多包构建会逐包报):
 *  - rustc: "error: aborting due to N previous errors";
 *  - 通用:  "Found N errors" / "N errors generated"(tsc/swiftc/部分构建脚本);
 *  - 兜底:  出现 "error: could not compile" 或 "could not compile `<pkg>`" 至少计 1。
 *  测试运行器的形态归 shared/testFailureCount;这里只在它解析不出时补位(build 不是 test runner)。 */
export function compileFailureCount(text: string): number | undefined {
	const lines = text.split(/\r?\n/);
	let max: number | undefined;
	for (const line of lines) {
		let match = /aborting due to (\d+) previous errors?/.exec(line);
		if (match) {
			const n = Number(match[1]);
			if (max === undefined || n > max) max = n;
			continue;
		}
		match = /(?:Found|generated) (\d+) errors?/.exec(line);
		if (match) {
			const n = Number(match[1]);
			if (max === undefined || n > max) max = n;
			continue;
		}
		if (/error: could not compile/.test(line)) {
			if (max === undefined) max = 1;
		}
	}
	return max;
}

/** witness 对账判据(三档,任一中即通过):毕业于"归一化逐字子串"单档 ——
 *  计时/计数漂移(`37 passed in 0.29s` vs `37 passed`)会把诚实证据误判,是语义拒收的常见原因。
 *  1. 归一化子串(原判据保留);
 *  2. 按行命中:observed 按行拆分,非空行里 ≥max(1, ⌈行数/2⌉) 出现在真实输出里;
 *  3. 语义对账:测试运行器比失败用例数(shared testFailureCount);编译型命令比编译失败数
 *     (插件内 compileFailureCount)。observed 与真实输出的可解析计数相等即通过。
 *  三档都不中 → 非 REQUIRED 的降级为 reasoning(advisory),REQUIRED 的保持拒收。 */
export function witnessOutputMatches(run: WitnessRun, observed: string, command: string): boolean {
	const observedNorm = normalize(observed);
	if (observedNorm.length > 0 && normalize(run.output).includes(observedNorm)) return true;
	// 档 2:按行命中(抗计时/路径前缀漂移)。命中行里必须至少有一条 substantive
	// (≥8 字符且非纯样板行),否则"编两行+一行 Tests: 0 failed"就能搭便车过闸 —— 样板行
	// 是测试输出里恒有的噪声,只有实质内容行才证明 observed 真来自这条命令的输出。
	const lines = observed
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	if (lines.length > 0) {
		const runNorm = normalize(run.output);
		const hits = lines.filter((line) => runNorm.includes(normalize(line)));
		if (hits.length >= Math.max(1, Math.ceil(lines.length / 2)) && hits.some((line) => isSubstantiveLine(line))) {
			return true;
		}
	}
	// 档 3:失败数语义对账 —— 测试运行器走 shared 解析,其余(go build/cargo check 等)走插件内
	// 编译器解析;两边解析得出的计数相等即认可(命令真跑过、失败规模一致)。
	if (isTestRunnerCommand(command)) {
		const claimed = testFailureCount(observed);
		const real = testFailureCount(run.output);
		if (claimed !== undefined && real !== undefined && claimed === real) return true;
	} else {
		const claimed = compileFailureCount(observed);
		const real = compileFailureCount(run.output);
		if (claimed !== undefined && real !== undefined && claimed === real) return true;
	}
	return false;
}

/** witness 复跑:命令必须真跑(该约束不变),对账判据三档;对不上不再整份拒收 ——
 *  非绑定的降级为 reasoning,绑定的(failed targeted 的 REQUIRED blocker)保持拒收。 */
function verifyWitnesses(
	report: AuditReport,
	store: RunStore,
): {
	violations: Violation[];
	downgrades: Downgrade[];
} {
	const violations: Violation[] = [];
	const downgrades: Downgrade[] = [];
	const targetCommands = targetedFailureCommands(report);
	for (const entry of witnessEntries(report)) {
		const run = store.fetch(entry.command, "witness");
		if (witnessOutputMatches(run, entry.observed, entry.command)) continue;
		if (run.problem) {
			const detail = `(${run.problem})`;
			if (targetCommands.has(entry.command)) {
				violations.push({
					code: "WITNESS_COMMAND_FAILED",
					message: `${entry.label}: 失败 targeted 测试绑定的 witness 命令没有正常跑完${detail};它承担修复轮触发,缩成最小可复现形态后重交`,
				});
				continue;
			}
			downgrades.push({
				code: "WITNESS_COMMAND_FAILED",
				message: `${entry.label}: witness 命令没有正常跑完${detail} → 已降级为 basis=reasoning(advisory)`,
			});
			entry.demote();
			continue;
		}
		if (targetCommands.has(entry.command)) {
			violations.push({
				code: "WITNESS_OUTPUT_MISMATCH",
				message: `${entry.label}: 失败 targeted 测试绑定的 witness observed 三档判据都不中;它承担修复轮触发,把 observed 换成逐字输出片段后重交`,
			});
			continue;
		}
		downgrades.push({
			code: "WITNESS_OUTPUT_MISMATCH",
			message: `${entry.label}: observed 三档判据都不中 → 已降级为 basis=reasoning(advisory)`,
		});
		entry.demote();
	}
	return { violations, downgrades };
}

/** targeted_tests 复跑:outcome 与真实退出码对账(同命令复用复跑缓存,不双跑)。
 *  规则:
 *  - 命令没跑起来(参数错/spawn 失败/超时)→ TARGETED_COMMAND_FAILED;
 *  - 退出码 0 但报 outcome=fail,或退出码非 0 但报 outcome=pass → TARGETED_OUTCOME_MISMATCH
 *    (不一致允许模型自己重跑后改正 —— 判据是退出码这个硬事实,不是散文)。 */
export type WitnessCommandRunner = (command: string) => WitnessRun;

export function verifyTargetedTestsWithRunner(report: AuditReport, store: RunStore): Violation[] {
	const violations: Violation[] = [];
	for (const entry of report.targeted_tests ?? []) {
		const command = entry.command?.trim();
		if (!command) continue;
		const run = store.fetch(command, "targeted");
		if (run.problem) {
			violations.push({
				code: "TARGETED_COMMAND_FAILED",
				message: `targeted_tests(${entry.file.slice(0, 60)}): 命令没有正常跑完(${run.problem});把命令收窄到这个文件的单次运行再填真实结果`,
			});
			continue;
		}
		const exitOk = run.exitCode === 0;
		if (exitOk !== (entry.outcome === "pass")) {
			violations.push({
				code: "TARGETED_OUTCOME_MISMATCH",
				message: `targeted_tests(${entry.file.slice(0, 60)}): 复跑退出码 ${run.exitCode},与 outcome=${entry.outcome} 不符;自己重跑该命令后把 outcome/failed 改成真实值`,
			});
		}
		// pipefail 只能覆盖支持它的 shell。若复跑输出明确给出失败计数,
		// 即使管道末段把退出码洗成 0,也不能让它对账成 outcome=pass。
		const failureCount = testFailureCount(run.output);
		if (entry.outcome === "pass" && failureCount !== undefined && failureCount > 0) {
			violations.push({
				code: "TARGETED_TEXT_FAILURE_MISMATCH",
				message: `targeted_tests(${entry.file.slice(0, 60)}): 复跑输出写 ${failureCount} failed,但 outcome=pass;把 outcome/failed 改成真实结果`,
			});
		}
	}
	return violations;
}

export function createSubmitReportTool(options: SubmitReportToolOptions): ToolDefinition {
	// :复跑缓存随工具实例(=随 AuditSpec dispatch)生存:同一命令跨 attempts 只跑一次;
	// rework 后主 agent 换 head 再派发 → 新实例新缓存,旧输出永远无法喂给新树。
	// 键归一:引号感知 —— 引号外空白折叠(模型复述命令多/少空格仍共享缓存),
	// 引号内空白原样保留(双空格 grep 串/多行脚本是语义差异,不得碰键)。
	const store = createRunStore(
		(command) => runWitnessCommand(options.cwd, command),
		options.state,
		(command) => `${options.headSha}\n${normalizeCommandKey(command)}`,
	);
	return {
		name: "SubmitReport",
		label: "Submit audit report",
		description: [
			"Submit the audit report. This is the ONLY way to deliver the result — a prose answer is not read.",
			"Call it once at the end, with the full schema. Evidence-weakened items no longer reject the report:",
			"the harness downgrades them to advisory. Only identity (run.*), shape blanks and untracked failing",
			"tests still reject; fix exactly those fields and call it again.",
		].join(" "),
		parameters: SubmitReportSchema,
		executionMode: "sequential",
		async execute(_toolCallId, params) {
			//  wire 规范化:裸字符串元素/缺省 schema 字段先收敛成内部报告形,再做校验。
			const report = coerceSubmitReport(params);
			options.state.attempts++;
			options.state.lastSubmitted = report;
			const validation = options.validate(report);
			// 身份违规先弹回:报告描述的不是本次审计(run 三元组对不上),它的命令既无意义(缓存键含
			// headSha,复跑也是对着别的树),又白烧同步复跑墙钟。identity 违规永不被 salvage 接受,
			// 所以这里提前返回不改变任何可达状态,只省掉一次最多十几分钟的 IO。
			const identityViolation = validation.violations.some((violation) => IDENTITY_CODES.has(violation.code));
			const rerunStart = Date.now();
			const targetedViolations = identityViolation ? [] : verifyTargetedTestsWithRunner(validation.report, store);
			const witnessVerdict = identityViolation
				? { violations: [], downgrades: [] }
				: verifyWitnesses(validation.report, store);
			// 身份违规早退时一条命令都没跑, 不把校验本身的墙钟算进复跑耗时。
			if (!identityViolation) options.state.rerunMs += Date.now() - rerunStart;
			// trigger 强校验必须在 witness 复跑降级之后 —— 复跑把非 REQUIRED 的 witness 降为
			// reasoning 后,那些项不再是"该写 trigger 的 authority/witness",不该拒收。
			const triggerViolations =
				options.requireTrigger && !identityViolation ? checkTriggerRequirement(validation.report) : [];
			const violationList = [
				...validation.violations,
				...targetedViolations,
				...witnessVerdict.violations,
				...triggerViolations,
			];
			const downgrades = [...validation.downgrades, ...witnessVerdict.downgrades];
			const exhausted = options.state.attempts >= options.maxAttempts;

			if (violationList.length === 0) {
				// :接受的是"截断+降级"后的规范化报告;证据弱化条目按 classify 恒 ,
				// 不进修复清单(fix-list 只收 authority/witness ×),降级无安全代价。
				options.state.report = validation.report;
				options.state.violations = [];
				options.state.downgraded += downgrades.length; // 跨提交累计(telemetry 口径与注释一致)
				const acceptedText = downgrades.length
					? `Report accepted (${downgrades.length} item(s) downgraded/truncated to advisory; exact list: ${downgrades.map((d) => d.code).join(", ")})`
					: "Report accepted.";
				return {
					content: [{ type: "text" as const, text: acceptedText }],
					details: {
						accepted: true,
						attempts: options.state.attempts,
						...(downgrades.length ? { downgrades } : {}),
					},
				};
			}

			options.state.violations = violationList;
			if (exhausted && !identityViolation) {
				//  salvage(attempts 用尽):报告已经降级过还过不了硬校验的,保底接受 ——
				// findings 全部 advisory(salvagedAccept),比把 30 分钟的审计产出整个扔掉好。
				// 身份类违规(run 三元组对不上)除外:那描述的不是本次审计。
				options.state.report = validation.report;
				options.state.salvagedAccept = true;
				options.state.downgraded += downgrades.length;
				const list = violationList.map((v) => `- [${v.code}] ${v.message}`).join("\n");
				return {
					content: [
						{
							type: "text" as const,
							text: `Repair attempts exhausted. Salvaged: the report is accepted, but every finding is marked advisory (never a fix round). Remaining hard violations, for the record:\n${list}`,
						},
					],
					details: { accepted: true, salvaged: true, attempts: options.state.attempts, violations: violationList },
					isError: true,
				};
			}
			const list = violationList.map((v) => `- [${v.code}] ${v.message}`).join("\n");
			const tail = exhausted
				? "\n\nRepair attempts exhausted. Submit the most honest report you can; unfixable items should be marked UNRESOLVED (decisions) or omitted (findings)."
				: "\n\nFix exactly these fields and call SubmitReport again.";
			return {
				content: [{ type: "text" as const, text: `Report rejected:\n${list}${tail}` }],
				details: { accepted: false, attempts: options.state.attempts, violations: violationList },
				isError: true,
			};
		},
	};
}
