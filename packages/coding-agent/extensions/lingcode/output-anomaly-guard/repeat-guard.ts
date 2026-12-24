// LingCode 重复行为守卫(repeat-guard) —— 检测同一命令/同一只读调用的跨轮重复, 在提醒无效后升级为阻断。
// 与本插件主链(output_check: 单条 assistant 消息的格式退化净化/重试)正交: 这里是跨轮工作风格守卫 ——
// 主 agent 重复发送相同的 bash 命令且输出无变化, 提醒"接受现有输出/改变做法"。
// 不阻断、不重采、不净化, 只 sendMessage steer(triggerTurn) + 埋点; 文案统一 <system-reminder> 包裹。
// 送达口径(修正, 曾用 followUp): agent-loop 的内层循环只在"本轮无 toolCall"时才 drain
// follow-up 队列(agent-loop.ts:264), 模型持续吐 toolCall 的重复场景下提示永不送达 —— 与守卫目标场景
// 正好互斥。steer 在内层循环每个 turn 边界 drain(agent-loop.ts:260), 于当前 tool batch 结果入 context
// 之后、下一次 LLM 调用之前注入; 模型若恰好停止吐 toolCall, steer 也会让内层循环多跑一轮把它送达。
// 语义上 steer 不打断任何工具执行(只是注入点提前), 与"不阻断"原则一致。
//
// 硬闸(与提醒正交): 提醒送达后行为仍可能无变化, 同命令一直重跑
// 直到把预算烧尽。故补"第 blockAt 次重复调用在
// tool_call 处 block"(前 blockAt-1 次结果归一后一致才计), 让这条命令执行不了; 同命令被 block 达
// blockMax 次 → block + terminate 终止 run(block 只省执行不省 LLM 轮次, 熔断才真止血)。terminate 是
// "整批结果一致"语义(agent-loop shouldTerminateToolBatch), 混批时不生效 → 第 2 次熔断档升级为 ctx.abort()
// 真停, 文案也分两档(首次只承诺"再发将停止", 升级后才声明"正在停止")。成功的 Edit/Write = 有进展 →
// 清空 block 计数并重启该命令的段状态与指纹窗口(只清窗口会让 streakUniform 被 prevFp=undefined 永久
// 置 false, rule-a 在编辑后再也不 fire)。判定只看归一后输出(见 outputFingerprint: 易变片段归一 + 全量
// 定长摘要; 逐字节比对会让带时间戳的输出永不命中, 因此需要易变片段归一)。
// block 不产生工作区副作用(不执行), 也不回滚已执行轮次; 硬闸是**临时兜底** —— 若模型不再出现
// 这种重复退化, 整段可直接删除(env LINGCODE_REPEAT_GUARD_BLOCK_AT=0 可临时一行关)。
// 阈值 env: LINGCODE_REPEAT_GUARD_BLOCK_AT(默认 4; 0=关闭硬闸; 1 视为非法并告警回落 —— 等价关掉全部 Bash) /
// LINGCODE_REPEAT_GUARD_BLOCK_MAX(默认 8)。
// 默认取 4(而非 3)的理由: 保留"提醒先有一次机会"的层次(rule-a 在第 3 次执行时仍会送达), 同时降低误伤面。
//
// 触发四档(输出维度防误伤: 输出一致才计零信息重复; 输出在变的迭代不算):
//  rule-a 连段: 去空白归一后同一命令在当前段内计入执行 ≥3 次(白名单透明穿插, 见下), 且段内输出一致 → 轻提醒
//  rule-b 全篇: 去白名单后同命令全 run ≥8 次, 且最近 3 次输出一致 → 提醒(语气重一档)
//  rule-c 升级: 同命令全 run ≥32 / ≥128 两档阶梯, 且最近 3 次输出
//    一致 → 升级提醒。动机: a/b 受 run 软上限(maxInjects=4)约束, 4 次常在 run 早期烧尽, 之后数百次
//    重复全程静音。rule-c 走独立预算
//    (maxEscalations, 默认 2/run), 不占也不受 maxInjects。文案暂复用 rule-b(行动约束型升级文案
//    决定本轮不做); 阶梯按"已跨过的阈值数"推进, 多档同时跨过(tailUniform 晚成立)时只发
//    最深档 —— 不连档连发, 也不把最高档静默吞掉。
//  rule-timeout: run 级执行超时 ≥2 次 → 提醒改跑法
//    —— 超时命令多为变参/升级链形态(全等 key 计不住, 15 次超时 15 种命令), 故 run 级一次计数
//    不问命令; 白名单不豁免: git 查询高频合法, 但任何命令跑满整条默认超时都在烧墙钟(本分支默认 600s
//    —— 同一条命令反复跑满默认超时, 数分钟就能吃掉整段预算的一大块)。
// 白名单(重复计数豁免): git status/log/diff/add/commit(状态提交属合法高频)。语义是**透明** ——
// 不计数, 也不断段(白名单命令穿插其间时 rule-a 仍按第 3 次计入执行提醒)。因此 rule-a 文案只说
// "run N times in the current streak"(N 是段内 consecutive), 既不说 "in a row"(不为相邻), 也不说裸
// "N times"(会被模型按 run 总数对账)。check_budget 等
// 注册工具不走 bash 事件, 天然不进本守卫。
// 降噪: rule-a 每段至多 fire 一次、每命令至多 2 段; rule-b 每命令至多 1 次;
//  rule-c 每命令按阶梯各一档(多档同时跨过只发最深档); rule-timeout 每 run 一次;
//  run 级 a/b/timeout 注入软上限(默认 4)、rule-c 独立预算(默认 2); 硬闸每命令 blockMax 次后熔断。
//  参数化重复(同模板不同参数)已落地, 见下。
//
//  参数化重复归一: 计数 key 由"具体命令"升级为
// "模板命令" —— normalizeCommand 之后过 templateizeCommand 把易变数字段折成 "#"(token 级、白名单式):
//   引号起头的 token 不折(字符串字面量承载真实差异); 重定向(2>&1 类)不折(常量, 折了只是模板噪声);
//   含非数字字符的 token 折所有 \d+ → "#"(/tmp/build116.go→/tmp/build#.go、head -50→head -#);
//   纯数字 token 仅当紧跟选项形 token(^-{1,2}[A-Za-z][A-Za-z0-9-]*$)或 sleep 时折(head -n 50、sleep 5),
//   位置参数不折(./migrate.sh 4)。无易变 token 时 templateKey === 具体命令 → 与旧行为逐字节相同。
//   模板 key 只做内部计数, 从不展示: 文案/JSON payload 一律回显**具体**调用(避免"同一命令"与可见证据不符)。
//
//  只读同参重复: 计数面从"仅 Bash"
// 扩到只读工具白名单(Read/grep/find/ls), key = 工具 + 白名单实参归一(Read 认 path/filePath/file 别名;
// 不补 offset/limit 默认值)。Edit/Write 永不阻断(仍是唯一"进展"信号)。段(streak)判定按轴分桶
// (bash/readonly), 避免 Bash↔Read 交替把两边 rule-a 都打断; Bash-only 会话行为与旧版一致。
//
// 结构化阻断 + 二次提醒: block/fuse 的 reason 改为 JSON(error=DUPLICATE_CALL_BLOCKED,
// tool/match/args/count/blocked_times/instruction); 同一 key 第 2 次被 block 时注入一条 custom 反思提醒
// (steer, customType=repeatGuard:blocked-repeat-reflect, 每 key 一次 + run 级 MAX_REFLECTS=2)。
// 文案出口原则: 所有模型可见文案只给"反思 + 换做法继续任务"出口, 不写 report the blocker / stop
// 这类祈使(唯一例外: 熔断档"再原样发送本 run 将被终止"的行为事实声明)。
// 系统提示词: 循环控制条款作为 core "# Harness" 段的**最后一条 bullet** 注入
// (REPEAT_GUARD_REMINDER_BULLET); 原 System reminders 声明段废除 —— 它与 Harness 段既有 <system-reminder>
// 条款重复。条款仍由本守卫 before_agent_start 注入, system-prompt.ts 零改动。
//
// 开关: LINGCODE_REPEAT_GUARD=off|0|false 整体关(默认开)。observe: LINGCODE_REPEAT_GUARD_OBSERVE=1
// 只埋点不注入(只记录不干预的误报分析, 与主链 LINGCODE_OUTPUT_ANOMALY_OBSERVE 同范式)。
// rule-c 阈值 env: LINGCODE_REPEAT_GUARD_ESCALATE_AT="32,128"(空串/全空白=有意关档; 默认 32,128;
// 非空但解析后无有效档位 → 关档并告警); 独立预算 env: LINGCODE_REPEAT_GUARD_MAX_ESCALATIONS(默认 2)。
// 埋点: fire 行区分 rule=a|b|c|timeout; 注入消息在 turn 边界真正进入 context 时补
// delivered 行(message_start 事件, role=custom + repeatGuard: 前缀)——只看 fire 无法区分"fire 了没送达"。
// 阈值 env: LINGCODE_REPEAT_GUARD_CONSEC(3)/LINGCODE_REPEAT_GUARD_COUNT(8)/LINGCODE_REPEAT_GUARD_MAX(4)/
// LINGCODE_REPEAT_GUARD_TIMEOUT_AT(2): 严格正整数, 非法值回落默认并装载告警; 空串=有意用默认。
// env: LINGCODE_REPEAT_GUARD_TEMPLATE=off|0|false 关模板折叠(退回具体命令) /
// LINGCODE_REPEAT_GUARD_READONLY=off|0|false 关只读计数 / LINGCODE_REPEAT_GUARD_MAX_REFLECTS(默认 2, 0=关)。
// 事件口径与 isBashTool 同款(toolName 大小写不敏感),
// 刻意自持小函数、不跨插件 import —— 本目录插件少侵入原则(单 mount 调用是唯一触点)。

import { type ExtensionAPI, logExtensionTelemetry, logRawStderrLine } from "@earendil-works/pi-coding-agent";

// ── 纯函数(可单测) ────────────────────────────────────────────────────────────

/** bash 工具名大小写不敏感。 */
export function isBashToolName(toolName: unknown): boolean {
	return typeof toolName === "string" && toolName.toLowerCase() === "bash";
}

/** 写工具判定(硬闸的"进展"信号): Edit/Write 成功落盘 = 工作区变了, 重复清零。 */
export function isProgressToolName(toolName: unknown): boolean {
	if (typeof toolName !== "string") return false;
	const name = toolName.toLowerCase();
	return name === "edit" || name === "write";
}

/** 命令去空白归一(\s+ → 单空格 + trim), 重复判定 key(口径: 去空白后同一命令串)。 */
export function normalizeCommand(cmd: string): string {
	return cmd.replace(/\s+/g, " ").trim();
}

const GIT_WHITELIST_SEGMENT_RE = /^git\s+(?:status|log|diff|add|commit)\b/;
const CMD_SPLIT_RE = /\|\||&&|\||;|\n/;

/** 白名单判定: 命令按 shell 分隔拆段后**每一段**都是 git 状态/提交类(或空)才豁免。 */
export function isWhitelistedCommand(normCmd: string): boolean {
	if (!normCmd) return false;
	return normCmd.split(CMD_SPLIT_RE).every((seg) => {
		const s = seg.trim();
		return s === "" || GIT_WHITELIST_SEGMENT_RE.test(s);
	});
}

// ── 参数化重复归一 ───────────────────────────────────────────

/** 选项形 token(选项名以字母起头): `-n` / `--limit` / `--max-count`。 */
const OPTION_TOKEN_RE = /^-{1,2}[A-Za-z][A-Za-z0-9-]*$/;
/** 重定向 token(可带尾随 shell 分隔符): `2>&1` / `2>&1;` / `2>` / `&>`。常量, 折了只制造模板噪声。 */
const REDIRECT_TOKEN_RE = /^[0-9]*>{1,2}&?[0-9]*[;|&]*$|^&>{1,2}$/;
/** 纯数字 token(位置参数与"选项值"共用形态, 靠前一 token 区分)。 */
const PURE_NUMBER_TOKEN_RE = /^\d+$/;
const HAS_DIGIT_RE = /\d/;
const DIGIT_RUN_RE = /\d+/g;
/** 裸命令名 + 纯数字实参 = 数值参数(需折叠的变参形态): sleep 5。其余裸命令的数字位置参数不折。 */
const NUMERIC_ARG_BARE_COMMANDS = new Set(["sleep"]);

/** 引号起头的 token 视为字符串字面量(内部的数字承载真实差异, 不折)。 */
function isQuotedToken(token: string): boolean {
	const head = token[0];
	return head === "'" || head === '"' || head === "`";
}

/**
 * 命令模板化(纯函数): 把易变数字段折成 `#`, 得到参数化重复的计数 key。
 * 只做确定的 token 级替换, 不做模糊匹配 —— 误判代价是"拒绝执行"(硬闸), 必须保守:
 *  - 引号起头的 token 不折(sed -n '10,20p' / python -c "print(x[3])");
 *  - 重定向 token 不折(2>&1);
 *  - 含非数字字符的 token 折所有数字段(/tmp/build116.go → /tmp/build#.go, head -50 → head -#);
 *  - 纯数字 token 仅当紧跟选项形 token 或 sleep 时折(head -n 50 / sleep 5), 位置参数不折(./migrate.sh 4)。
 * 无易变 token 时返回值 === 入参 → 调用方按"具体命令"计数, 行为与旧版逐字节相同。
 */
export function templateizeCommand(normCmd: string): string {
	if (!normCmd) return normCmd;
	const tokens = normCmd.split(" ");
	const out: string[] = new Array<string>(tokens.length);
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (isQuotedToken(token) || REDIRECT_TOKEN_RE.test(token) || !HAS_DIGIT_RE.test(token)) {
			out[i] = token;
			continue;
		}
		if (PURE_NUMBER_TOKEN_RE.test(token)) {
			const prev = i > 0 ? tokens[i - 1] : "";
			out[i] = OPTION_TOKEN_RE.test(prev) || NUMERIC_ARG_BARE_COMMANDS.has(prev) ? "#" : token;
			continue;
		}
		out[i] = token.replace(DIGIT_RUN_RE, "#");
	}
	return out.join(" ");
}

// ── 计数 key(统一形态) ──────────────────────────────────────────────

/** 计数轴: Bash 与只读工具共用一套阶梯, 段(streak)判定按轴分桶。 */
export type RepeatAxis = "bash" | "readonly";
/** 文案/payload 的命中档: 具体命令 / 同模板不同参数 / 只读同参。 */
export type RepeatMatch = "exact" | "template" | "readonly";

/** 一次可计数的工具调用(统一形态)。 */
export interface RepeatCall {
	axis: RepeatAxis;
	/** 展示用工具名(Bash / Read / grep / find / ls)。 */
	tool: string;
	/** 计数 key: bash 轴 = 模板化命令; 只读轴 = 工具 + 归一实参。 */
	key: string;
	/** 最近一次具体调用的展示(截 80; 不含模板占位符)。 */
	display: string;
	/** JSON payload 的实参回显(白名单裁剪 + 截 300)。 */
	args: Record<string, unknown>;
	/** 命中档: 折叠发生 = template; 只读工具 = readonly; 否则 exact。 */
	match: RepeatMatch;
}

/** 只读工具 → 参与计数 key 的实参白名单。必须覆盖 schema 全量, 否则未知 key 会造成
 *  tool_call(校验后实参) 与 tool_execution_start(原始实参) 两侧 key 不一致 → 硬闸永不命中。
 *  不在此表的工具一律不计数(显式列举, 不做"猜只读")。 */
const READONLY_TOOL_ARGS: Record<string, readonly string[]> = {
	read: ["file_path", "offset", "limit"],
	grep: ["pattern", "path", "glob", "ignoreCase", "literal", "context", "limit"],
	find: ["pattern", "path", "limit"],
	ls: ["path", "limit"],
};

/** 只读工具的展示名(小写 key → 模型可见名)。 */
const READONLY_TOOL_LABELS: Record<string, string> = {
	read: "Read",
	grep: "grep",
	find: "find",
	ls: "ls",
};

/** Read 的 file_path 别名(与 core tools/path-utils.FILE_PATH_ALIASES 同序; 本插件自持小函数, 不跨目录 import)。 */
const FILE_PATH_ALIASES = ["file_path", "filePath", "file", "path"] as const;

const DISPLAY_MAX = 80;
const ARGS_TEXT_MAX = 300;

/** 展示/payload 文本截断(超长才加省略号; 模块私有, 与 subagent/tasks.ts 的同名函数无关)。 */
function truncateText(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function pickString(args: Record<string, unknown>, key: string): string | undefined {
	const value = args[key];
	return typeof value === "string" ? value : undefined;
}

/** Read 的路径实参(别名归一; 只取第一个字符串值, 与 core normalizeFilePathArg 同口径)。 */
function pickFilePathArg(args: Record<string, unknown>): string | undefined {
	for (const key of FILE_PATH_ALIASES) {
		const value = args[key];
		if (typeof value === "string") return value;
	}
	return undefined;
}

/**
 * 构造计数调用(纯函数)。两侧事件口径不同(tool_call 的 input 是校验后实参,
 * tool_execution_start 的 args 是原始实参), 故这里用白名单 + 别名归一 + 剔 undefined 保证同一调用
 * 在两个事件上算出同一个 key。返回 null = 不计数(非白名单工具 / 非法实参 / git 白名单命令)。
 * `templating=false` 关闭模板折叠(回滚开关); `readonly=false` 关闭只读计数(回滚开关)。
 */
export function buildRepeatCall(
	toolName: unknown,
	input: unknown,
	options: { templating?: boolean; readonly?: boolean } = {},
): RepeatCall | null {
	const templating = options.templating ?? true;
	const readonlyEnabled = options.readonly ?? true;
	if (isBashToolName(toolName)) {
		const command = pickString((input ?? {}) as Record<string, unknown>, "command");
		if (command === undefined) return null;
		const normCmd = normalizeCommand(command);
		if (!normCmd || isWhitelistedCommand(normCmd)) return null;
		const template = templating ? templateizeCommand(normCmd) : normCmd;
		return {
			axis: "bash",
			tool: "Bash",
			key: `bash:${template}`,
			display: truncateText(normCmd, DISPLAY_MAX),
			args: { command: truncateText(normCmd, ARGS_TEXT_MAX) },
			match: template === normCmd ? "exact" : "template",
		};
	}
	if (!readonlyEnabled || typeof toolName !== "string") return null;
	const lower = toolName.toLowerCase();
	const argKeys = READONLY_TOOL_ARGS[lower];
	if (!argKeys) return null;
	const raw = (input ?? {}) as Record<string, unknown>;
	// 别名归一 + 白名单裁剪 + 剔 undefined: 未知 key 不参与 key, 避免原始/校验后实参不一致。
	const picked: Record<string, unknown> = {};
	if (lower === "read") {
		const filePath = pickFilePathArg(raw);
		if (filePath === undefined) return null;
		picked.file_path = filePath;
		for (const key of argKeys) {
			if (key === "file_path") continue;
			const value = raw[key];
			if (value !== undefined) picked[key] = value;
		}
	} else {
		for (const key of argKeys) {
			const value = raw[key];
			if (value !== undefined) picked[key] = value;
		}
	}
	const sortedKeys = Object.keys(picked).sort();
	const canonical = JSON.stringify(sortedKeys.map((key) => [key, picked[key]]));
	// 空实参是合法形态(ls 不带 path / grep 全默认): 文案不能留空反引号, 用占位短语。
	const displayParts = sortedKeys.map((key) => `${key}=${String(picked[key])}`);
	return {
		axis: "readonly",
		tool: READONLY_TOOL_LABELS[lower] ?? toolName,
		key: `readonly:${lower}:${canonical}`,
		display: displayParts.length > 0 ? truncateText(displayParts.join(" "), DISPLAY_MAX) : "(default arguments)",
		args: Object.fromEntries(
			sortedKeys.map((key) => {
				const value = picked[key];
				return [key, typeof value === "string" ? truncateText(value, ARGS_TEXT_MAX) : value];
			}),
		),
		match: "readonly",
	};
}

/** 输出易变片段归一表(硬闸配套)。动机: 同一命令的输出常带每次不同的时间戳/耗时,
 *  逐字节比对会把这类"零信息重复"判成"输出在变" —— 同一条命令只因 npm 日志路径里
 *  带时间戳, 重复多次就会产出数百个互不相同的指纹, rule-a/b/c 全程不 fire、硬闸也不该哑火。
 *  口径(收窄): 归一现在参与**执行准入**(block), 误判代价从"多一条提醒"变成"拒绝执行",
 *  故只吃"易变且不承载状态"的形态:
 *   - 吃: 时间戳(含 npm 下划线形态)、带单位的耗时、含 a-f 字母的十六进制 id;
 *   - 不吃: 小数(覆盖率/版本号/速率会因此被抹平, 而带单位的耗时已被 <dur> 覆盖)、
 *     整条路径(不同文件会被抹成同一个)、纯数字(字节数/计数/用例数)。
 *  同一命令重跑时的真实差异(状态变化)必须保留, 否则"输出在变不算零信息重复"这条防误伤口径就失效了。 */
const VOLATILE_OUTPUT_PATTERNS: Array<[RegExp, string]> = [
	// 时间戳: 2026-09-22T22:21:11.861Z / 2026-09-22T22_21_11_861Z(npm debug 日志路径内的形态) / 2026-09-22 22:21:11
	[/\d{4}-\d{2}-\d{2}[T ]\d{2}[:_]\d{2}[:_]\d{2}(?:[._,]\d+)?Z?/g, "<ts>"],
	// 带单位的耗时/时长(ms/s/m/h)
	[/\b\d+(?:\.\d+)?(?:ms|µs|us|ns|s|m|h)\b/g, "<dur>"],
	// 十六进制 id/摘要: 必须含 a-f 字母, 纯数字(如 10485760 bytes)不归 — 否则字节数/计数被吃掉
	[/\b(?=[0-9a-f]{8,}\b)(?=[0-9a-f]*[a-f])[0-9a-f]+\b/g, "<id>"],
];

/** 归一易变片段(纯函数, 供指纹与单测)。 */
export function normalizeOutputForFingerprint(output: string): string {
	let out = output;
	for (const [pattern, replacement] of VOLATILE_OUTPUT_PATTERNS) {
		out = out.replace(pattern, replacement);
	}
	return out;
}

/** FNV-1a 32 位(Math.imul, 无 BigInt: 输出可达 MB 级, 逐字符 BigInt 太慢)。 */
function fnv1a32(text: string, seed: number): number {
	let hash = seed >>> 0;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash >>> 0;
}

/**
 * 输出指纹: 归一易变片段 → 换行压缩 → 定长摘要(双 32 位 FNV-1a + 文本长度)。
 * 为什么不再截首 512 字节: 指纹现在参与**执行准入**(硬闸 block), 前缀截断会让
 * "前 512 字节相同、之后分叉"的长输出被判成零信息重复而拒绝执行; 定长摘要对全量文本精确, 且省内存。
 */
export function outputFingerprint(output: string): string {
	const text = normalizeOutputForFingerprint(output).replace(/\n{3,}/g, "\n\n");
	const a = fnv1a32(text, 0x811c9dc5).toString(16).padStart(8, "0");
	const b = fnv1a32(text, 0x9e3779b1).toString(16).padStart(8, "0");
	return `${a}${b}-${text.length.toString(16)}`;
}

/** 尾部连续相同指纹数(硬闸 reason 的计数轴: "同输出 N 次"而非"总执行次数")。 */
export function tailRunLength(tail: readonly string[]): number {
	if (tail.length === 0) return 0;
	const last = tail[tail.length - 1];
	let n = 1;
	for (let i = tail.length - 2; i >= 0 && tail[i] === last; i--) {
		n++;
	}
	return n;
}

/**
 * 硬闸判定(纯函数): 当前这次尝试是否该在执行前 block。
 * 只依赖"本命令前 blockAt-1 次执行结果归一后是否全同" —— 结果在变就不算零信息重复(与 rule-a/b/c 同口径)。
 * blockAt <= 0 = 关闭硬闸; blockAt = 1 无意义(等于"首次调用即拒", 装载期按非法值处理)。
 */
export function shouldBlockAttempt(stats: { count: number; tail: readonly string[] }, blockAt: number): boolean {
	if (blockAt < 2) return false;
	const windowLen = blockAt - 1;
	if (stats.count < windowLen) return false;
	const window = stats.tail.slice(-windowLen);
	return window.length === windowLen && window.every((x) => x === window[0]);
}

/** 结构化阻断 payload 的输入(统一; reason 由英文长句改 JSON)。 */
export interface DuplicateBlockInfo {
	/** 展示用工具名(Bash / Read / grep / …)。 */
	tool: string;
	/** 命中档: 具体命令 / 同模板不同参数 / 只读同参。 */
	match: RepeatMatch;
	/** 被拦调用的具体实参回显(白名单裁剪 + 截断)。 */
	args: Record<string, unknown>;
	/** 已产生的同输出执行次数(尾部连续口径, 不是总执行数)。 */
	count: number;
	/** 本 key 第几次被 block(1 起)。 */
	blockedTimes: number;
}

/** instruction 的共享出口句(文案出口原则): 反思 + 换做法**继续任务**, 不引导停下/报告。 */
const CONTINUE_INSTRUCTION =
	"Reflect on why you are repeating it, what the current task state is, and what information is missing — " +
	"then continue the task with a different action (different arguments or a different tool) that can make progress.";

/** instruction 首句按命中档区分事实: 折叠命中时不能说"the same call"(与可见证据不符);
 *  只读档带工具名(复核: 固定写 "read call" 对 grep/find/ls 不精确, 与 follow-up 文案口径不一致)。 */
function buildBlockInstruction(info: DuplicateBlockInfo): string {
	const times = info.count === 1 ? "time" : "times";
	const subject =
		info.match === "template"
			? "the same command with different volatile arguments has already produced identical output"
			: info.match === "readonly"
				? `the same ${info.tool} call has already returned identical output`
				: "the same call has already produced identical output";
	return (
		`This call was not executed: ${subject} ${info.count} ${times} in a row, so repeating it cannot yield new ` +
		`information. Do not resend it with the same arguments. ${CONTINUE_INSTRUCTION}`
	);
}

function buildDuplicatePayload(info: DuplicateBlockInfo, instruction: string, stopping?: boolean): string {
	const payload: Record<string, unknown> = {
		error: "DUPLICATE_CALL_BLOCKED",
		tool: info.tool,
		match: info.match,
		args: info.args,
		count: info.count,
		blocked_times: info.blockedTimes,
	};
	if (stopping !== undefined) payload.stopping = stopping;
	payload.instruction = instruction;
	return JSON.stringify(payload, null, 2);
}

/** 硬闸 reason(结构化): JSON payload(error=DUPLICATE_CALL_BLOCKED) + 普适出口。
 *  计数轴是**尾部连续同输出次数**(不是总执行数, 输出 A,B,B,B 时总执行 4 次但同输出只 3 次)。*/
export function buildBlockReason(info: DuplicateBlockInfo): string {
	return buildDuplicatePayload(info, buildBlockInstruction(info));
}

/** 熔断档 reason: block payload + "已连续被 block N 次且输出仍无变化" + 结局声明。
 *  `stopping=false`(首次熔断, 只带 terminate 请求): 只承诺"继续重复将被停止" —— 内层循环要求整批结果都
 *  terminate 才结束本轮, 混批时可能不生效, 不能先宣称已停止。
 *  `stopping=true`(terminate 未生效, 已走 ctx.abort()): 此时才声明"本次 run 正在停止"。
 *  这两句是**行为事实声明**, 不是"停下报告"的引导(唯一例外, 见文件头文案出口原则)。 */
export function buildFuseReason(info: DuplicateBlockInfo, stopping = false): string {
	const tail = stopping
		? "This run is being stopped now."
		: "If it is sent again unchanged, this run will be stopped.";
	return buildDuplicatePayload(
		info,
		`${buildBlockInstruction(info)} This call has now been blocked ${info.blockedTimes} times in a row with no change in output. ${tail}`,
		stopping,
	);
}

export interface RepeatThresholds {
	/** rule-a: 连续相同次数下限。 */
	consec: number;
	/** rule-b: 全 run 同命令次数下限。 */
	count: number;
	/** run 级 a/b/timeout 注入上限(软; rule-c 不占此预算)。 */
	maxInjects: number;
	/** rule-timeout: run 级超时次数下限。 */
	timeoutAt: number;
	/** rule-c 阶梯阈值(命令全 run 计数达即升一档); 空数组 = 关规则。 */
	escalateAt: number[];
	/** rule-c 每 run 独立预算(不受 maxInjects 约束)。 */
	maxEscalations: number;
	/** 硬闸: 同一命令第 N 次尝试(前 N-1 次结果归一后一致)起在执行前 block; 0 = 关闭硬闸。 */
	blockAt: number;
	/** 硬闸熔断: 同一命令被 block 达该次数 → block + 请求终止 run(不再烧预算)。 */
	blockMax: number;
	/** 阻断后二次提醒: 每 run 注入上限(每 key 至多一次); 0 = 关。 */
	maxReflects: number;
}

/**
 * rule-c 阶梯阈值解析(env LINGCODE_REPEAT_GUARD_ESCALATE_AT):
 * undefined → 默认 [32,128]; 空串/全空白 → [](关档); 其余按正整数升序去重(顺序由小到大才有阶梯语义)。
 * 严格整数: parseInt("3O")=3 / "32;128"=32 的部分解析会把阈值配错。非法 token
 * 一并返回给调用方告警(不静默), 不在本函数里打日志(保持纯函数可单测)。
 */
export interface EscalateAtParse {
	tiers: number[];
	invalid: string[];
}

export function parseEscalateAtDetailed(raw: string | undefined): EscalateAtParse {
	if (raw === undefined) return { tiers: [32, 128], invalid: [] };
	const tiers: number[] = [];
	const invalid: string[] = [];
	for (const token of raw.split(",").map((s) => s.trim())) {
		if (token === "") continue;
		if (/^\d+$/.test(token) && Number.parseInt(token, 10) > 0) tiers.push(Number.parseInt(token, 10));
		else invalid.push(token);
	}
	return { tiers: [...new Set(tiers)].sort((a, b) => a - b), invalid };
}

/** 简化形态(默认值/生效档位); 非法 token 明细见 parseEscalateAtDetailed。 */
export function parseEscalateAt(raw: string | undefined): number[] {
	return parseEscalateAtDetailed(raw).tiers;
}

/** 单命令 run 内统计(decideRepeat 的输入形态)。 */
export interface RepeatCmdStats {
	/** 当前段长度: 同一命令的计入执行累加, 遇其他计入命令断段从 1 重计; 白名单 end 透明(不计数也不断段)。 */
	consecutive: number;
	/** 段内输出是否全一致。 */
	streakUniform: boolean;
	/** 全 run 计数(去白名单后)。 */
	count: number;
	/** 最近 3 次输出是否全一致。 */
	tailUniform: boolean;
	/** 当前段是否已 fire 过 rule-a(防同段重复注入)。 */
	segmentFired: boolean;
	/** 该命令已 fire rule-a 的段数(每命令 ≤2 段)。 */
	ruleAFiredSegments: number;
	/** 是否已 fire 过 rule-b(每命令一次)。 */
	ruleBFired: boolean;
	/** 该命令已跨过的 rule-c 阶梯数(下一档取 escalateAt[escalationsFired])。 */
	escalationsFired: number;
}

/**
 * 重复判定(纯函数): 返回应 fire 的规则("a"|"b"|"c"|null)。
 * rule-a 优先于 rule-b(同时满足只发 a —— 连发是重灾形态, 全篇计数多为转圈的分布尾);
 * 已 fire 的段/命令静默降级(不重复打扰); run 级 a/b 注入数到软上限 → a/b 静默, 但 rule-c 仍按
 * 独立预算(runEscalations < maxEscalations)评估 —— 预算耗尽后若不给提醒, 长重复循环会全程
 * 静音(见文件头 rule-c 动机)。
 */
export function decideRepeat(
	stats: RepeatCmdStats,
	runInjects: number,
	runEscalations: number,
	t: RepeatThresholds,
): "a" | "b" | "c" | null {
	const budgetLeft = runInjects < t.maxInjects;
	if (
		budgetLeft &&
		stats.consecutive >= t.consec &&
		stats.streakUniform &&
		!stats.segmentFired &&
		stats.ruleAFiredSegments < 2
	) {
		return "a";
	}
	if (budgetLeft && !stats.ruleBFired && stats.count >= t.count && stats.tailUniform) {
		return "b";
	}
	const stage = stats.escalationsFired;
	if (
		runEscalations < t.maxEscalations &&
		stage < t.escalateAt.length &&
		stats.count >= t.escalateAt[stage] &&
		stats.tailUniform
	) {
		return "c";
	}
	return null;
}

/** 从 tool_execution_end 的 result 抽输出文本(Bash 工具真实形态: content 块, 无数字 exitCode)。 */
export function extractOutputText(result: unknown): string {
	if (typeof result === "string") return result;
	if (result && typeof result === "object") {
		const c = (result as { content?: unknown }).content;
		if (Array.isArray(c)) {
			return (c as Array<{ type?: string; text?: string }>)
				.filter((b) => b && b.type === "text")
				.map((b) => b.text ?? "")
				.join("");
		}
	}
	return "";
}

// 文案原则: 只陈述判定的客观事实(同命令×N 次+输出不变=无新信息)+两个普适出口
// (接受现有输出继续 / 改变做法使下次产生新信息)。"怎么改"(循环脚本/watch/换参/…)留给模型自推——
// 它比守卫更清楚自己的意图; 刻意不提任何任务特化词(workspace/executable/测试/脚本/矩阵),
// 本插件装载于通用 output-anomaly-guard, 非特定任务专属。
// 注入形态: 四条文案统一在 inject() 处套 <system-reminder> 包裹(见 wrapSystemReminder),
// 与用户插话区分; 仅本守卫注入采用, 其余插件/场景不动。
/** rule-a/rule-b/rule-c/rule-timeout 四条提醒的统一包裹。 */
export function wrapSystemReminder(text: string): string {
	return `<system-reminder>\n${text}\n</system-reminder>`;
}

/** 循环控制条款: 作为 core "# Harness" 段的
 *  **最后一条 bullet** 注入(原 System reminders 声明段因与 Harness 段 <system-reminder> 条款重复而废除)。
 *  出口只写"反思 + 换做法继续任务": 本守卫的目标是让模型换个做法继续干活, 不是提前收工(文案出口原则)。 */
export const REPEAT_GUARD_REMINDER_BULLET =
	"Never repeat the same tool call with unchanged arguments. If a call returns DUPLICATE_CALL_BLOCKED, do not resend it with the same arguments: reflect on why it repeated and what information is missing, then continue the task with a different action (different arguments or a different tool).";

/** 把 bullet 插入 "# Harness" 段末(最后一条 bullet 位置, 与段内 " - " 前缀风格一致)。
 *  段缺失时退回 base 末尾裸追加 —— 条款的"每 run 必在"义务优先于排版; 正常 base(buildSystemPrompt
 *  产物)总有 Harness 段, 退路只兜异常。 */
export function appendHarnessBullet(base: string, bullet: string): string {
	const headerIdx = base.indexOf("# Harness");
	if (headerIdx < 0) return `${base}\n- ${bullet}`;
	const lines = base.slice(headerIdx).split("\n");
	let i = 1;
	while (i < lines.length && lines[i].startsWith(" - ")) i++;
	lines.splice(i, 0, ` - ${bullet}`);
	return base.slice(0, headerIdx).concat(lines.join("\n"));
}

/** 阻断后二次提醒: 同一 key 第 2 次被 block 时注入 —— 模型在收到结构化错误后仍原样重发。
 *  出口同文案出口原则(反思 + 换做法继续任务), 不引导停下/报告。 */
export function buildBlockedReflection(): string {
	return (
		"You sent the same call again after it was blocked. It will keep being blocked, and repeating it will " +
		"not produce new information. Before your next action, state in one short sentence why you repeated it, " +
		"what the current task state is, and what information you are missing — then continue the task with a " +
		"different action (different arguments or a different tool)."
	);
}

/** 文案 rule-a(连段): 事实(命令头 + 当前段 N 次同输出) + 两个普适出口。cmdHead 由调用点截 80 字符。
 *  计数轴写 "in the current streak": N 是段内 consecutive(断段重置), 不是 run 总数 —— 只说 "run N times"
 *  时模型能数出 ls×2 → pwd → ls×3 实际 5 次而消息写 3 次, 事实声明与可见证据不符。
 *  亦不含 "in a row": 白名单透明穿插, 段内可以有 git status 类命令(见文件头白名单口径)。 */
export function buildRuleAFollowUp(n: number, cmdHead: string): string {
	return `The command \`${cmdHead}\` has now been run ${n} times in the current streak with identical output — repeating it unchanged will not produce new information. Either take the current output as your answer and continue with the next step of your plan, or change the approach so that a next attempt can actually yield something new.`;
}

/** 文案 rule-b(全篇): 同构(事实 + 接受/改变两出口), 语气重一档。rule-c 升级档也复用此文案(升级文案未落地)。 */
export function buildRuleBFollowUp(n: number, cmdHead: string): string {
	return `The command \`${cmdHead}\` has been run ${n} times in this session and its recent outputs are identical — running it unchanged again will not add anything new. Accept the current output as your answer and move on, or change what you do next so it can produce new information.`;
}

/** 文案 template 档: 折叠命中时**不能**宣称"同一命令" —— 模型看得见每次参数不同,
 *  说 "has been run N times" 会与可见证据不符(同类问题)。故按"同模板、仅易变参数不同"陈述。
 *  scope=streak → rule-a 档; scope=session → rule-b/rule-c 档。 */
export function buildTemplateFollowUp(n: number, display: string, scope: "streak" | "session"): string {
	if (scope === "streak") {
		return `The command \`${display}\` and its earlier variants that differ only in volatile arguments have produced identical output ${n} times in the current streak — running another variant will not produce new information. Either take the current output as your answer and continue with the next step of your plan, or change the approach so that a next attempt can actually yield something new.`;
	}
	return `The command \`${display}\` matches ${n} runs in this session that differ only in volatile arguments and whose recent outputs are identical — running another variant will not add anything new. Accept the current output as your answer and move on, or change what you do next so it can produce new information.`;
}

/** 文案 readonly 档: 同一只读调用(同文件同区间/同检索)且内容未变。
 *  scope=streak → rule-a 档; scope=session → rule-b/rule-c 档。 */
export function buildReadOnlyFollowUp(n: number, tool: string, display: string, scope: "streak" | "session"): string {
	if (scope === "streak") {
		return `The \`${tool}\` call \`${display}\` has now returned identical content ${n} times in the current streak — repeating it will not produce new information. Either use the content you already have, or change the approach (a different file, a different range, or a different tool) so that a next attempt can actually yield something new.`;
	}
	return `The \`${tool}\` call \`${display}\` has returned identical content ${n} times in this session — repeating it will not add anything new. Use the content you already have, or change what you do next so it can produce new information.`;
}

/** 文案分派: exact 走既有两条(逐字不动), template/readonly 走新增两条。 */
export function buildRepeatFollowUp(
	match: RepeatMatch,
	scope: "streak" | "session",
	n: number,
	display: string,
	tool = "Bash",
): string {
	if (match === "template") return buildTemplateFollowUp(n, display, scope);
	if (match === "readonly") return buildReadOnlyFollowUp(n, tool, display, scope);
	return scope === "streak" ? buildRuleAFollowUp(n, display) : buildRuleBFollowUp(n, display);
}

/** 文案 rule-timeout(run 级): 事实(N 次超时) + 两个普适出口(在时限内完成 / 不同步等待)。 */
export function buildTimeoutFollowUp(n: number): string {
	// 序数: 2→second/3→third(timeoutAt 可经 env 调到 ≥3, 曾产出 "3th"——)。
	const ord = n === 2 ? "second" : n === 3 ? "third" : `${n}th`;
	return `This is the ${ord} execution timeout in this session — running things the same way keeps hitting the same limit. Either make each command finish within the limit (split it into smaller steps, narrow what it does), or stop waiting on it synchronously (run it in the background and check its output later; give an explicitly longer timeout only when the task genuinely needs one).`;
}

/** 判 bash 超时结果: 工具层超时击杀在输出**尾部**固定 append "Command timed out after <formatDuration>"
 * (bash.ts;时长格式为 "5s" / "2m 0s" / "1h 0m 0s" / "1d 0h 0m",见 harness/utils/bash-utils.ts formatDuration)。
 * 尾部锚定: 失败输出中段引用该字面量(如在修超时相关测试时, 测试期望文案混进输出)不误计。
 * 旧秒制文案("N seconds"/"undefined seconds")与残缺 "?" 过渡期形态照认(见单测)。
 * 白名单命令超时也计入(烧墙钟无豁免)。 */
export function isTimeoutResult(result: unknown): boolean {
	return /Command timed out after (?:\d+d \d+h \d+m|\d+h \d+m \d+s|\d+m \d+s|\d+(?:\.\d+)?s|(?:\d+|undefined) seconds|\?)\s*$/.test(
		extractOutputText(result),
	);
}

// ── attach(事件装配; 单测注入 fake pi) ────────────────────────────────────────

/**
 * 默认埋点通道: stderr 直连终端(交互 TUI)时改落 ~/.<configDir>/logs/<date>.log,
 * stderr 被重定向(CI/日志采集)时仍走 logRawStderrLine —— 采集侧可见性不变, 交互终端不再被埋点污染。
 * 动机: 扩展在 TUI 挂载*之前*装载, 直写 stderr 的 loaded 行会留在终端里(启动第一行就是
 * "[repeat-guard] loaded (...)"), fire/delivered 行还会打断渲染中的界面。
 * 判定用 process.stderr.isTTY(与 main.resolveAppMode / interactive-mode 的 stdout.isTTY 同口径):
 * 人看的终端为 true, 被采集方接管为 false/undefined。
 */
export function defaultRepeatGuardLogger(line: string, isTTY: boolean | undefined = process.stderr.isTTY): void {
	if (isTTY) logExtensionTelemetry(line);
	else logRawStderrLine(line);
}

/**
 * 挂载重复行为守卫。事件: tool_execution_start/end(配对) + before_agent_start(run 级复位)。
 * 子代理 AgentSession(noExtensions)不走本总线, 天然只辖主会话(管辖面)。
 * 状态全在本闭包内, 扩展实例按 cwd 缓存 → 同 cwd 的多 AgentSession(SDK 并发内嵌场景)共享计数,
 * 任一会话的 before_agent_start 会复位他者 mid-run 状态 —— 隐含"同 cwd 单活跃 run"假设(
 * 主 TUI 单流会话与 fork/switch 串行均不触此面; 若 SDK 多会话成场景, 需按 session 分桶)。
 */
export function attachRepeatGuard(
	pi: ExtensionAPI | { on: (e: string, h: (e: any, c?: any) => any) => void; sendMessage: (c: any, o: any) => void },
	// 默认通道见 defaultRepeatGuardLogger: 日志采集场景(stderr 重定向)走 logRawStderrLine(外部可收集);
	// logExtensionTelemetry 只落 ~/.lingcode/logs, 外部不可见, 无法据外部日志排除 mount 失效;
	// 交互 TUI 走遥测文件, 不污染终端。
	logger: (line: string) => void = defaultRepeatGuardLogger,
): void {
	const enabled = () => {
		const v = process.env.LINGCODE_REPEAT_GUARD;
		return !(v === "off" || v === "0" || v === "false");
	};
	const observe = () => process.env.LINGCODE_REPEAT_GUARD_OBSERVE === "1";
	// 数值 env 一律严格整数 + 非法值装载告警: parseInt("1O")=1 这类手滑会让阈值
	// 静默变成 1(1 次重复就升级), 与 ESCALATE_AT 治理口径不一致。空串=有意用默认, 不告警。
	const invalidNumericEnvs: string[] = [];
	const readInt = (name: string, fallback: number): number => {
		const raw = process.env[name];
		if (raw === undefined || raw.trim() === "") return fallback;
		const trimmed = raw.trim();
		if (!/^\d+$/.test(trimmed) || Number.parseInt(trimmed, 10) <= 0) {
			invalidNumericEnvs.push(`${name}=${JSON.stringify(raw)}`);
			return fallback;
		}
		return Number.parseInt(trimmed, 10);
	};
	const escalateRaw = process.env.LINGCODE_REPEAT_GUARD_ESCALATE_AT;
	const escalateParse = parseEscalateAtDetailed(escalateRaw);
	// 允许显式 0 的数值 env(0 = 关该功能): 与 readInt 同口径, 只放开 0(的 MAX_REFLECTS)。
	const readIntAllowZero = (name: string, fallback: number): number => {
		const raw = process.env[name];
		if (raw === undefined || raw.trim() === "") return fallback;
		const trimmed = raw.trim();
		if (!/^\d+$/.test(trimmed)) {
			invalidNumericEnvs.push(`${name}=${JSON.stringify(raw)}`);
			return fallback;
		}
		return Number.parseInt(trimmed, 10);
	};
	// 硬闸阈值: 与同族数值 env 同口径, 唯一例外是允许显式 0 = 关闭硬闸(一行关的回滚面)。
	// 另: 1 无意义(等价于"首次调用即拒, 该命令永不执行"→ 走到熔断等于关掉全部 Bash), 按非法值告警回落。
	const readBlockAt = (): number => {
		const raw = process.env.LINGCODE_REPEAT_GUARD_BLOCK_AT;
		if (raw === undefined || raw.trim() === "") return 4;
		const trimmed = raw.trim();
		if (trimmed === "0") return 0; // 0 = 有意关闭硬闸
		if (!/^\d+$/.test(trimmed) || Number.parseInt(trimmed, 10) < 2) {
			invalidNumericEnvs.push(`LINGCODE_REPEAT_GUARD_BLOCK_AT=${JSON.stringify(raw)}`);
			return 4;
		}
		return Number.parseInt(trimmed, 10);
	};
	const thresholds: RepeatThresholds = {
		consec: readInt("LINGCODE_REPEAT_GUARD_CONSEC", 3),
		count: readInt("LINGCODE_REPEAT_GUARD_COUNT", 8),
		maxInjects: readInt("LINGCODE_REPEAT_GUARD_MAX", 4),
		timeoutAt: readInt("LINGCODE_REPEAT_GUARD_TIMEOUT_AT", 2),
		escalateAt: escalateParse.tiers,
		maxEscalations: readInt("LINGCODE_REPEAT_GUARD_MAX_ESCALATIONS", 2),
		blockAt: readBlockAt(),
		blockMax: readInt("LINGCODE_REPEAT_GUARD_BLOCK_MAX", 8),
		maxReflects: readIntAllowZero("LINGCODE_REPEAT_GUARD_MAX_REFLECTS", 2),
	};
	//  回滚开关: off|0|false 关; 与主开关同形态(空串=默认开)。
	const offFlag = (name: string): boolean => {
		const v = process.env[name];
		return v === "off" || v === "0" || v === "false";
	};
	const callOptions = () => ({
		templating: !offFlag("LINGCODE_REPEAT_GUARD_TEMPLATE"),
		readonly: !offFlag("LINGCODE_REPEAT_GUARD_READONLY"),
	});

	interface CmdState extends RepeatCmdStats {
		/** 展示用工具名(Bash / Read / grep / …), 文案分派用。 */
		tool: string;
		/** 命中档(最近一次计入调用): exact / template / readonly。 */
		match: RepeatMatch;
		/** 最近一次具体调用展示(文案/埋点; 模板占位符从不外露)。 */
		lastDisplay: string;
		/** 最近 N 次输出指纹(N = max(3, blockAt): rule-b/rule-c 取近 3 次, 硬闸取前 blockAt-1 次)。 */
		tail: string[];
		/** 尾部连续同输出次数(不设窗口上限: 硬闸 reason 要报真实次数, 而非窗口内的次数)。 */
		identicalRun: number;
	}
	const states = new Map<string, CmdState>();
	const pending = new Map<string, RepeatCall>(); // toolCallId → 计数调用(Bash + 只读工具)
	// 段延续判定按轴分桶: Bash↔Read 交替时两边 rule-a 都成立, 否则交替形态会让段永远组不成;
	// Bash-only 会话两桶退化成旧的单 lastKey, 行为逐字节一致。
	const lastKey: Record<RepeatAxis, string> = { bash: "", readonly: "" };
	let runInjects = 0;
	// rule-c: run 级升级计数(独立预算; 与命令各持的 escalationsFired 共同限流)
	let runEscalations = 0;
	// rule-timeout: run 级超时计数(不问命令 —— 变参/升级链形态无稳定 key; 白名单不豁免: 烧的是墙钟)
	let timeoutCount = 0;
	let timeoutFired = false;
	// 硬闸: 命令 key → 已 block 次数; 成功的写操作(有进展)时清空。
	const blocked = new Map<string, number>();
	// 阻断后二次提醒: 已提醒过的 key + run 级预算(maxReflects)。
	// 刻意**不随 onProgress 清空**(与 blocked.clear() 不同): 进展后同一 key 再被拦只走 block/fuse,
	// 不重复打扰 —— 二次提醒是"无视 block"的一次性升级, 不是每段配额。
	const reflected = new Set<string>();
	let runReflects = 0;
	// 被硬闸拦下的 toolCallId: 被拦调用仍会走 tool_execution_start/end(agent-loop 对 immediate 结果同样
	// emit end, 内容为 block reason), 必须识别并排除, 否则 reason 会污染指纹窗口把硬闸自己搅乱。
	const blockedCallIds = new Set<string>();
	// run 级熔断档触发次数: 第 2 次说明 terminate 没生效(混批时 shouldTerminateToolBatch 要求整批都带
	// terminate, agent-loop.ts:889), 此时才升级到 ctx.abort() 真停。
	let fuseStrikes = 0;
	/** 指纹窗口长度: 硬闸要看前 blockAt-1 次, rule-b/rule-c 要看近 3 次, 取两者较大值。 */
	const tailLimit = Math.max(3, thresholds.blockAt);

	/**
	 * 硬闸配套: 成功写操作 = 有进展 —— 清空 block 计数并**重启该命令的段状态与指纹窗口**。
	 * 只清窗口不清段会留隐患: 下一次 end 的 prevFp 变 undefined, `fp !== prevFp`
	 * 把 streakUniform 永久置 false, rule-a 在该 run 内再也不 fire —— blockAt=4 承诺的"提醒先有一次机会"
	 * 会在任一次成功编辑后消失。故 consecutive/streakUniform/segmentFired/identicalRun 一并重启。
	 */
	const onProgress = (): void => {
		blocked.clear();
		for (const st of states.values()) {
			st.tail.length = 0;
			st.consecutive = 0;
			st.streakUniform = true;
			st.segmentFired = false;
			st.identicalRun = 0;
		}
	};

	const inject = (customType: string, text: string): void => {
		if (observe()) return; // observe: 只埋点不注入
		// steer: 当前 turn 的 tool batch 结束后、下一次 LLM 调用前送达(见文件头送达口径)。
		// <system-reminder> 包裹在唯一注入点统一施加, 四条规则同一形态。
		pi.sendMessage(
			{ customType, content: [{ type: "text", text: wrapSystemReminder(text) }], display: false },
			{ deliverAs: "steer", triggerTurn: true },
		);
	};

	/**
	 * 计入一次执行结果(统一): Bash 与只读工具共用同一套计数/指纹/提醒阶梯。
	 * 判定口径不变: 输出归一后一致才算零信息重复; 段延续按轴分桶(lastKey[call.axis])。
	 */
	const onCountedEnd = (call: RepeatCall, result: unknown): void => {
		const st = states.get(call.key);
		if (!st) return;
		const fp = outputFingerprint(extractOutputText(result));
		const prevFp = st.tail[st.tail.length - 1];
		// 指纹窗口被进展(onProgress)清空时视为新段起点: 否则首条的 prevFp=undefined 会把 streakUniform
		// 立刻置 false, rule-a 在编辑后再也不 fire。
		const continued = lastKey[call.axis] === call.key && st.tail.length > 0;
		lastKey[call.axis] = call.key;

		st.tool = call.tool;
		st.match = call.match;
		st.lastDisplay = call.display;
		st.count++;
		st.tail.push(fp);
		st.identicalRun = fp === prevFp ? st.identicalRun + 1 : 1;
		if (st.tail.length > tailLimit) st.tail.shift();
		if (continued) {
			st.consecutive++;
			if (fp !== prevFp) st.streakUniform = false; // 输出在变: 非零信息, 不 fire
		} else {
			st.consecutive = 1;
			st.streakUniform = true;
			st.segmentFired = false; // 新段
		}
		const last3 = st.tail.slice(-3);
		st.tailUniform = last3.length === 3 && last3.every((x) => x === last3[0]);

		// CmdState extends RepeatCmdStats: 直接传 st(多一个 tail 字段, decideRepeat 只读 stats 面)——
		// 免去手抄 8 字段的同步税。
		const rule = decideRepeat(st, runInjects, runEscalations, thresholds);
		if (!rule) return;
		const display = st.lastDisplay;
		const followUp = buildRepeatFollowUp(
			st.match,
			rule === "a" ? "streak" : "session",
			rule === "a" ? st.consecutive : st.count,
			display,
			st.tool,
		);
		if (rule === "a") {
			st.segmentFired = true;
			st.ruleAFiredSegments++;
			logger(
				`[repeat-guard] fire rule=consecutive cmd_head=${JSON.stringify(display)} consec=${st.consecutive} count=${st.count} tool=${st.tool} match=${st.match}`,
			);
			runInjects++;
			inject("repeatGuard:consecutive-duplicate", followUp);
		} else if (rule === "b") {
			st.ruleBFired = true;
			logger(
				`[repeat-guard] fire rule=repeated cmd_head=${JSON.stringify(display)} count=${st.count} tool=${st.tool} match=${st.match}`,
			);
			runInjects++;
			inject("repeatGuard:repeated-command", followUp);
		} else {
			// rule-c: 阶梯按"已跨过的阈值数"推进; 多档在本次同时跨过(tailUniform 晚成立, 如 32..127 输出在变、
			// 130 才锁死)时只发**最深可达档**并一次消费全部已跨档 —— 既不连档连发(几轮内容完全相同的提醒),
			// 也不把最高档静默吞掉(旧实现发 stage=0 后置 escalationsFired=2, 128 档永久静音)。
			const passed = thresholds.escalateAt.filter((at) => st.count >= at).length;
			const stage = Math.max(0, passed - 1);
			st.escalationsFired = passed;
			runEscalations++;
			logger(
				`[repeat-guard] fire rule=escalation stage=${stage} cmd_head=${JSON.stringify(display)} count=${st.count} tool=${st.tool} match=${st.match}`,
			);
			inject("repeatGuard:escalation", followUp);
		}
	};

	/** Bash 专属前置: rule-timeout(run 级超时计数, 不问命令 —— 变参/升级链形态无稳定 key;
	 *  白名单不豁免: git 类查询高频合法, 但跑满整条默认超时都在烧墙钟), 之后走统一计入。 */
	const onBashEnd = (call: RepeatCall, result: unknown, isError: boolean): void => {
		if (isError && isTimeoutResult(result)) {
			timeoutCount++;
			if (!timeoutFired && timeoutCount >= thresholds.timeoutAt && runInjects < thresholds.maxInjects) {
				timeoutFired = true;
				logger(`[repeat-guard] fire rule=timeout nth=${timeoutCount} cmd_head=${JSON.stringify(call.display)}`);
				runInjects++;
				inject("repeatGuard:repeated-timeout", buildTimeoutFollowUp(timeoutCount));
			}
		}
		onCountedEnd(call, result);
	};

	pi.on("before_agent_start", (e: { systemPrompt?: string } = {}) => {
		// run 级复位(独立 run 不串味; 注入/段计数/硬闸 block 计数同清)
		states.clear();
		pending.clear();
		lastKey.bash = "";
		lastKey.readonly = "";
		runInjects = 0;
		runEscalations = 0;
		timeoutCount = 0;
		timeoutFired = false;
		blocked.clear();
		reflected.clear();
		runReflects = 0;
		fuseStrikes = 0;
		// 循环控制条款: 只在本守卫生效且真会注入时追加(条款与注入同生命周期)。
		// 挂在 core "# Harness" 段末(System reminders 声明段与 Harness 段既有
		// <system-reminder> 条款重复, 废除; system-prompt.ts 仍零改动)。
		if (!enabled() || observe()) return undefined;
		if (typeof e.systemPrompt !== "string" || !e.systemPrompt) return undefined;
		if (e.systemPrompt.includes(REPEAT_GUARD_REMINDER_BULLET)) return undefined;
		return { systemPrompt: appendHarnessBullet(e.systemPrompt, REPEAT_GUARD_REMINDER_BULLET) };
	});

	// 硬闸: 第 blockAt 次重复调用在执行前 block —— 仅提醒可能不足以改变行为, 循环一直重跑
	// 直到把预算烧尽, 唯一有效的是"这条命令执行不了"。判定复用该 key 前 blockAt-1 次
	// 归一后一致的执行结果(states 里的 count/tail, 与 rule-a/b/c 同口径: 输出在变不算零信息重复)。
	// 同 key 被 block 达 blockMax 次 → 追加 terminate 请求终止 run(block 只省执行, 不省 LLM 轮次, 熔断才止血)。
	//  后管辖面 = Bash + 只读工具白名单(Edit/Write 永不阻断)。observe 只埋点; BLOCK_AT=0 整体关。
	pi.on(
		"tool_call",
		(e: { toolName?: unknown; toolCallId?: string; input?: unknown }, ctx?: { abort?: () => void }) => {
			if (!enabled() || thresholds.blockAt < 2) return undefined;
			const call = buildRepeatCall(e?.toolName, e?.input, callOptions());
			if (!call) return undefined;
			const st = states.get(call.key);
			if (!st || !shouldBlockAttempt(st, thresholds.blockAt)) return undefined;
			const blockedTimes = (blocked.get(call.key) ?? 0) + 1;
			blocked.set(call.key, blockedTimes);
			const fuse = blockedTimes >= thresholds.blockMax;
			if (fuse) fuseStrikes++;
			// 计数轴用 identicalRun(同输出次数), 不是 st.count(总执行数)。
			const identical = st.identicalRun;
			const stopping = fuse && fuseStrikes >= 2;
			logger(
				`[repeat-guard] ${fuse ? (stopping ? "abort" : "fuse") : "block"} cmd_head=${JSON.stringify(call.display)} executed=${st.count} identical=${identical} blocks=${blockedTimes} tool=${call.tool} match=${call.match}`,
			);
			if (observe()) return undefined;
			if (e.toolCallId) blockedCallIds.add(e.toolCallId);
			if (stopping && typeof ctx?.abort === "function") {
				// terminate 是"整批一致"语义, 模型把重复命令与任一其他调用放同一批时不生效 → 升级为真停。
				ctx.abort();
			}
			// 阻断后二次提醒: 第 2 次被 block = 模型收到结构化错误后仍原样重发 → 注入一条
			// custom 反思提醒(每 key 一次 + run 级预算)。abort 档不再注入(该 run 已停)。
			if (!stopping && blockedTimes === 2 && runReflects < thresholds.maxReflects && !reflected.has(call.key)) {
				reflected.add(call.key);
				runReflects++;
				logger(`[repeat-guard] reflect tool=${call.tool} match=${call.match} blocks=${blockedTimes}`);
				inject("repeatGuard:blocked-repeat-reflect", buildBlockedReflection());
			}
			const info: DuplicateBlockInfo = {
				tool: call.tool,
				match: call.match,
				args: call.args,
				count: identical,
				blockedTimes,
			};
			// 熔断档持续带 terminate: 内层循环要求整批结果都 terminate 才结束本轮(agent-loop), 故每次都给。
			return fuse
				? { block: true, terminate: true, reason: buildFuseReason(info, stopping) }
				: { block: true, reason: buildBlockReason(info) };
		},
	);

	pi.on("tool_execution_start", (e: { toolName?: unknown; toolCallId?: string; args?: unknown }) => {
		const callId = e?.toolCallId;
		if (!enabled() || !callId) return;
		const call = buildRepeatCall(e?.toolName, e?.args, callOptions());
		if (!call) return;
		pending.set(callId, call);
		if (!states.has(call.key)) {
			states.set(call.key, {
				count: 0,
				consecutive: 0,
				streakUniform: true,
				tailUniform: false,
				segmentFired: false,
				ruleAFiredSegments: 0,
				ruleBFired: false,
				escalationsFired: 0,
				tail: [],
				identicalRun: 0,
				tool: call.tool,
				match: call.match,
				lastDisplay: call.display,
			});
		}
	});

	pi.on(
		"tool_execution_end",
		(e: { toolName?: unknown; toolCallId?: string; result?: unknown; isError?: boolean }) => {
			if (!enabled()) return;
			// 硬闸配套: 成功的写操作 = 有进展(改了再跑不算重复) → 清空 block 计数并重启段状态; 失败编辑不算进展。
			// 已知面: 只看工具名, 写 /tmp 草稿文件也算进展并复位全部命令窗口 —— 作为启发式可接受。
			if (isProgressToolName(e?.toolName)) {
				if (e?.isError !== true) onProgress();
				return;
			}
			const callId = e?.toolCallId;
			if (!callId) return;
			// 被硬闸拦下的调用: 其 end 事件携带的是 block reason, 不是执行结果 → 不计入计数/指纹。
			if (blockedCallIds.delete(callId)) {
				pending.delete(callId);
				return;
			}
			const call = pending.get(callId);
			if (!call) return;
			pending.delete(callId);
			// Bash 走 rule-timeout 前置; 只读工具直接计入。
			if (call.axis === "bash") onBashEnd(call, e.result, !!e?.isError);
			else onCountedEnd(call, e.result);
		},
	);

	// 送达埋点: steer 注入的消息在 turn 边界由内层循环 push 并发 message_start(agent-loop.ts:204-211),
	// 只有该事件能证明"提醒真进了 context"。fire 行只证明决定注入, 两者计数差 = 未送达。
	pi.on("message_start", (e: { message?: { role?: unknown; customType?: unknown } }) => {
		if (!enabled()) return;
		const m = e?.message;
		if (m?.role !== "custom" || typeof m.customType !== "string") return;
		if (!m.customType.startsWith("repeatGuard:")) return;
		logger(`[repeat-guard] delivered customType=${m.customType}`);
	});

	if (enabled()) {
		// 装载告警(不静默):
		//  a) 数值 env 非法 → 已回落默认, 打出原始值;
		//  b) ESCALATE_AT 有非法 token → 打出被丢弃项与生效档位;
		//  c) ESCALATE_AT 非空但生效为空(" ，" 这类) → 等同关档, 必须留痕; 空串/全空白是文档口径的
		//     "空串关档", 不告警。
		if (invalidNumericEnvs.length > 0) {
			logger(
				`[repeat-guard] warn invalid numeric env ignored (strict positive integer required): ${invalidNumericEnvs.join(", ")}`,
			);
		}
		if (escalateRaw !== undefined && escalateRaw.trim() !== "") {
			if (escalateParse.invalid.length > 0) {
				logger(
					`[repeat-guard] warn invalid LINGCODE_REPEAT_GUARD_ESCALATE_AT token(s) ignored: ${JSON.stringify(escalateParse.invalid)} raw=${JSON.stringify(escalateRaw)} effective=[${thresholds.escalateAt.join(",")}]`,
				);
			}
			if (thresholds.escalateAt.length === 0) {
				logger(
					`[repeat-guard] warn LINGCODE_REPEAT_GUARD_ESCALATE_AT=${JSON.stringify(escalateRaw)} yields no tiers → rule-c disabled`,
				);
			}
		}
		logger(
			`[repeat-guard] loaded (consec=${thresholds.consec} count=${thresholds.count} maxInjects=${thresholds.maxInjects} escalateAt=[${thresholds.escalateAt.join(",")}] maxEscalations=${thresholds.maxEscalations} blockAt=${thresholds.blockAt} blockMax=${thresholds.blockMax} maxReflects=${thresholds.maxReflects} template=${callOptions().templating} readonly=${callOptions().readonly} observe=${observe()})`,
		);
	}
}
