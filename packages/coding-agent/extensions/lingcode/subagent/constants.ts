/** Subagent 共享常量与 env 解析(被 agents/session/tasks/prompts/index 引用,本模块零内部依赖)。 */

export const LOG_PREFIX = "[subagent]";
/** 单层兜底: 子会话插件已被 noExtensions 挡掉,这里防未来 loader 变更导致套娃。 */
export const MAX_SUBAGENT_DEPTH = 1;
/** 子代理最终文本回传上限,防长任务撑爆主上下文(中间 transcript 不回传)。 */
export const RESULT_TEXT_CAP = 100 * 1024;
export const COLLAPSED_ITEM_COUNT = 10;
/** 子会话可用的内置工具全集(与 sdk.ts createAllToolDefinitions 对齐)。 */
export const BUILTIN_TOOL_NAMES = ["Read", "Bash", "Edit", "Write"];
/** 只读工具集(禁 edit/write,供 Explore 用;写操作仍靠提示词约束 bash)。verification 角色已随 v1 验证栈移除。 */
export const READONLY_TOOL_NAMES = ["Read", "Bash"];
/** core 仍存在但 subagent 故意不提供的工具(bash 可替代,漂移报警时排除)。 */
export const EXCLUDED_BUILTIN_TOOL_NAMES = ["grep", "find", "ls"];

export function parsePositiveIntEnv(envName: string, fallback: number): number {
	const parsed = Number.parseInt(process.env[envName] ?? "", 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** 0..1 之间的比例 env;越界或不可解析 → fallback,0 = 关闭(调用方判)。 */
export function parseRatioEnv(envName: string, fallback: number): number {
	const parsed = Number.parseFloat(process.env[envName] ?? "");
	if (!Number.isFinite(parsed) || parsed < 0 || parsed >= 1) return fallback;
	return parsed;
}

/** 默认轮数上限: agent 定义未写 maxTurns 时兜底。
 * 这是死循环护栏,不是"合理任务长度"。
 * headless 无 ESC,必须有上限,否则子代理死循环无限期阻塞主会话。 */
export const DEFAULT_MAX_TURNS = parsePositiveIntEnv("LINGCODE_SUBAGENT_MAX_TURNS", 200);
/** 单个任务总时长兜底(ms): 同步/后台都生效,超时 abort 子会话。 */
export const RUN_TIMEOUT_MS = parsePositiveIntEnv("LINGCODE_SUBAGENT_TIMEOUT_MS", 30 * 60 * 1000);
/** 软截止比例(通用能力,与角色无关): 硬超时前先要一份"半成品但可用"的回答。
 *  硬 abort 会让子代理 100% 的工作作废(大量子代理会跑到硬超时,停在
 *  "还在做"阶段、一条报告都没落地),而"预算快用完了,请现在收尾"是任何委派任务都成立的
 *  纪律 —— 故放在基座而非 verification 侧。0 = 关闭(只留硬超时)。 */
export const SOFT_TIMEOUT_RATIO = parseRatioEnv("LINGCODE_SUBAGENT_SOFT_TIMEOUT_RATIO", 0.6);
/** 软截止时刻(ms);比例为 0 时 undefined = 不装软截止定时器。 */
export const SOFT_TIMEOUT_MS = SOFT_TIMEOUT_RATIO > 0 ? Math.floor(RUN_TIMEOUT_MS * SOFT_TIMEOUT_RATIO) : undefined;
/** 注册表上限: 超出时淘汰最老的终态任务(运行中永不淘汰)。 */
export const MAX_REGISTRY_ENTRIES = 200;
/** 会话目录里 <taskId>.output 的保留天数(这些文件没有其他清理方——注册表淘汰只删
 *  内存项、会话删除只删 session jsonl,共享目录里无限累积;reconstruct 时按 mtime 清扫
 *  超期文件,仍被本会话注册表引用的不清)。0 = 关闭清扫。过于陈旧的欠送通知会因此退化为
 *  MessageAgent 路径(终态全量在 subagentTaskOutcome entry 里,不丢)。 */
const parsedOutputTtl = Number.parseInt(process.env.LINGCODE_SUBAGENT_OUTPUT_TTL_DAYS ?? "", 10);
export const OUTPUT_FILE_TTL_DAYS =
	Number.isFinite(parsedOutputTtl) && parsedOutputTtl >= 0 && parsedOutputTtl <= 3650 ? parsedOutputTtl : 30;
/** 通知内 result 预览上限(指针化,配合 <output_file> 全文按需 Read)。 */
export const RESULT_PREVIEW_CAP = 512;
/** 合并通知单条的批上限: 任意注入点一次只投一条 CustomMessage(多任务=多 text part),
 *  16K 字符/32 任务先到先停,余量下一注入点接力(turn_end 每轮都可触发,链必然收敛)。
 *  单位是 UTF-16 code unit(实现按 .length 计数,CJK 主场实际字节载荷可达
 *  标注的 3 倍——按字符语义截留);首任务无条件入批保收敛,见 deliverNotifications。 */
export const NOTIFY_BATCH_MAX_CHARS = 16 * 1024;
export const NOTIFY_BATCH_MAX_TASKS = 32;
/** 并发软上限: 同一时刻 running 状态的任务数。软限——同一并行批次里的多个同步 Agent
 * 调用在检查时可能都看到未超限而同时放行,瞬时超限可接受,不值得为此上锁(有调度层的实现
 * 可用硬限;这里是 in-process 工具调用,没有调度层)。 */
export const MAX_CONCURRENT_TASKS = parsePositiveIntEnv("LINGCODE_SUBAGENT_MAX_CONCURRENT", 3);
