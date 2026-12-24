// LingCode: 字面量 tool-call 泄漏解析与重建(output-anomaly-guard 插件内, M3)。
// 背景: 模型有时把完整的 <tool_call>Name<arg_key>k</arg_key><arg_value>v</arg_value></tool_call>
// 框架以纯文本写入正文, finish_reason=tool_calls 但无结构化块 → 调用静默丢失。
// 断点在 provider 侧(lingcode mapStopReason 只是忠实转发), 本解析器是 guard 层的确定性兜底:
// 完整框架可确定性重建(name+完整 args+close tag), 流中截断的框架不可救, 走 guided retry。
// 已知形态(Hermes 形, 标记间夹 \n):
//   <tool_call>Write\n<arg_key>file_path</arg_key>\n<arg_value>/tmp/x.ts</arg_value><arg_key>content</arg_key>
//   \n<arg_value>...</arg_value>\n</tool_call>
// 尖括号标记一律 String.fromCharCode 组装, 避免源码出现裸尖括号标签(与 guard 头注释同规范)。

const LT = String.fromCharCode(60);
const GT = String.fromCharCode(62);
const OPEN = `${LT}tool_call${GT}`;
const CLOSE = `${LT}/tool_call${GT}`;
const KEY_OPEN = `${LT}arg_key${GT}`;
const KEY_CLOSE = `${LT}/arg_key${GT}`;
const VAL_OPEN = `${LT}arg_value${GT}`;
const VAL_CLOSE = `${LT}/arg_value${GT}`;

/** <tool_call> 后的函数名: [A-Za-z_][\w.]*; 常见泄漏名是 Write/Bash, 也出现过模板残留名(Trim)。 */
const NAME_RE = /^\s*([A-Za-z_][A-Za-z0-9_.]*)/;

/** 解析出的单次调用。complete = 框架闭合且全部 arg 值正常终结(截断到值中间的不可执行, 判 incomplete)。 */
export interface ParsedLiteralToolCall {
	name: string;
	args: Record<string, unknown>;
	complete: boolean;
}

export interface LiteralToolCallParseResult {
	/** 剥掉全部 <tool_call> 框架后的普通文本(框架前的解释性文字保留)。 */
	remainder: string;
	calls: ParsedLiteralToolCall[];
}

function skipWs(text: string, pos: number): number {
	while (pos < text.length && /\s/.test(text[pos])) pos++;
	return pos;
}

function parseValueToArgument(raw: string): unknown {
	const trimmed = raw.trim();
	if (trimmed.length > 0 && (trimmed[0] === "{" || trimmed[0] === "[")) {
		try {
			return JSON.parse(trimmed);
		} catch {
			// 保字符串(SDK 侧工具参数按 schema 校验, 类型不匹配时报错可恢复; 字符串总比丢调用强)。
		}
	}
	return raw;
}

/** 解析一个完整框架 body(OPEN 与 CLOSE 之间, 不含两端标记)。 */
function parseFrameBody(body: string): ParsedLiteralToolCall {
	const nameMatch = NAME_RE.exec(body);
	if (!nameMatch) {
		return { name: "", args: {}, complete: false };
	}
	const name = nameMatch[1];
	const args: Record<string, unknown> = {};
	let cursor = skipWs(body, nameMatch[0].length);
	for (;;) {
		if (!body.startsWith(KEY_OPEN, cursor)) break;
		const keyStart = skipWs(body, cursor + KEY_OPEN.length);
		const keyEnd = body.indexOf(KEY_CLOSE, keyStart);
		if (keyEnd === -1) return { name, args, complete: false };
		const key = body.slice(keyStart, keyEnd).trim();
		if (!key) return { name, args, complete: false };
		cursor = skipWs(body, keyEnd + KEY_CLOSE.length);
		if (!body.startsWith(VAL_OPEN, cursor)) return { name, args, complete: false };
		const valStart = cursor + VAL_OPEN.length;
		// 值终结点: 优先成对的 VAL_CLOSE(其后仅允许空白到下一个 KEY_OPEN/frame 尾),
		// 否则取下一个 KEY_OPEN(frame 无终结标记的畸形), 都没有则到 frame 尾(截断)。
		const valueClose = body.indexOf(VAL_CLOSE, valStart);
		const nextKey = body.indexOf(KEY_OPEN, valStart);
		let valueEnd: number;
		let nextCursor: number;
		let valueClosed: boolean;
		if (valueClose !== -1 && (nextKey === -1 || valueClose < nextKey)) {
			valueEnd = valueClose;
			nextCursor = skipWs(body, valueClose + VAL_CLOSE.length);
			valueClosed = true;
		} else if (nextKey !== -1) {
			valueEnd = nextKey;
			nextCursor = nextKey;
			valueClosed = false;
		} else {
			valueEnd = body.length;
			nextCursor = body.length;
			valueClosed = false;
		}
		args[key] = parseValueToArgument(body.slice(valStart, valueEnd));
		cursor = nextCursor;
		if (!valueClosed) return { name, args, complete: false };
	}
	// 循环自然退出 = 所有 key/value 成对终结; 但 frame 是否闭合由调用方(CLOSE 存在且残余只有空白)判定。
	const tail = body.slice(cursor).trim();
	return { name, args, complete: tail.length === 0 };
}

/**
 * 解析内容文本里的全部字面量 tool-call 框架。
 * 框架发现用"首个 CLOSE"配对: 通常泄漏值(脚本/命令)不含该字面量; 多框架逐个处理。
 * 对抗样本(值里嵌标记)解析失败 → complete=false → 上层回退 guided retry, 代价有界。
 */
export function parseLiteralToolCalls(text: string): LiteralToolCallParseResult {
	if (!text) return { remainder: "", calls: [] };
	const calls: ParsedLiteralToolCall[] = [];
	const remainderParts: string[] = [];
	let pos = 0;
	for (;;) {
		const open = text.indexOf(OPEN, pos);
		if (open === -1) {
			remainderParts.push(text.slice(pos));
			break;
		}
		remainderParts.push(text.slice(pos, open));
		const close = text.indexOf(CLOSE, open + OPEN.length);
		if (close === -1) {
			// 无闭合 → 截断泄漏, 不可重建
			calls.push({ name: "", args: {}, complete: false });
			break;
		}
		const frame = parseFrameBody(text.slice(open + OPEN.length, close));
		// body 残余非空白(如畸形标签)也判 incomplete
		calls.push(frame);
		pos = close + CLOSE.length;
	}
	const remainder = remainderParts
		.map((p) => p.trim())
		.filter((p) => p.length > 0)
		.join("\n");
	return { remainder, calls };
}

/** 剥离全部 <tool_call> 框架文本(兜底用: 不再让裸框架留在会话误导后续轮)。无框架时返回原文。 */
export function stripLiteralToolCallFrameworks(text: string): string {
	if (!text) return text;
	const { remainder } = parseLiteralToolCalls(text);
	return remainder;
}

/** 有无任何 tool-call 框架文本(含截断的未闭合框架)。 */
export function hasLiteralToolCallFramework(text: string): boolean {
	return !!text && text.indexOf(OPEN) !== -1;
}
