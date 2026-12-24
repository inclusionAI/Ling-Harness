/** verification-v2 常量与 env 解析(自带,不依赖旧版插件)。 */

import { envFlagEnabled } from "../shared/env-flag.ts";

export const LOG_PREFIX = "[verification-v2]";

/** 布尔开关解析已收敛到 shared/env-flag.ts(经 core 的唯一词表);保留导出点。 */
export { envFlagEnabled };

export function parsePositiveIntEnv(envName: string, fallback: number): number {
	const parsed = Number.parseInt(process.env[envName] ?? "", 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** 允许 0 的整数 env(如 REWORK_CAP=0 = 纯 advisory)。 */
export function parseNonNegativeIntEnv(envName: string, fallback: number): number {
	const parsed = Number.parseInt(process.env[envName] ?? "", 10);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/** 0..1 之间的比例 env;越界或不可解析 → fallback,0 = 关闭(调用方判)。 */
export function parseRatioEnv(envName: string, fallback: number): number {
	const parsed = Number.parseFloat(process.env[envName] ?? "");
	if (!Number.isFinite(parsed) || parsed < 0 || parsed >= 1) return fallback;
	return parsed;
}

/** 硬超时兜底(ms)。默认 45min;它是兜底不是预算目标。 */
export const HARD_TIMEOUT_MS = parsePositiveIntEnv("LINGCODE_VERIFY2_TIMEOUT_MS", 45 * 60 * 1000);
/** 软截止(收口)比例:硬超时前该比例处 steer"完成在跑探针、禁开新探针"(0 = 关)。默认 2/3。 */
export const SOFT_TIMEOUT_RATIO = parseRatioEnv("LINGCODE_VERIFY2_SOFT_RATIO", 2 / 3);
// 单次审计的软截止时刻由 HARD_TIMEOUT_MS×ratio 推导,单一来源在 index 的 effSoftMs 计算
// 与 loaded 日志 ratio 口径,避免另一处绝对值漂移。

/** 深度审查开关(单开关控制)。开启后启用:
 *  提示词四块(角度清单 / 驳倒判据+recall 偏置 / 语义去重 / 条件式 sweep)、运行面证据段、
 *  finding trigger 强校验;关闭时保持默认提示词与 wire schema。
 *  注意:这是**一个**开关驱动多个消费点——schema 的 trigger 字段、buildAuditorSystemPrompt、
 *  renderPack、classify 透传、submit-tool 的 checkTriggerRequirement;拆分子开关需逐处接线,
 *  不是改一行。 */
export const DEEP_REVIEW = envFlagEnabled("LINGCODE_VERIFY2_DEEP_REVIEW", false);
/** 低于该改动文件数不派发(0 = 没有改动可审)。 */
export const MIN_CHANGED_FILES = parsePositiveIntEnv("LINGCODE_VERIFY2_MIN_FILES", 1);
/** 请求原文进材料的上限(字符);超出截断并注明。 */
export const TASK_TEXT_MAX_CHARS = parsePositiveIntEnv("LINGCODE_VERIFY2_TASK_MAX_CHARS", 12000);
/** 修复轮数(0 = 纯 advisory,只报告不续灌)。 */
export const REWORK_CAP = parseNonNegativeIntEnv("LINGCODE_VERIFY2_REWORK_CAP", 1);
/** schema 违规返修次数。 */
export const REPAIR_ATTEMPTS = parsePositiveIntEnv("LINGCODE_VERIFY2_REPAIR_ATTEMPTS", 2);
/** witness 上限(每次审计)。 */
export const WITNESS_MAX = parsePositiveIntEnv("LINGCODE_VERIFY2_WITNESS_MAX", 2);
/** 单条 witness 命令的超时(ms)。 */
export const WITNESS_TIMEOUT_MS = parsePositiveIntEnv("LINGCODE_VERIFY2_WITNESS_TIMEOUT_MS", 60_000);
/** 是否复跑 ALIGNED check 的 witness。只复跑修复面会大幅缩小复跑面,
 *  观察面造假由此无成本;故默认复跑。env=0 时只留修复面,便于对照。 */
export const RERUN_ALIGNED_WITNESS = envFlagEnabled("LINGCODE_VERIFY2_RERUN_ALIGNED", true);
// 报告体量闸已删除:渲染层已有截断(renderDigest 逐字段字符截断+列表 cap)+
// RESULT_TEXT_CAP 三层兜底,体积闸与它重复。报告字节数经 AuditCounters.reportBytes 计量。
/** 并发审计上限。 */
export const MAX_CONCURRENT = parsePositiveIntEnv("LINGCODE_VERIFY2_MAX_CONCURRENT", 2);
/** 子会话轮数上限(由 harness 自己 enforce:core 的 shouldStopAfterTurn 不可靠)。
 *  默认 100(targeted tests + witness 复跑加大了审计运行篇幅,30 轮不够用)。 */
export const MAX_TURNS = parsePositiveIntEnv("LINGCODE_VERIFY2_MAX_TURNS", 100);
/** 到这个轮数就 steer 一次"必须提交"(义务措辞):否则复核者可能一路读下去直到撞轮数上限、
 *  一份报告都不交。75% 轮数太早(把审查掐在 3/4 处),回到 MAX_TURNS-6;
 *  该提醒仍是不打断进行中工具的下一轮注入。 */
export const SUBMIT_STEER_AT_TURNS = Math.max(1, MAX_TURNS - 6);
/** blocked 时回传给主 agent 的半成品文本上限。 */
export const PARTIAL_EXCERPT_CHARS = parsePositiveIntEnv("LINGCODE_VERIFY2_PARTIAL_CHARS", 1200);
/** 任务注册表上限(终态任务可淘汰)。 */
export const MAX_REGISTRY_ENTRIES = 100;

/** 报告各段上限:三个观察类列表各设独立上限 —— 打包成共享总额时的收缩无法归因到具体段,
 *  拆开才能逐段观察。豁免载体(测试跑不了的合法说明)永不截断,前 WAIVER_PIN_MAX 条
 *  钉住且仍计入本上限(validate)。 */
export const CHECKS_MAX = parsePositiveIntEnv("LINGCODE_VERIFY2_CHECKS_MAX", 20);
export const NOT_CHECKED_MAX = parsePositiveIntEnv("LINGCODE_VERIFY2_NOT_CHECKED_MAX", 8);
/** 豁免载体钉住条数上限(validate.truncateNotChecked 消费;schema 描述同源插值,防"前 2 条"硬编码漂移)。
 *  实际钉住数取 min(本值, NOT_CHECKED_MAX):配置上限低于本值时钉住不越上限(截断不变量优先)。 */
export const WAIVER_PIN_MAX = 2;
export const FINDINGS_MAX = 6;
export const P0P1_MAX = 3;
/** targeted_tests 上限(每次审计报告里最多记录多少个定位到的 feature 测试文件)。
 *  单文件运行器即可定位 feature 测试,而整仓跑一次的开销与一次审计本身同量级,
 *  优先让复核者先交出一版可接受的报告。 */
export const TARGETED_TESTS_MAX = parsePositiveIntEnv("LINGCODE_VERIFY2_TARGETED_MAX", 3);
export const NOTES_MAX = 4;
/** reading 各列表上限(原为 schema 层 maxItems; 挪 validate 统一截断,超限不再整份拒收)。 */
export const DELIVERABLES_MAX = 12;
export const CONSTRAINTS_MAX = 24;
export const PROCESS_MAX = 8;

/** 单 user run 的审计总墙钟预算(总 cap,ms),取代"派发次数 cap"。
 *  按墙钟计后,新 head 只要预算没烧完就能审,重同一棵树同样消耗预算
 *  (同 head 复读仍被单次硬限 + 总预算双层夹住)。
 *  默认 2×HARD(5400s);判据在派发前:最后一次派发可能在 spent 刚过闸后再跑满,故最坏总烧
 *  = 预算 + 单次硬限 = 8100s。 */
export const AUDIT_BUDGET_MS = parsePositiveIntEnv("LINGCODE_VERIFY2_AUDIT_BUDGET_MS", 2 * HARD_TIMEOUT_MS);

/** 回传给主 agent 的最终文本上限(防长报告撑爆主上下文)。 */
export const RESULT_TEXT_CAP = 100 * 1024;

/** 子会话工具白名单(内置)。SubmitReport 是 customTools,必须同时列进 tools 才启用。 */
export const CHILD_BUILTIN_TOOL_NAMES = ["Read", "Bash"];
export const SUBMIT_TOOL_NAME = "SubmitReport";

/** 审计产物临时目录名(挂在 os.tmpdir() 下)。 */
export const REPORT_DIR_NAME = "lingcode-verify2";
