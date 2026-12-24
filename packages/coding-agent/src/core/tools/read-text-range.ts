/**
 * 大文件的行范围读取:流式扫一遍,只保留选中范围里真正要输出的内容。
 *
 * 为什么需要它:整文件路径是 `readFile` → `toString` → `split("\n")` → `truncateHead`,
 * 峰值内存约为文件大小的 4 倍(300MB 文件实测约 1.3GB),而且超过 V8 单字符串上限
 * (0x1fffffe8 字符,约 512MiB)时直接抛 ERR_STRING_TOO_LONG —— 为了产出 50KB 而崩掉。
 *
 * 这里保持与 `truncateHead(selectedContent)` 逐字段一致的语义和 TruncationResult,
 * 但内存只与输出上限(默认 2000 行 / 50KB)相关:
 * - 选中的行只保留到超限为止,之后只累加字节数(用于 totalBytes/续读提示);
 * - 未选中的行不解码、不统计,只数换行;
 * - 仍然扫到 EOF,因为续读提示和越界报错需要精确的总行数。
 *
 * 行切分规则与整文件路径一致:只按 "\n" 切,保留 "\r",不剥 BOM。
 *
 * 末尾空行(selection 以 "\n" 结尾时 split 出的那个空串)按 `splitLinesForCounting` 的 pop
 * 语义处理:它不占 maxLines 名额、不参与字节判定,只有"未截断且前面有真实行"时才补回它的
 * 分隔符字节。因此它先被挂起(pending),等下一条选中行出现(说明不是末尾)或选区结束
 * (说明是 artifact)再定性。
 */

import type { TruncationResult } from "./truncate.ts";

export interface TextRangeReadOptions {
	/** 0-based start line. Fractional values are truncated like `Array.prototype.slice`. */
	startLine: number;
	/** Maximum number of lines to select, undefined reads to EOF. */
	limit?: number;
	maxLines: number;
	maxBytes: number;
	signal?: AbortSignal;
}

export interface TextRangeReadResult {
	/** Line count with `content.split("\n").length` semantics. */
	totalFileLines: number;
	/** Byte size of the first selected line, used by the "line exceeds limit" hint. */
	firstLineBytes: number;
	truncation: TruncationResult;
}

/**
 * Read a line range from decoded text chunks. Chunks must be complete text (the default
 * `createReadStream` with `encoding: "utf-8"` never splits a multi-byte character), because
 * byte accounting is done on the decoded strings to match `Buffer.byteLength`.
 */
export async function readTextRangeFromChunks(
	chunks: AsyncIterable<string>,
	options: TextRangeReadOptions,
): Promise<TextRangeReadResult> {
	// 与 Array#slice 的整数语义对齐:小数截断、负数收敛到 0(负 limit 不再走 slice 的
	// "从末尾倒数"怪癖,那条路径只在旧实现里存在,且属于无意义的模型输入)。
	const startLine = Math.max(0, Math.trunc(options.startLine));
	const limit = options.limit === undefined ? undefined : Math.max(0, Math.trunc(options.limit));
	const { maxLines, maxBytes, signal } = options;
	const endLine = limit === undefined ? Number.POSITIVE_INFINITY : startLine + limit;

	let lineIndex = 0;
	let lineBytes = 0;
	let lineParts: string[] | undefined;
	let inSelection = false;

	let selectedCount = 0;
	let selectedBytes = 0;
	let firstLineBytes = 0;

	const output: string[] = [];
	let outputBytes = 0;
	let truncatedBy: "lines" | "bytes" | null = null;
	let firstLineExceedsLimit = false;

	// 末尾空行的两阶段定性,详见文件头注释。
	let pendingEmpty = false;
	let trailingArtifact = false;

	const isSelected = (index: number) => index >= startLine && index < endLine;

	/** 把一个真实行(不含末尾 artifact)放进输出,规则逐条对应 truncateHead 的循环。 */
	const pushLine = (text: string, bytes: number) => {
		if (truncatedBy !== null) return;
		if (output.length === 0 && bytes > maxBytes) {
			firstLineExceedsLimit = true;
			truncatedBy = "bytes";
			return;
		}
		if (output.length >= maxLines) {
			truncatedBy = "lines";
			return;
		}
		const separator = output.length > 0 ? 1 : 0;
		if (outputBytes + separator + bytes > maxBytes) {
			truncatedBy = "bytes";
			return;
		}
		output.push(text);
		outputBytes += separator + bytes;
	};

	const flushPendingEmpty = () => {
		if (!pendingEmpty) return;
		pendingEmpty = false;
		pushLine("", 0);
	};

	const beginLine = () => {
		lineBytes = 0;
		inSelection = isSelected(lineIndex);
		if (pendingEmpty) {
			// 后面还有选中行 → 这个空行是真实行;否则它就是选区末尾的 artifact。
			if (inSelection) flushPendingEmpty();
			else {
				pendingEmpty = false;
				trailingArtifact = true;
			}
		}
		lineParts = inSelection && truncatedBy === null && output.length < maxLines ? [] : undefined;
	};

	const append = (text: string) => {
		if (!inSelection || text.length === 0) return;
		lineBytes += Buffer.byteLength(text, "utf-8");
		if (lineParts !== undefined) {
			lineParts.push(text);
			// 单行超过字节上限后不可能再被收进输出,停止保留以限制内存。
			if (lineBytes > maxBytes) lineParts = undefined;
		}
	};

	const finishLine = () => {
		if (inSelection) {
			const separator = selectedCount > 0 ? 1 : 0;
			selectedBytes += separator + lineBytes;
			if (selectedCount === 0) firstLineBytes = lineBytes;
			selectedCount += 1;
			if (lineBytes === 0) {
				pendingEmpty = true;
			} else {
				flushPendingEmpty();
				pushLine(lineParts?.join("") ?? "", lineBytes);
			}
		}
		lineIndex += 1;
	};

	beginLine();
	for await (const chunk of chunks) {
		if (signal?.aborted) throw new Error("Operation aborted");
		let start = 0;
		let newline = chunk.indexOf("\n");
		while (newline !== -1) {
			if (inSelection) append(chunk.slice(start, newline));
			finishLine();
			start = newline + 1;
			beginLine();
			newline = chunk.indexOf("\n", start);
		}
		if (inSelection) append(chunk.slice(start));
	}
	// 文件末尾的最后一行;空文件也会走到这里,得到 1 行,与 "".split("\n") 一致。
	finishLine();
	// EOF 仍是 pending,说明选区最后一行是空行 → 末尾 artifact。
	if (pendingEmpty) {
		pendingEmpty = false;
		trailingArtifact = true;
	}

	// splitLinesForCounting:末尾空行不计数,其余每行都算(空内容算 0 行)。
	const totalLines = selectedCount - (trailingArtifact ? 1 : 0);
	// truncateHead 的 truncated 取自"选区总量是否超限",而 truncatedBy 只在循环真的 break 时
	// 才会变成 "bytes";否则保持初值 "lines"。这里复刻这个既有 quirk。
	const truncated = truncatedBy !== null || totalLines > maxLines || selectedBytes > maxBytes;
	const content = truncated
		? output.join("\n")
		: output.join("\n") + (trailingArtifact && output.length > 0 ? "\n" : "");

	return {
		totalFileLines: lineIndex,
		firstLineBytes,
		truncation: {
			content,
			truncated,
			truncatedBy: truncated ? (truncatedBy ?? "lines") : null,
			totalLines,
			totalBytes: selectedBytes,
			outputLines: output.length,
			outputBytes: Buffer.byteLength(content, "utf-8"),
			lastLinePartial: false,
			firstLineExceedsLimit,
			maxLines,
			maxBytes,
		},
	};
}
