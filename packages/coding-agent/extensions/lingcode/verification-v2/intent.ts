/** 请求原文材料:把父会话的 user 消息原文交给模型。**不做切句、不采样、不做需求分类。**
 *
 * harness 在这里只保留一个能力:逐字校验(模型写的 quote 必须真的出现在请求原文里)。
 * 怎么读题、列哪些检查项,是模型的工作。
 */

import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export interface TaskMaterial {
	/** 首条 user 消息(任务声明);无 user 消息时 undefined。 */
	opening?: string;
	/** 其余 user 消息按序(订正/追加)。 */
	amendments: string[];
	/** opening + amendments(校验 quote 用;也用于渲染给模型的全文)。 */
	fullText: string;
}

/** harness 自己注入的 user 角色消息(软截止 steer 等)不是请求原文,必须排除。
 * 不过滤时 steer 文案会被当成任务声明,甚至顶掉真正的请求原文。 */
const HARNESS_USER_PREFIXES = ["[harness]"];

function isHarnessInjected(text: string): boolean {
	return HARNESS_USER_PREFIXES.some((prefix) => text.startsWith(prefix));
}

function userTextOf(entry: SessionEntry): string | undefined {
	if (entry.type !== "message" || entry.message.role !== "user") return undefined;
	const content = entry.message.content;
	if (typeof content === "string") {
		const text = content.trim();
		return text.length > 0 && !isHarnessInjected(text) ? text : undefined;
	}
	if (!Array.isArray(content)) return undefined;
	const text = content
		.map((part) => (part && part.type === "text" ? part.text : ""))
		.join("")
		.trim();
	return text.length > 0 && !isHarnessInjected(text) ? text : undefined;
}

/** 按出现顺序取全部 user 消息文本(gate 续灌/notification 是 custom_message,天然不在内)。 */
export function collectUserTexts(entries: readonly SessionEntry[]): string[] {
	const texts: string[] = [];
	for (const entry of entries) {
		const text = userTextOf(entry);
		if (text !== undefined) texts.push(text);
	}
	return texts;
}

export function buildTaskMaterial(entries: readonly SessionEntry[]): TaskMaterial {
	const texts = collectUserTexts(entries);
	const opening = texts[0];
	return {
		...(opening !== undefined ? { opening } : {}),
		amendments: texts.slice(1),
		fullText: texts.join("\n\n"),
	};
}

/** 归一化(折叠空白 + 去首尾引号),quote 逐字校验共用。 */
export function normalizeText(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** quote 是否逐字出现在请求原文里(归一化后子串);过短判否,防"引用一个词"冒充依据。 */
export function quoteInTask(quote: string, fullText: string): boolean {
	const q = normalizeText(quote).replace(/^["'“”‘’]+|["'“”‘’]+$/g, "");
	if (q.length < 8) return false;
	return normalizeText(fullText).includes(q);
}
