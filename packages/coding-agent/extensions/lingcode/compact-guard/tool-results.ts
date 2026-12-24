// LingCode compact-guard: tool result 序列化保留策略(头尾两头保留)。
//
// 背景:bash/构建/测试类工具输出把可行动信息分散在两头 —— bash 失败时状态行
// ("Exit code N")与 <persisted-output> 落盘路径在头部,<persisted-output> 闭合、
// 超时/中断状态行,以及 pytest short summary、编译器报错行在尾部。core pi 原生
// 序列化只保头 2000 字符,压缩后尾部信息全部丢失 —— 这是压后假验证的一个来源。
//
// 策略:头 2000 + 尾 500,截断标记放中间(标记文本与 core 共用 formatTruncationMarker,
// 所有序列化路径共用同一 marker 文本,不得漂移);尾部起点若附近有换行则对齐到
// 行首避免半行开头,但反向扩张封顶 200 字符(长单行 dump 对齐会突破尾部预算,不设
// 封顶时尾部可膨胀到接近全文)。总量 ≤ 2500 字符时整体直通,不做任何切分。
import { formatTruncationMarker } from "@earendil-works/pi-agent-core";

/** 序列化保留的头部长度(与 core pi 原生 head 截断一致)。 */
export const TOOL_RESULT_HEAD_CHARS = 2000;

/** 序列化保留的尾部长度:Full output 块 + 状态行约 200 字符,余量给 pytest 摘要/报错行。 */
export const TOOL_RESULT_TAIL_CHARS = 500;

/** 行首对齐允许的最大反向扩张:对齐后尾部 ≤ 700 字符,长单行不触发对齐。 */
const TAIL_ALIGN_MAX_BACKWARD = 200;

/** Serialize one tool result for summarization input, keeping head and tail. */
export function serializeToolResult(content: string): string {
	if (content.length <= TOOL_RESULT_HEAD_CHARS + TOOL_RESULT_TAIL_CHARS) {
		return content;
	}

	const rawTailStart = content.length - TOOL_RESULT_TAIL_CHARS;
	let tailStart = rawTailStart;
	const newline = content.lastIndexOf("\n", rawTailStart);
	if (newline >= TOOL_RESULT_HEAD_CHARS && newline >= rawTailStart - TAIL_ALIGN_MAX_BACKWARD) {
		tailStart = newline + 1;
	}

	const truncatedChars = tailStart - TOOL_RESULT_HEAD_CHARS;
	const head = content.slice(0, TOOL_RESULT_HEAD_CHARS);
	const tail = content.slice(tailStart);
	return `${head}\n\n${formatTruncationMarker(truncatedChars)}\n\n${tail}`;
}
