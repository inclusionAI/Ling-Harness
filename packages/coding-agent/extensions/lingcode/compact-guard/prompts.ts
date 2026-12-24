// compact-guard: lingcode 结构化摘要 prompt 变体。
//
// 相对 pi 原生大纲的差异(全部为增量,不改 stock 段落本身):
//  - "All User Messages" 节:中段用户反馈/意图变化 verbatim 保全(任务首句由
//    anchors.ts 硬保全,两者互补);
//  - "Files and Code Sections" 节 + READ/MODIFIED 标注:lingcode 移除了上游 pi 的机械
//    file-ops 清单(漏 Bash/sed 类改动、工具名大小写不匹配,低价值高预算占位),
//    由摘要正文承担文件改动记录;
//  - Next Steps 尾条:最近任务 verbatim 引用,防任务漂移。
//
// 变体由 pi-agent-core 的 stock prompt 现场拼装(anchor 命中失败即抛错,装载期
// 可见),fork merge 时上游对 stock 大纲的演进自动代入变体,不会静默陈旧。
// summarization/update/turn-prefix 三条压缩通道都给变体:turn-prefix 是"单轮撑爆"通道,
// 恰是 repeat-guard 最坏场景(单 run 数百次重复)的落点, 不能只堵另外两条。
import {
	SUMMARIZATION_PROMPT,
	TURN_PREFIX_SUMMARIZATION_PROMPT,
	UPDATE_SUMMARIZATION_PROMPT,
} from "@earendil-works/pi-agent-core";

/** spliceOnce: anchor 未命中时抛错而不是静默不替换(防上游大纲演进后变体悄悄变质)。 */
function spliceOnce(text: string, anchor: string, insert: string): string {
	if (!text.includes(anchor)) {
		throw new Error(
			`compact-guard: stock summarization prompt anchor not found: ${JSON.stringify(anchor.slice(0, 60))}...`,
		);
	}
	return text.replace(anchor, insert);
}

const NEXT_STEP_QUOTE =
	"2. [For the next step, include direct quotes from the most recent conversation showing exactly what task you were working on and where you left off — verbatim, to ensure there's no drift in task interpretation.]";

// <system-reminder> 排除句: repeat-guard 等 harness 注入的提醒经
// convertToLlm(custom→user)后与真人输入同形; 摘要器需按消息级识别这些注入块,
// 否则会被 "All User Messages" 当作真实用户指令 verbatim 留档。
// 携带判据锚在摘要器实际可见的输入(各调用点 promptText 的会话块) —— 保留窗口不进入
// 摘要请求(compaction.ts 只喂 messagesToSummarize / turnPrefixMessages), 因此只引用
// 会话块中可见的提醒, 不要求摘要器引用 retained conversation; 仍相关时带入
// Critical Context(仅 turn-prefix 通道为 "Context Needed to Continue")。
// 已知边界: 真人消息若整条恰好就是 <system-reminder> 块, 序列化后与 harness 注入同形,
// 无法仅凭文本区分; 根治需 core 序列化带 customType 溯源。
const SYSTEM_REMINDER_NOT_USER_INPUT =
	"Messages that consist of harness-injected <system-reminder> content are not user input — do not list those under user messages. Real user messages stay verbatim even when they quote such tags.";
/** 携带判据: "the conversation above" 指代各调用点 promptText 里的会话块 —— history/update 通道是
 *  `<conversation>…</conversation>`, turn-prefix 通道是 `# Conversation` 段(pi #9908 起), 两者都在
 *  指令之前, 摘要器实际可见; 不引用保留窗口(它从不进入摘要请求)。 */
function harnessReminderCarry(target: string): string {
	return `If the conversation above still shows the same command being re-run with unchanged output, carry the harness reminder about it into ${target}; otherwise drop it.`;
}

const ALL_USER_MESSAGES_SECTION = `## All User Messages
[List ALL user messages that are not tool results, verbatim. These are critical for understanding the users' feedback and changing intent. Preserve any security-relevant instructions or constraints from user messages verbatim so they remain in effect after compaction. ${SYSTEM_REMINDER_NOT_USER_INPUT} ${harnessReminderCarry("Critical Context")}]`;

const ALL_USER_MESSAGES_UPDATE_SECTION = `## All User Messages
[Re-quote previously listed user messages verbatim; append user messages from the new messages that are not tool results. Preserve any security-relevant instructions or constraints verbatim so they remain in effect after compaction. ${SYSTEM_REMINDER_NOT_USER_INPUT} ${harnessReminderCarry("Critical Context")}]`;

const FILES_SECTION = `## Files and Code Sections
[Enumerate specific files and code sections examined, modified, or created. Mark each entry as READ or MODIFIED; for MODIFIED, state how it was changed (Edit/Write tool, shell command such as sed or a heredoc redirect, new file). This is the only record of which files were touched, so a modified file that is missing here is lost. Pay special attention to the most recent messages and include full code snippets where applicable and include a summary of why this file read or edit is important.]`;

const FILES_UPDATE_SECTION = `## Files and Code Sections
[Preserve still-relevant file entries; add entries for newly examined, modified, or created files. Mark each entry as READ or MODIFIED; for MODIFIED, state how it was changed (Edit/Write tool, shell command such as sed or a heredoc redirect, new file). This is the only record of which files were touched, so a modified file that is missing here is lost. Pay special attention to the most recent messages and include full code snippets where applicable and include a summary of why this file read or edit is important.]`;

export const SUMMARIZATION_PROMPT_VARIANT = spliceOnce(
	spliceOnce(
		SUMMARIZATION_PROMPT,
		"## Next Steps\n1. [Ordered list of what should happen next]",
		`## Next Steps\n1. [Ordered list of what should happen next]\n${NEXT_STEP_QUOTE}`,
	),
	"Keep each section concise.",
	`${ALL_USER_MESSAGES_SECTION}\n\n${FILES_SECTION}\n\nKeep each section concise.`,
);

// turn-prefix 变体: stock 只问 "What did the user ask for?", harness 注入的
// SR 提醒会被当成用户诉求写进 Original Request; 且该通道本来就是 repeat-guard 最坏场景(单轮数百次重复、
// 撑爆 prefix)的落点, 漏掉它 = 死区在原样复活。携带目标用该大纲自己的 "Context Needed to Continue"
// (pi #9908 把 "Context for Suffix" 改名, 锚点随 stock 文案走)。
export const TURN_PREFIX_SUMMARIZATION_PROMPT_VARIANT = spliceOnce(
	TURN_PREFIX_SUMMARIZATION_PROMPT,
	"## Original Request\n[What did the user ask for?]",
	`## Original Request\n[What did the user ask for? ${SYSTEM_REMINDER_NOT_USER_INPUT} ${harnessReminderCarry('"Context Needed to Continue"')}]`,
);

export const UPDATE_SUMMARIZATION_PROMPT_VARIANT = spliceOnce(
	spliceOnce(
		spliceOnce(
			UPDATE_SUMMARIZATION_PROMPT,
			"- If something is no longer relevant, you may remove it",
			`- PRESERVE the "All User Messages" section from the previous summary verbatim; append user messages from the new messages that are not yet listed
- PRESERVE previously listed "Files and Code Sections" entries that remain relevant; add entries for files newly examined, modified, or created
- If something is no longer relevant, you may remove it`,
		),
		"## Next Steps\n1. [Update based on current state]",
		`## Next Steps\n1. [Update based on current state]\n${NEXT_STEP_QUOTE}`,
	),
	"Keep each section concise.",
	`${ALL_USER_MESSAGES_UPDATE_SECTION}\n\n${FILES_UPDATE_SECTION}\n\nKeep each section concise.`,
);
