// LingCode 输出异常守卫 —— 检测/净化/重建/重试策略核心(可多实例工厂)。
// 挂载形态有二, 逻辑同源(见 index.ts):
//   main 会话: 经 output_check 事件(runner.emitOutputCheck);
//   子代理 AgentSession(noExtensions)与单发 LLM 调用: 经 output-guard bridge(core 管道, 模型无关)。
//
// 行为综述: 对 finalMessage 先做净化(删孤立 think 闭标签 + 剥离编码损坏字符 + 压缩连续 7+ 换行),
// 再判断是否需重试/重建。重试条件: textual tool call(stopReason=toolUse 且无结构化块[定义性, 近零误报]
// 或 文本态方括号/tool_call 标签/JSON 计划命令, 扫 text+thinking) / think-only 空输出(stop 且无可视 text[空/全空白], 有无 thinking 块均算) /
// 早停未执行(stop 且声明了未执行的下一步动作) / 文本整行重复 / reasoning 整行重复
// (均 同一非空行>10 且占比>20%) / 重复字符连续≥50(排除 - = /) / 编码重度损坏(剥离后过短或坏字符≥5)。
// reasoning(thinking) 重复指 reason 退化(口号/整句反复); 仅检测不净化。退化检测面 has toolCall 分支
// 全量, no toolCall 分支补齐 编码重度/reasoning 整行重复/unit-run(除 toollike 外均仅 sr=stop —— toolUse 归文本态工具调用、length 按形态二分见下)。
// unit-run 单元连跑: text/thinking 内 1–3 字符单元(含空白分隔)连续 ≥50 次(连跑 ≥100 字符), silent 重采。
// 典型退化形态(" —"/⚡/单字连跑与 hmm/em-dash 刷屏)的常见指纹, 行级整行重复检测抓不到
// 的行内形态; ≥100 字符兜住正当分隔线(惯例 ≤80)。判据 (.{1,3})\1{49,}(分隔符随单元并入)。
// length 截断(输出被 max_output 打断)走 length 重试/净化, 按形态分两支(判据: 正文是否为空):
//   有正文 → resume-guided 重采: 保留截断 assistant(含 thinking, keepThinking) + 追加续写提示(
//     "Output token limit hit. Resume directly / pick up mid-thought / break smaller");
//   正文为空 + 有 thinking(thinking-only, 预算被思考吃满) → 不保留思考 + "停思考、产出可见结果"提示
//     (该形态本可由服务端续写思考块, 本 provider 链无此能力, 见 buildThinkingOnlyLengthHint);
//   lengthMax 耗尽 + 仍无可视输出 → 关思考直出兜底轮 ×lengthThinkingOff(=1): 决策带 thinkingOff, agent-loop
//     把该次 re-sample 请求的 reasoning 置 undefined(qwen 链 enable_thinking=false / zai 链 thinking disabled),
//     切断病灶通道作为最后一次杠杆 —— 仅换措辞的 hint 效果有限(同形态会反复出现), 不再依赖措辞; 仅该请求
//     生效, 下一 turn reasoning 恢复;
//   兜底轮再耗尽 → 有正文: accept 进主循环并落 length-exhausted 遥测, 由 _checkCompaction 接力
//     (run 终局信号: agent_settled.runEndReason=length); 无可视输出(纯 thinking / 空壳): 落
//     length-exhausted-placeholder 并提交 "(no content)" 尾块, 不裸 accept;
//     有 toolCall 不重试, 交 agent-loop failToolCallsFromTruncatedMessage 回 toolResult 让模型重发。
//
// think-only 空输出阶梯: 无主循环处理的版本只在
// 回传前 normalize 清洗; 主循环一次性 isMeta nudge(thinkingOnlyNudged 状态位,
// 再犯 nudge_exhausted)。此处 sr=stop 且 text 块空/全空白 → guided 一次(nudge 提示) → silent
// 重采(共享 silent 预算, x-resample 盐避免命中网关相同请求缓存) → 再犯终局 accept + "(no content)" 尾块占位
// (保 thinking 块, 不尾挂 thinking)。guided 的 badAssistant content=[] 在 openai-completions(无 content
// 无 tool_calls 整条丢)/anthropic(空 blocks 不下发)两链均被丢, 等效 clean-nudge 形态(不回放死 thinking),
// agent-loop 契约零改动。终局占位服务于两条 wire 约束:
// "API doesn't allow assistant messages to end with thinking" 与 "(no content)" 占位。
//
// toollike 泄漏处置(确定性重建优先, 不再"重试优先"):
//   1. 正文含可解析的完整 <tool_call> 框架(闭合 + args 完整) → 确定性重建为结构化 toolCall 提交执行
//      (框架前普通文本保留为 content; 名字不在会话工具表也重建 —— unknown-tool error toolResult 一轮教会模型,
//      泄漏的工具名也可能不在当前会话的工具表里; 重建不占重试预算);
//   2. 解析失败 → guided retry(重试前记录指纹);
//   3. retry 产物与上次异常指纹相同(原样复发) → 不再重试, in-place 剥离框架文本兜底;
//   4. 预算耗尽 → 剥离兜底(至少不让裸框架留在会话误导后续轮), 无框架文本可剥才原样放行。
//
// 净化总应用(返回 {message: 净化后}); 重试返回 {retry:true}(丢弃重采)。各情况次数限制在实例内自管
// (silentMax=prematureMax=repetitionMax=1, toollikeMax=2[相似即停优先于预算], lengthMax=2[resume-guided],
//  lengthThinkingOff=1[无可视输出耗尽后的关思考直出轮]),
// agent-loop 只据 {retry,retryHint,keepThinking,thinkingOff} 执行 silent(相同 messages)/guided/accept。
// 检测/重试顺序与 per-turn 计数全在 handler 实例(按 messageLength 判 turn 边界)。guided 重采产物与首轮同等。
// observe 模式: env LINGCODE_OUTPUT_ANOMALY_OBSERVE=1 时只 log 命中标签+evidence, 不重试不净化(用于只记录不干预的误报分析)。
// 日志走注入 logger(默认 logExtensionTelemetry, 落 ~/.lingcode/logs/..., 不进终端), 每行带 session 维度。
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { OutputGuardCheckResult } from "@earendil-works/pi-coding-agent";
import { parseLiteralToolCalls, stripLiteralToolCallFrameworks } from "./parse.ts";

type Logger = (line: string) => void;

export interface OutputGuardBudgets {
	silent: number;
	toollike: number;
	premature: number;
	repetition: number;
	length: number;
	/** think-only 空输出的 guided 预算(只 nudge 一次, thinkingOnlyNudged 状态位)。 */
	thinkingOnly: number;
	/** length 无可视输出耗尽后的"关思考直出"兜底轮预算(决策带 thinkingOff → agent-loop 该次请求 reasoning=undefined)。 */
	lengthThinkingOff: number;
}

export interface OutputGuardHandlerOptions {
	/** 日志 session 维度: main 会话传 "main", bridge 路径传 sessionId 前 8 位。 */
	sessionLabel?: string;
	/** 日志注入(测试); 缺省不输出。index.ts 传入 logExtensionTelemetry。 */
	logger?: Logger;
	/** 预算覆盖; 缺省用默认值。 */
	budgets?: Partial<OutputGuardBudgets>;
}

/** 与 agent-loop onAssistantResponse ctx 对齐(不含 bridge 附加的 sessionId)。 */
export interface OutputGuardTurnContext {
	signal?: AbortSignal;
	messageLength?: number;
}

/** 决策形状 = core 桥的 canonical OutputGuardCheckResult(四处 lockstep 手抄
 *  收敛 —— 字段契约/白名单语义单一来源;本文件此前独立声明五字段, 增改漂移无类型错误可拦)。 */
export type OutputGuardDecision = OutputGuardCheckResult;

// ── 内容块工具(不动 toolCall/thinking, 只处理 text) ─────────────────────────────

interface ContentBlockLike {
	type?: string;
	text?: string;
	thinking?: string;
}

export function isAssistantMessage(msg: unknown): msg is AssistantMessage {
	return !!msg && typeof msg === "object" && (msg as { role?: string }).role === "assistant";
}

function hasToolCall(msg: AssistantMessage): boolean {
	const c = msg.content;
	return Array.isArray(c) && c.some((b) => b && b.type === "toolCall");
}

function contentText(msg: AssistantMessage): string {
	const c: ContentBlockLike[] = Array.isArray(msg.content) ? msg.content : [];
	return c
		.filter((b) => b && b.type === "text")
		.map((b) => b.text ?? "")
		.join("");
}

// 提取 reasoning(thinking) 文本: content 里 type=thinking 块的 .thinking 拼接;
// 兜底顶层 reasoning_content(部分 provider/replay 路径)。仅用于重复检测, 不净化(思考流换行有意义)。
function reasoningText(msg: AssistantMessage): string {
	const c: ContentBlockLike[] = Array.isArray(msg.content) ? msg.content : [];
	let out = c
		.filter((b) => b && b.type === "thinking")
		.map((b) => b.thinking ?? "")
		.join("");
	if (!out) {
		// 兜底顶层 reasoning_content(部分 provider/replay 路径; 排除 toolCall 参数结构)
		const rc = (msg as unknown as { reasoning_content?: unknown }).reasoning_content;
		if (typeof rc === "string") out = rc;
	}
	return out;
}

// 编码损坏检测面: 只扫 text 块 + thinking 块(模型本轮产出), 不扫 toolCall 参数(bash 命令正当引用 mojibake 会误报)。
function surfacesText(msg: AssistantMessage): string {
	const t = contentText(msg);
	const r = reasoningText(msg);
	return r ? `${t}\n${r}` : t;
}

function textPreview(msg: AssistantMessage, n: number): string {
	return contentText(msg).slice(0, n).replace(/\n/g, "\\n");
}

// ── think 标签净化 ────────────────────────────────────────────────────────────

// think 开/闭标签用 String.fromCharCode 组装, 避免源码出现裸尖括号标签
const TO = `${String.fromCharCode(60)}think${String.fromCharCode(62)}`;
const TC = `${String.fromCharCode(60)}/think${String.fromCharCode(62)}`;

// 孤立 think 闭标签剥离(深度配对容忍嵌套)。
export function stripOrphanThinkClose(text: string): string {
	let depth = 0;
	let result = "";
	let i = 0;
	while (i < text.length) {
		const open = text.indexOf(TO, i);
		const close = text.indexOf(TC, i);
		if (open === -1 && close === -1) {
			result += text.slice(i);
			break;
		}
		if (open !== -1 && (close === -1 || open < close)) {
			result += text.slice(i, open) + TO;
			depth++;
			i = open + TO.length;
		} else {
			result += text.slice(i, close);
			if (depth > 0) {
				depth--;
				result += TC; // 配对闭标签保留
			}
			// depth===0: 孤立闭标签(无 opener) → 丢弃
			i = close + TC.length;
		}
	}
	return result;
}

// 编码损坏字符: 替换字符 U+FFFD / NUL / UTF-8 被误读成 Latin-1 的乱码前缀(Ã. / Â. / â€ / ð. / ï¿½)。
// 只做剥离(零 token), 不重试——除非剥到正文过短(见 detectEncodingHeavy)。
const BAD_CHAR_RE = /�|\x00|Ã[\s\S]|Â[\s\S]|â€|ð[\s\S]|ï¿½/g;
function stripBadChars(text: string): string {
	return text.replace(BAD_CHAR_RE, "");
}
function countBadChars(text: string): number {
	return (text.match(BAD_CHAR_RE) || ([] as string[])).length;
}

// 净化: 剥离孤立 think 闭标签 + 剥离编码损坏字符 + 连续 7+ 换行压成 1。
// 换行阈值从 2 收到 7、去掉 trim: 2 会把正常 markdown 段落空行一并压掉, 会话史(in-session 副本)与 raw 流
// 逐字节分叉, 正常产出会被伪造成分叉。
// ≤6 的连续换行是正当排版, 不动; ≥7 才是空行刷屏形态。尾部换行无害, trim 只会额外制造 diff。
export function sanitizeText(text: string): string {
	return stripBadChars(stripOrphanThinkClose(text)).replace(/\n{7,}/g, "\n");
}

// 净化 message: 仅改 text 块, toolCall/thinking 不动。返回新对象(不 mutate 原 message)。
export function sanitizeMessage(msg: AssistantMessage): AssistantMessage {
	if (!Array.isArray(msg.content)) return msg;
	const content = msg.content.map((b) => (b && b.type === "text" ? { ...b, text: sanitizeText(b.text ?? "") } : b));
	return { ...msg, content };
}

/** 单发调用(compaction summarization 等不经过 agent-loop 的路径)的净化: 仅 text 块,
 * 有改动返回净化后 message(调用方须替换), 无改动返回 undefined。 */
export function sanitizeAssistantForOneShot(msg: AssistantMessage, logger?: Logger): AssistantMessage | undefined {
	if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return undefined;
	const origText = contentText(msg);
	const sanitized = sanitizeMessage(msg);
	if (contentText(sanitized) === origText) return undefined;
	logger?.(
		`[output-anomaly] sanitized newline/think/encoding (one-shot summarization). session=summarization responseId=${msg.responseId ?? "n/a"} preview=${JSON.stringify(textPreview(msg, 80))}`,
	);
	return sanitized;
}

/** 把内容 text 收敛为单个 text 块(首个 text 块保留位置并承载全文, 其余 text 块并入丢弃;
 *  thinking/toolCall 块原样保留)。用于剥离/重建后的提交, 避免多 text 块时重复正文。 */
function withSingleText(msg: AssistantMessage, text: string): AssistantMessage {
	if (!Array.isArray(msg.content)) {
		return { ...msg, content: [{ type: "text", text }] };
	}
	let placed = false;
	const content: AssistantMessage["content"] = [];
	for (const b of msg.content) {
		if (b && b.type === "text") {
			if (!placed) {
				content.push({ ...b, text });
				placed = true;
			}
		} else {
			content.push(b);
		}
	}
	if (!placed && text.length > 0) content.push({ type: "text", text });
	return { ...msg, content };
}

// ── 重复检测 ─────────────────────────────────────────────────────────────────

// 整行重复检测: 同一非空行最大重复次数
function maxLineRepetition(text: string): number {
	const lines = text.split("\n").filter((l) => l.trim().length > 0);
	if (lines.length === 0) return 0;
	const counts = new Map<string, number>();
	for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
	return Math.max(...counts.values());
}

// 整行重复占比: 在出现≥2次的行里取 max(行长×次数) / text 长度。
// 取重复行里占比最大者, 而非仅看重复次数最多的行: 短口号行可能重复次数最多但占比低,
// 另有一句长文本重复次数略少却占比更高, 只看次数会漏判。
function repeatedLineRatio(text: string): number {
	const lines = text.split("\n").filter((l) => l.trim().length > 0);
	if (lines.length === 0 || text.length === 0) return 0;
	const counts = new Map<string, number>();
	for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
	let maxRatio = 0;
	for (const [line, count] of counts) {
		if (count < 2) continue; // 非重复行不计
		const r = (line.length * count) / text.length;
		if (r > maxRatio) maxRatio = r;
	}
	return maxRatio;
}

// ── 文本态工具调用检测 ────────────────────────────────────────────────────────

// 文本态工具调用检测, 两路信号:
//   (1) stopReason=toolUse 且无结构化块 —— 定义性的"想调工具却写成文本", 在 !isTool 分支作主触发(近零误报);
//   (2) 文本态伪调用标记: 方括号 [Tool call: x] + tool_call XML 标签(HF/hermes 文本态工具调用形态),
//       兜 sr==="stop" 的边角文本调用。只认 tool_call 一种 —— 刻意不匹 function_calls / invoke / parameter 等宽 XML
//       (裸 parameter 标签在讲 API 的正文里会误报); tool_call 围栏是"模型把工具调用写成文本"的特有形态, 近零误报。
//   尖括号用 char 组装, 与 think 标签同, 避免源码裸尖括号标签。
const TOOLLIKE_BRACKET_RE = /\[Tool call:\s*[a-zA-Z]/i; // [Tool call: bash] 等方括号伪工具调用(文本态)
const TOOLLIKE_XML_RE = new RegExp(`${String.fromCharCode(60)}\\/?tool_call\\b`, "i"); // tool_call 开/闭标签(HF/hermes 文本态)
const JSON_COMMANDS_RE = /["'](?:commands?|keystrokes)["']\s*:\s*["'[{]/i; // JSON 计划命令({"commands":[{keystrokes:"..."}]} 写成文本而非 toolCall)
// JSON 计划面开场门(误报收紧): 已知真阳均为"整条输出退化为纯计划文档"——正文直接以 { 或 [ 开场。
// 散文中段引用 "commands"/"keystrokes" 键的正常终答(文档示例/协议说明, 必有散文引出)不满足开场 → 不误报。
// 带言语前言的计划正文("Plan: / 我来执行:\n{...}")被此门保守放行, 那类"声明动作却停"的形状归早停弱意图面; 刻意不求全。
const JSON_PLAN_OPEN_RE = /^\s*[{[]/;

// 命中即 toollike([Tool call:] 方括号 或 tool_call XML 标签 或 JSON 计划命令)。返回 boolean 供分支判定与日志标注。
// 注: 主触发是 stopReason=toolUse, 本函数仅文本形态兜底(主要兜 sr==="stop" 的边角)。
// bracket/tool_call 面扫 text+thinking: 伪调用标记泄漏进 reasoning 块时同样属于"想调工具却写成文本"。
// JSON 计划命令面刻意只扫 text: draft-JSON 在 thinking 里极常见(草稿/反例/修正回放), 扫 thinking 会误报。
function detectToolCallLike(text: string, thinking?: string): boolean {
	const surf = thinking ? `${text}\n${thinking}` : text;
	if (!surf) return false;
	if (TOOLLIKE_BRACKET_RE.test(surf) || TOOLLIKE_XML_RE.test(surf)) return true;
	return JSON_COMMANDS_RE.test(text) && JSON_PLAN_OPEN_RE.test(text);
}

function buildToolLikeHint(): string {
	return "The previous response set its finish reason to tool_calls (or wrote tool-call syntax as plain text — shell commands, fenced tool blocks, or a tool_call XML tag) but emitted no structured toolCall block. Regenerate: keep plain text for natural-language remarks to the user only, and re-issue every executable action (shell commands, file reads/writes, searches) as a proper structured toolCall block. Never inline commands, tool-call syntax, or tool tags as text.";
}

// ── 早停未执行 ───────────────────────────────────────────────────────────────

// 早停未执行(stop 且声明了下一步动作却没执行): 识别英文与中文的"下一步动作"意图。
// 门: stopReason==="stop" 且无 toolCall(终轮纯文本)。strict 形状见 detectPrematureStop。
const PREMATURE_MIN_LEN = 240;
const ACTION_INTENT_RE =
	/(?:^|\n|[.!?]\s+)[ \t]*(?:now\s+)?(?:(?:let me|i need to|i should|i(?:'ll| will)|next,? i(?:'ll| will)?)\s+(?:also\s+|now\s+|first\s+)?(?:check|inspect|read|look|run|test|build|implement|modify|edit|write|create|fix|try|verify|investigate|remove)|(?:让我|我来|我需要|我应该|接下来我|我先|我会|我将)[ \t]*(?:先|现在|也)?[ \t]*(?:检查|查看|运行|测试|编辑|修改|写入|创建|修复|尝试|验证|查找|看看|删除))/i;
const INTENT_TAIL_RE =
	/(?:let me|i need to|i should|i(?:'ll| will)|让我|我来|我需要|我应该|我会|我将)[^.!?\n。]{0,180}[.:。：]?\s*$/i;

function detectPrematureStop(text: string): boolean {
	if (!text) return false;
	if (!ACTION_INTENT_RE.test(text)) return false;
	return (
		text.endsWith(":") ||
		text.endsWith("：") ||
		text.endsWith("...") ||
		text.endsWith("…") ||
		INTENT_TAIL_RE.test(text) ||
		text.length < PREMATURE_MIN_LEN
	);
}

function buildPrematureStopHint(): string {
	return "The previous response announced an action you were about to take (e.g. let me check ... / 我来检查 ...) but then stopped without executing it. Regenerate: either issue that action through a standard toolCall block, or drop the announcement and give a complete, finished reply.";
}

// ── think-only 空输出(主循环 nudge 阶梯) ────────────────────
//
// 判定面(no-toolCall 分支, 仅 sr==="stop"): 无可视输出 —— text 块空/全空白(有无 thinking 块均算, 日志按
// hasThinking 分子类)。主循环判定: end_turn/stop_sequence 且整 turn 无 text.trim().length>0
// (仅 thinking/redacted_thinking) → 注 isMeta 用户消息, thinkingOnlyNudged 状态位只 nudge 一次
function buildThinkingOnlyHint(): string {
	return "[Your previous response had no visible output. Please continue and produce a user-visible response.]";
}

// 终局占位提交: 末尾追加 "(no content)" text 块。thinking 块保留供上下文; 尾块保证 content 非空且不尾挂
// thinking —— openai-completions 对无 content 无 tool_calls 的 assistant 整条丢弃(静默丢历史),
// anthropic 不收尾挂 thinking 的 assistant(这正是该 400 的修复来源)。
function withNoContentPlaceholder(msg: AssistantMessage): AssistantMessage {
	const content = Array.isArray(msg.content) ? [...msg.content] : [];
	content.push({ type: "text", text: "(no content)" });
	return { ...msg, content };
}

// ── length 截断 ─────────────────────────────────────────────────────────────

// length 截断的续写提示: 与 N11/toollike 的 guided 提示不同, 这里是"接续被截断的输出"而非"纠正协议退化"; 配合 keepThinking 保留截断 thinking。
function buildLengthResumeHint(): string {
	return "Output token limit hit. Resume directly — no apology, no recap of what you were doing. Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces.";
}

// thinking-only length(正文为空 + 有 thinking): 整轮输出预算被思考吃满, 一个可见字符都没产出 —— 与"正文中被截断"
// 是两种形态。服务端续写思考块的能力在 openai-completions 链上不存在, 故此处用可移植的替代:
//   1) 不保留截断思考(keepThinking=false) —— 截断的思考正是烧掉预算的东西, 回灌会诱使下一轮继续跑飞
//      (且 openai-completions 会把 thinking-only assistant 整条丢弃, 保留与否在 wire 上无差别);
//   2) 提示改为"停思考、先产出可见结果"(见 buildThinkingOnlyHint)。
// 第 2 次重采用更硬的措辞: 既给第二次真正不同的杠杆, 也保证 body 与第 1 次不同(第 1 次是唯一一次可能逐字节重复的)。
// 边界: 只在"正文为空"时走本分支; 带正文的 length(如文本态 tool_call 泄漏)仍归 toollike/resume 语义。
function buildThinkingOnlyLengthHint(attempt: number): string {
	return attempt <= 1
		? "[Your previous response hit the output token limit while thinking and produced no visible output. Stop reasoning and produce the user-visible result now — a short answer or a single toolCall.]"
		: "[No visible output again: the output budget was consumed by reasoning. Do not keep thinking — emit the smallest useful visible result now (one short sentence or one toolCall).]";
}

// 关思考直出兜底轮(length 无可视输出耗尽后, 决策带 thinkingOff): 模型侧思考被请求级硬关(qwen 链 wire 参数
// enable_thinking=false), 与 hint 重采的本质区别在于换掉整个解码空间 —— hint 只换措辞(同形态会反复
// 出现), 关思考直接切断病灶通道。回灌语义与 thinking-only length 一致: badAssistant 仍
// assistantTextOnly(空壳在 wire 上整条丢), 不回灌截断思考。文案在下文决策处内联(单调用点)。

// ── 重复字符/编码重度/巨量重复 ───────────────────────────────────────────────

// 重复字符刷屏: 非空非词字符连续 ≥50 次, 排除 - = /。
// matchAll 续扫: 首个被豁免连跑(- = /)不遮蔽后续退化连跑(如 -×60 行后跟 *×60)。
const REPEATED_CHAR_RUN_RE = /([^\s\w])\1{49,}/g;
function detectRepeatedCharRun(text: string): boolean {
	if (!text) return false;
	for (const m of text.matchAll(REPEATED_CHAR_RUN_RE)) {
		if (!"-=/".includes(m[1] ?? "")) return true;
	}
	return false;
}

// 编码重度损坏: 剥离 bad char 后正文过短(<40)或坏字符绝对数 ≥5。
function detectEncodingHeavy(badCount: number, sanLen: number): boolean {
	return badCount > 0 && (badCount >= 5 || sanLen < 40);
}

function buildEncodingHint(): string {
	return "The previous response contains corrupted characters — replacement characters or invalid byte sequences (mojibake). Regenerate using only valid, readable characters; do not output garbled or corrupted byte sequences.";
}

// unit-run 单元连跑(退化输出的常见指纹): text/thinking 内 1–3 字符单元连续 ≥50 次(连跑 ≥100 字符)。
// 分隔符可并入单元(" —"×N、"hmm " 除外 —— 词级单元 >3 字符不在本检测内), 行内形态行级整行重复检测抓不到。
// ≥100 字符阈值兜住正当分隔线/装饰(惯例 ≤80); 连续空白 ≥100 同样判退化(spam 的一种)。
// matchAll 续扫: 首个 <100 的短连跑(仅单字符单元 50–99 次)不遮蔽后续 ≥100 连跑。
const UNIT_RUN_RE = /(.{1,3})\1{49,}/g;
function detectUnitRun(text: string): boolean {
	if (!text) return false;
	for (const m of text.matchAll(UNIT_RUN_RE)) {
		if (m[0].length >= 100) return true;
	}
	return false;
}

// 巨量重复检测: 正文词级刷屏退化(同一句/同一词反复重述, 行级往往各异 → 整行精确匹配抓不到)。
// 指标: uniqueRatio = unique 词数 / 总词数; maxRatio = 最高频词字符数 / 总词符数。退化输出与正常文本在该指标上差异显著。
// 三条件(且)以降误报: 正文足够长, uniqueRatio<0.2, maxRatio>0.15。
function detectMassiveRepetition(text: string): boolean {
	if (!text || text.length < 10000) return false;
	const tokens = text.match(/[A-Za-z0-9_]+/g);
	if (!tokens || tokens.length < 2000) return false;
	const counts = new Map<string, number>();
	let totalChars = 0;
	for (const t of tokens) {
		counts.set(t, (counts.get(t) ?? 0) + 1);
		totalChars += t.length;
	}
	let maxChars = 0;
	for (const [t, c] of counts) maxChars = Math.max(maxChars, t.length * c);
	const uniqueRatio = counts.size / tokens.length;
	return uniqueRatio < 0.2 && maxChars / totalChars > 0.15;
}

function buildRepetitionHint(): string {
	return "The previous response repeats the same phrase over and over and adds no new information. Regenerate: give one clear, non-repeating reply; if an action is needed, issue it through a standard toolCall block. Do not loop the same sentence or word.";
}

// ── toollike 指纹(同 turn 重试原样复发检测) ─────────────────────────────────

function textFingerprint(text: string): string {
	let h = 5381;
	for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
	return `${text.length}:${(h >>> 0).toString(16)}`;
}

// ── 字面量框架 → 结构化 toolCall 重建 ───────────────────────────────────────

// 合成 toolCall 块: 保留原 stopReason/responseId/usage/thinking; content = thinking 块 + 框架前普通文本 + 合成调用。
// id 用 guard-<rid>-<n> 前缀, 与 provider 侧 call_* 形态区分便于归因。
function buildRebuiltMessage(
	msg: AssistantMessage,
	remainder: string,
	calls: Array<{ name: string; args: Record<string, unknown> }>,
): AssistantMessage {
	const rid = msg.responseId ?? "rebuilt";
	const toolCallBlocks = calls.map((c, i) => ({
		type: "toolCall" as const,
		id: `guard-${rid}-${i}`,
		name: c.name,
		arguments: c.args,
	}));
	const baseContent = Array.isArray(msg.content) ? msg.content : [];
	const thinking = baseContent.filter((b) => b && b.type === "thinking");
	const textBlock = remainder.length > 0 ? [{ type: "text" as const, text: remainder }] : [];
	return { ...msg, content: [...thinking, ...textBlock, ...toolCallBlocks] };
}

// ── 工厂 ────────────────────────────────────────────────────────────────────

interface GuardTurnState {
	lastLen: number;
	silentUsed: number;
	toollikeUsed: number;
	prematureUsed: number;
	repetitionUsed: number;
	lengthUsed: number;
	/** think-only 空输出 guided 次数(只 nudge 一次)。 */
	thinkingOnlyUsed: number;
	/** length 无可视输出耗尽后的关思考直出兜底轮次数(独立预算, 不与 lengthUsed 共享计数)。 */
	lengthThinkingOffUsed: number;
	/** 同 turn 上一次 toollike 异常的指纹(相同 = guided retry 原样复发, 直接剥离兜底)。 */
	lastToollikeFingerprint: string | undefined;
}

/**
 * 创建一个 guard 处理实例(自身维护 per-turn 重试计数)。
 * 两条挂载路径共用: output_check 事件(index.ts 适配 event → (message, ctx))与 output-guard bridge(直接匹配本签名)。
 */
export function createOutputGuardHandler(
	options: OutputGuardHandlerOptions = {},
): (message: AssistantMessage, ctx: OutputGuardTurnContext) => OutputGuardDecision | undefined {
	const sessionLabel = options.sessionLabel ?? "main";
	const log = options.logger;
	const budgets: OutputGuardBudgets = {
		silent: options.budgets?.silent ?? 1,
		toollike: options.budgets?.toollike ?? 2,
		premature: options.budgets?.premature ?? 1,
		repetition: options.budgets?.repetition ?? 1,
		length: options.budgets?.length ?? 2,
		thinkingOnly: options.budgets?.thinkingOnly ?? 1,
		lengthThinkingOff: options.budgets?.lengthThinkingOff ?? 1,
	};
	// per-turn 状态: turn 边界由 messageLength(=context.messages.length) 判定 —— 同 turn 内 silent/guided 重采
	// messageLength 不变(重采不 push context.messages, 直到 accept 才 push); 新 turn 递增(runLoop 把上 turn 的
	// assistant+toolResults push 进 context.messages) → 不等则重置计数。
	let st: GuardTurnState = {
		lastLen: -1,
		silentUsed: 0,
		toollikeUsed: 0,
		prematureUsed: 0,
		repetitionUsed: 0,
		lengthUsed: 0,
		thinkingOnlyUsed: 0,
		lengthThinkingOffUsed: 0,
		lastToollikeFingerprint: undefined,
	};

	return (message, ctx) => {
		const msg = message;
		if (!msg || msg.role !== "assistant") return undefined;
		const sr = msg.stopReason;
		if (sr === "error" || sr === "aborted") return undefined; // 网络错误非输出异常, 不重试/不净化
		const observe = process.env.LINGCODE_OUTPUT_ANOMALY_OBSERVE === "1";
		const rid = msg.responseId ?? "n/a";
		const sessionBit = `session=${sessionLabel}`;

		// turn 边界: messageLength 变化 → 新 turn, 重置各情况计数(同 turn 重采不变, 新 turn 递增)
		const len: number = ctx?.messageLength ?? 0;
		if (len !== st.lastLen) {
			st = {
				lastLen: len,
				silentUsed: 0,
				toollikeUsed: 0,
				prematureUsed: 0,
				repetitionUsed: 0,
				lengthUsed: 0,
				thinkingOnlyUsed: 0,
				lengthThinkingOffUsed: 0,
				lastToollikeFingerprint: undefined,
			};
		}

		const origText = contentText(msg);
		const sanitized = sanitizeMessage(msg);
		const sanText = contentText(sanitized);
		const sanitizedChanged = sanText !== origText;
		if (sanitizedChanged) {
			log?.(
				`[output-anomaly] sanitized newline/think/encoding ${observe ? "[observe] " : ""}(in-place). ${sessionBit} responseId=${rid} preview=${JSON.stringify(textPreview(msg, 80))}`,
			);
		}

		// 统一决策(不区分是否 guided 重采产物): 按当前退化类型 + 各情况剩余次数决策。guided 重采产物与首轮同等。
		const isTool = hasToolCall(sanitized);
		// 编码损坏/unit-run 检测面: 只扫 text+thinking(模型本轮产出), 不扫 toolCall 参数(bash 正当引用乱码会误报)。
		const surfaces = surfacesText(msg);
		const badCount = countBadChars(surfaces);
		let decision: OutputGuardDecision | undefined;
		let tag = "accept";
		let thinkOnlyHasThinking = false; // think-only 子类(有无 thinking 块), 供计数日志

		if (!isTool) {
			// 无 toolCall: toollike(重建 → 相似剥离 → guided) → think-only(无可视输出阶梯) → 早停(stop+行动意图)
			// → 编码重度/reasoning 整行重复(stop, 补齐检测面) → length 截断 resume → 放行。
			if (sr === "toolUse" || detectToolCallLike(sanText, reasoningText(sanitized))) {
				const parsed = parseLiteralToolCalls(sanText);
				const completeCalls = parsed.calls.filter((c) => c.complete && c.name);
				if (completeCalls.length > 0) {
					// 确定性重建, 优先于 guided retry(调用静默丢失的根因兜底; 不占重试预算)。
					// 名字不在会话工具表也重建: 执行层 unknown-tool error toolResult 一轮教会模型(泄漏的工具名常
					// 不在当前会话的工具表里, 硬筛表名会废掉重建)。
					tag = "toollike-rebuild";
					const rebuilt = buildRebuiltMessage(sanitized, parsed.remainder, completeCalls);
					log?.(
						`[output-anomaly] ${tag} — rebuilt ${completeCalls.length} call(s): ${completeCalls.map((c) => c.name).join(",")}. ${sessionBit} responseId=${rid} preview=${JSON.stringify(textPreview(sanitized, 160))}`,
					);
					decision = { message: rebuilt };
				} else {
					const fp = textFingerprint(sanText);
					const similarToLast = st.lastToollikeFingerprint !== undefined && st.lastToollikeFingerprint === fp;
					if (similarToLast || st.toollikeUsed >= budgets.toollike) {
						// 相似即停优先于预算 —— retry 产物与上次异常逐字节一致(再要一次无效),
						// 或预算耗尽 → in-place 剥离框架文本兜底(无框架文本可剥才放行原净化结果)。
						tag = similarToLast ? "toollike-similar-stripped" : "toollike-stripped";
						const stripped = stripLiteralToolCallFrameworks(sanText);
						if (stripped !== sanText) {
							log?.(
								`[output-anomaly] ${tag} — strip fallback(retry reproduction or budget exhausted). ${sessionBit} responseId=${rid} preview=${JSON.stringify(textPreview(sanitized, 160))}`,
							);
							decision = { message: withSingleText(sanitized, stripped) };
						}
					} else {
						st.toollikeUsed++;
						st.lastToollikeFingerprint = fp;
						tag = "toollike-guided";
						decision = { retry: true, message: sanitized, retryHint: buildToolLikeHint() };
					}
				}
			} else if (sr === "stop" && sanText.trim().length === 0) {
				// think-only 空输出阶梯: guided 一次(nudge 文案) → silent 重采(共享 silent 预算) → 终局
				// "(no content)" 尾块占位提交。此前该形态全分支漏过 → accept → turn 无产出结束(runLoop 无
				// toolCall 即收, agent_end): 产出为零(无文件改动) / 用户空响应。guided 的 badAssistant content=[]
				// 被两条 provider 链丢弃(见 withNoContentPlaceholder 注), 等效 clean-nudge(不回放死 thinking)。
				thinkOnlyHasThinking = reasoningText(sanitized).trim().length > 0;
				if (st.thinkingOnlyUsed < budgets.thinkingOnly) {
					st.thinkingOnlyUsed++;
					tag = "think-only-guided";
					decision = { retry: true, message: sanitized, retryHint: buildThinkingOnlyHint() };
				} else if (st.silentUsed < budgets.silent) {
					// silent 共享 silent 预算(与 line-r2/reason-r2 同理由: 每 turn 有限次静默重采)。
					st.silentUsed++;
					tag = "think-only-silent";
					decision = { retry: true, message: sanitized };
				} else {
					tag = "think-only-placeholder";
					log?.(
						`[output-anomaly] ${tag} — terminal commit (no visible output persists; nudge/silent spent; "(no content)" tail block, not trailing-thinking). ${sessionBit} responseId=${rid} hasThinking=${thinkOnlyHasThinking} preview=${JSON.stringify(textPreview(sanitized, 80))}`,
					);
					decision = { message: withNoContentPlaceholder(sanitized) };
				}
			} else if (sr === "stop" && detectPrematureStop(sanText)) {
				if (st.prematureUsed < budgets.premature) {
					st.prematureUsed++;
					tag = "premature-guided";
					decision = { retry: true, message: sanitized, retryHint: buildPrematureStopHint() };
				} else {
					tag = "premature-exhausted";
				}
			} else if (sr === "stop") {
				// no toolCall 分支检测面补齐: 编码重度 / reasoning R2, 与 has-toolCall 分支同款预算/提示/silent 共享。
				// 仅门在 sr=stop: toolUse 已归文本态工具调用、length 优先走 resume 续写(截断流不做退化重采)。
				if (detectEncodingHeavy(badCount, sanText.length)) {
					if (st.repetitionUsed < budgets.repetition) {
						st.repetitionUsed++;
						tag = "encoding-heavy-guided";
						decision = { retry: true, message: sanitized, retryHint: buildEncodingHint() };
					} else {
						tag = "encoding-heavy-exhausted";
					}
				} else if (detectUnitRun(surfaces)) {
					// 同 has-toolCall 分支的 unit-run, silent 预算共享(与 line-r2/reason-r2 同理由)。
					if (st.silentUsed < budgets.silent) {
						st.silentUsed++;
						tag = "unit-run-silent";
						decision = { retry: true, message: sanitized };
					} else {
						tag = "unit-run-exhausted";
					}
				} else {
					const rText = reasoningText(sanitized);
					if (rText) {
						const rRep = maxLineRepetition(rText);
						const rRatio = repeatedLineRatio(rText);
						if (rRep > 10 && rRatio > 0.2) {
							if (st.silentUsed < budgets.silent) {
								st.silentUsed++;
								tag = "reason-r2-silent";
								decision = { retry: true, message: sanitized };
							} else {
								tag = "reason-r2-exhausted";
							}
						}
					}
				}
			} else if (sr === "length") {
				// 无 toolCall 的 length: 正文为空 → thinking-only 形态(预算被思考吃满), 走"停思考、产出可见结果"
				// 提示且不保留思考; 有正文 → 原 keepThinking 续写。
				const thinkingOnlyLength = sanText.trim().length === 0 && reasoningText(sanitized).trim().length > 0;
				if (st.lengthUsed < budgets.length) {
					st.lengthUsed++;
					if (thinkingOnlyLength) {
						tag = "length-thinking-only";
						decision = {
							retry: true,
							message: sanitized,
							retryHint: buildThinkingOnlyLengthHint(st.lengthUsed),
						};
					} else {
						tag = "length-resume";
						// resume-guided: 保留截断 assistant(含 thinking, keepThinking) + 续写提示。
						// agent-loop 用整条 finalMessage 作 badAssistant(不去 thinking), 下轮把截断 thinking 环带回,
						// 模型 "pick up mid-thought" 接续, 而非像旧 length-silent 那样相同 messages 重抽只能靠采样碰运气。
						// 取舍(暂不加 provider 门控, 需模型矩阵): thinking 环带回的收益与 provider 相关, 暂按"全 provider
						// 一律 keepThinking"处理, 后续可按 compat 增 allowlist 门控。
						decision = {
							retry: true,
							message: sanitized,
							retryHint: buildLengthResumeHint(),
							keepThinking: true,
						};
					}
				} else if (sanText.trim().length === 0 && st.lengthThinkingOffUsed < budgets.lengthThinkingOff) {
					// 关思考直出兜底轮: length 引导轮(thinking-only 为"停思考"hint / 空壳为 resume)耗尽仍无可视输出
					// (病灶 = 思考跑飞且劝不动, 非"接续可救"; 空壳的不可见消耗同样来自 reasoning),
					// 唯一没试过的强杠杆是切断通道本身 —— 决策带 thinkingOff, agent-loop 把本次 re-sample 请求的
					// reasoning 置 undefined(qwen 链 enable_thinking=false / zai 链 thinking disabled), 模型只能直出。
					// 走的路线是"跳过而非续完该思考", 可移植(服务端思考续写在本链不存在)。不回灌截断思考(badAssistant 仍 assistantTextOnly → thinking-only
					// 空壳在 wire 上整条丢, 等效 clean nudge), 估计/占位回落均不涉及; override 仅该请求生效;
					// 此轮同时放弃先前 keepThinking 累积段: 兜底轮 accept 不回并孤儿前段(agent-loop 非
					// keepThinking 清空路径, 防错搭)。
					st.lengthThinkingOffUsed++;
					tag = "length-thinking-off";
					log?.(
						`[output-anomaly] ${tag} — request length-thinking-off ${st.lengthThinkingOffUsed}/${budgets.lengthThinkingOff} (reasoning disabled for this re-sample only; length hints ${st.lengthUsed}/${budgets.length} spent with no visible output). ${sessionBit} responseId=${rid} hasThinking=${reasoningText(sanitized).trim().length > 0} preview=${JSON.stringify(textPreview(sanitized, 80))}`,
					);
					decision = {
						retry: true,
						message: sanitized,
						// 关思考直出文案(单调用点按 AGENTS.md"单行单调用 helper 内联"):明说"本轮禁思考"
						// —— 模型不知道自己被关, 明说可避免它在正文里继续铺陈推理步骤。
						retryHint:
							"[Reasoning is disabled for this one response: earlier attempts hit the output token limit without producing a visible result. Respond with the result directly now — a short final answer, or a single toolCall if more input is needed.]",
						thinkingOff: true,
					};
				} else {
					// 预算耗尽(含关思考兜底轮) → 不再重试。有正文: 原样 accept, 显式留痕 —— 这是截断终局的直接前因
					// (三次 thinking-only length 后 accept → turn 无 toolCall → run 结束、无文件改动),
					// 便于据此定位; 终局 run 级信号见 agent_settled.runEndReason。
					// 无可视输出(纯 thinking / 空壳) → 不裸 accept: 该形态 commit 后
					// runLoop 无 tool 即收(无产出), 且 openai-completions 下一轮会把它整条静默丢弃、anthropic
					// 尾挂 thinking 被拒。改提交 "(no content)" 尾块(保留 thinking 块), 与 think-only 终局占位同款;
					// 不保留截断思考继续续写(避免反复续写死循环, 取舍)。
					tag = "length-exhausted";
					if (sanText.trim().length === 0) {
						tag = "length-exhausted-placeholder";
						log?.(
							`[output-anomaly] ${tag} — terminal commit (length budget ${budgets.length} + thinking-off ${st.lengthThinkingOffUsed}/${budgets.lengthThinkingOff} spent + no visible output; "(no content)" tail block, not trailing-thinking). ${sessionBit} responseId=${rid} hasThinking=${reasoningText(sanitized).trim().length > 0} preview=${JSON.stringify(textPreview(sanitized, 80))}`,
						);
						decision = { message: withNoContentPlaceholder(sanitized) };
					}
				}
			}
		} else {
			// 有 toolCall: 退化检测(重复字符 / 编码重度 / 巨量词级刷屏 → guided; 整行重复 / reasoning 整行重复 → silent 兜底)。
			if (detectRepeatedCharRun(sanText)) {
				if (st.repetitionUsed < budgets.repetition) {
					st.repetitionUsed++;
					tag = "repeat-char-guided";
					decision = { retry: true, message: sanitized, retryHint: buildRepetitionHint() };
				} else {
					tag = "repeat-char-exhausted";
				}
			} else if (detectEncodingHeavy(badCount, sanText.length)) {
				if (st.repetitionUsed < budgets.repetition) {
					st.repetitionUsed++;
					tag = "encoding-heavy-guided";
					decision = { retry: true, message: sanitized, retryHint: buildEncodingHint() };
				} else {
					tag = "encoding-heavy-exhausted";
				}
			} else if (detectMassiveRepetition(sanText) && st.repetitionUsed < budgets.repetition) {
				st.repetitionUsed++;
				tag = "massive-rep-guided";
				decision = { retry: true, message: sanitized, retryHint: buildRepetitionHint() };
			} else if (detectUnitRun(surfaces)) {
				// unit-run: 行内单元连跑(退化形态的常见指纹), reason 退化族 → silent 重采, 不净化。
				if (st.silentUsed < budgets.silent) {
					st.silentUsed++;
					tag = "unit-run-silent";
					decision = { retry: true, message: sanitized };
				} else {
					tag = "unit-run-exhausted";
				}
			} else {
				const rep = maxLineRepetition(sanText);
				const ratio = repeatedLineRatio(sanText);
				if (rep > 10 && ratio > 0.2 && st.silentUsed < budgets.silent) {
					st.silentUsed++;
					tag = "line-r2-silent";
					decision = { retry: true, message: sanitized };
				} else {
					// reasoning(thinking) 整行重复: 同一非空行 >10 且占比 >20%。reason 退化。
					// reasoning 只检测不净化, 命中即重采; 与 line-r2 共享 silent 预算(否则 turn 内可无限静默重采)。
					const rText = reasoningText(sanitized);
					if (rText) {
						const rRep = maxLineRepetition(rText);
						const rRatio = repeatedLineRatio(rText);
						if (rRep > 10 && rRatio > 0.2) {
							if (st.silentUsed < budgets.silent) {
								st.silentUsed++;
								tag = "reason-r2-silent";
								decision = { retry: true, message: sanitized };
							} else {
								tag = "reason-r2-exhausted";
							}
						}
					}
				}
			}
		}

		if (observe) {
			if (tag !== "accept" || sanitizedChanged) {
				log?.(
					`[output-anomaly][observe] tag=${tag} hasToolCall=${isTool} sr=${sr ?? ""} badCount=${badCount} ${sessionBit} responseId=${rid} preview=${JSON.stringify(textPreview(sanitized, 120))}`,
				);
			}
			return undefined; // observe: 不重试不净化, 只 log
		}

		if (decision) {
			if (
				tag === "toollike-rebuild" ||
				tag === "think-only-placeholder" ||
				tag === "length-exhausted-placeholder" ||
				tag === "length-thinking-off"
			) {
				// 日志已在分支内打出(rebuild 重建调用名 / 终局占位提交), 不再走 request 计数格式
				return decision;
			}
			if (!tag.startsWith("toollike")) {
				const used =
					tag.startsWith("line-r2-silent") ||
					tag.startsWith("reason-r2-silent") ||
					tag.startsWith("unit-run-silent")
						? `silent ${st.silentUsed}/${budgets.silent}`
						: tag.startsWith("think-only-guided")
							? `thinkingOnly ${st.thinkingOnlyUsed}/${budgets.thinkingOnly} hasThinking=${thinkOnlyHasThinking}`
							: tag.startsWith("think-only")
								? `silent ${st.silentUsed}/${budgets.silent} hasThinking=${thinkOnlyHasThinking}`
								: tag.startsWith("length")
									? `length ${st.lengthUsed}/${budgets.length}${tag === "length-thinking-only" ? " thinkingOnly=true" : ""}`
									: tag.startsWith("premature")
										? `premature ${st.prematureUsed}/${budgets.premature}`
										: tag.startsWith("repeat") || tag.startsWith("encoding") || tag.startsWith("massive")
											? `repetition ${st.repetitionUsed}/${budgets.repetition}`
											: `silent ${st.silentUsed}/${budgets.silent}`;
				log?.(
					`[output-anomaly] ${tag} — request ${used}. ${sessionBit} responseId=${rid} preview=${JSON.stringify(textPreview(sanitized, 160))}`,
				);
			} else {
				// toollike-guided: guided 计数日志(toollike-stripped/-similar 已在分支内打出)
				log?.(
					`[output-anomaly] ${tag} — request toollike ${st.toollikeUsed}/${budgets.toollike}. ${sessionBit} responseId=${rid} preview=${JSON.stringify(textPreview(sanitized, 160))}`,
				);
			}
			return decision;
		}

		// length 预算耗尽(有正文): 本次截断被 accept(不重试)。显式留痕 —— 这是截断终局的直接前因, 与终局
		// run 级信号(agent_settled.runEndReason=length)配对, 可据此筛出该形态。无可视输出的终局已在
		// length-exhausted-placeholder 分支占位提交(不裸 accept)。
		if (tag === "length-exhausted") {
			log?.(
				`[output-anomaly] length-exhausted — accept truncated response (retry budget ${budgets.length} + thinking-off ${st.lengthThinkingOffUsed}/${budgets.lengthThinkingOff} spent). ${sessionBit} responseId=${rid} preview=${JSON.stringify(textPreview(sanitized, 160))}`,
			);
		}

		// 放行: 净化有改动则返回净化后 message 替换 finalMessage; 无改动则 undefined(用原)
		return sanitizedChanged ? { message: sanitized } : undefined;
	};
}
