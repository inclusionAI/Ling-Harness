import { basename, dirname, isAbsolute, relative, resolve as resolvePath, sep } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Api, ImageContent, Model, TextContent } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import { constants, createReadStream } from "fs";
import { access as fsAccess, open as fsOpen, readFile as fsReadFile, stat as fsStat } from "fs/promises";
import { type Static, Type } from "typebox";
import { getReadmePath } from "../../config.ts";
import { keyHint, keyText } from "../../modes/interactive/components/keybinding-hints.ts";
import { getLanguageFromPath, highlightCode, type Theme } from "../../modes/interactive/theme/theme.ts";
import { processImage } from "../../utils/image-process.ts";
import { detectSupportedImageMimeType } from "../../utils/mime.ts";
import { formatPathRelativeToCwdOrAbsolute } from "../../utils/paths.ts";
import { getExperimentalToolSampling } from "../experimental.ts";
import type { ToolDefinition, ToolRenderResultOptions } from "../extensions/types.ts";
import type { ShellCwdTracker } from "../shell-cwd.ts";
import { formatFileNotFoundMessage, normalizeFilePathArg, resolveReadPathAsync, resolveToCwd } from "./path-utils.ts";
import {
	BINARY_CHECK_BYTES,
	describeBinaryRead,
	getBlockedDeviceReadReason,
	hasImageReadExtension,
} from "./read-guards.ts";
import { readTextRangeFromChunks } from "./read-text-range.ts";
import { getTextOutput, renderToolPath, replaceTabs, str } from "./render-utils.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, type TruncationResult } from "./truncate.ts";

const readSchema = Type.Object({
	// file_path 的模型可见描述;实现仍容忍相对路径,按实时 shell cwd 解析
	file_path: Type.String({ description: "The absolute path to the file to read" }),
	// 整数约束(z.number().int().nonnegative() / positive()):小数会落在
	// slice 的截断语义上,两条读取路径曾因此选出不同范围,必须在 schema 层就挡掉。
	offset: Type.Optional(Type.Integer({ minimum: 0, description: "Line number to start reading from (1-indexed)" })),
	limit: Type.Optional(Type.Integer({ minimum: 0, description: "Maximum number of lines to read" })),
});

/**
 * Accept the legacy `path` alias (and `filePath`/`file`) for `file_path`. Runs before schema
 * validation, so the model-facing schema only declares `file_path` while all alias keys are
 * tolerated at the boundary. See `normalizeFilePathArg` in path-utils.ts.
 */
function prepareReadArguments(args: unknown): ReadToolInput {
	if (!args || typeof args !== "object") return args as ReadToolInput;
	return normalizeFilePathArg(args as Record<string, unknown>) as ReadToolInput;
}

export const readToolSystemPromptContribution = {
	snippet: "Read file contents",
} as const;

export type ReadToolInput = Static<typeof readSchema>;

export interface ReadToolDetails {
	/** Set when a line or byte limit cut the result; the tail of the file was not returned. */
	truncation?: TruncationResult;
	/** True when `limit` stopped the read before the end of the file; the tail was not returned. */
	moreLines?: true;
}

interface CompactReadClassification {
	kind: "docs" | "resource" | "skill";
	label: string;
}

const COMPACT_RESOURCE_FILE_NAMES = new Set(["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]);

/**
 * Pluggable operations for the read tool.
 * Override these to delegate file reading to remote systems (for example SSH).
 */
export interface ReadOperations {
	/** Read file contents as a Buffer */
	readFile: (absolutePath: string) => Promise<Buffer>;
	/** Check if file is readable (throw if not) */
	access: (absolutePath: string) => Promise<void>;
	/** Detect image MIME type, return null or undefined for non-images */
	detectImageMimeType?: (absolutePath: string) => Promise<string | null | undefined>;
	/** File size/type, used to pick the in-memory or streaming read strategy. */
	stat?: (absolutePath: string) => Promise<{ size: number; isFile: boolean }>;
	/** Read the first bytes for binary detection. */
	readHead?: (absolutePath: string, bytes: number) => Promise<Buffer>;
	/** Yield decoded text chunks; enables range reads without loading the whole file. */
	readTextChunks?: (absolutePath: string) => AsyncIterable<string>;
}

/**
 * 超过该大小的文本文件走流式范围读:内存只与输出上限(2000 行 / 50KB)相关,也不会撞 V8
 * 单字符串上限(约 512MiB)。以内仍整文件读,与改动前行为一致。
 */
const STREAM_READ_THRESHOLD_BYTES = 10 * 1024 * 1024;

const defaultReadOperations: ReadOperations = {
	readFile: (path) => fsReadFile(path),
	access: (path) => fsAccess(path, constants.R_OK),
	stat: async (path) => {
		const info = await fsStat(path);
		return { size: info.size, isFile: info.isFile() };
	},
	readHead: async (path, bytes) => {
		const handle = await fsOpen(path, "r");
		try {
			const buffer = Buffer.alloc(bytes);
			const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
			return buffer.subarray(0, bytesRead);
		} finally {
			await handle.close();
		}
	},
	readTextChunks: (path) => createReadStream(path, { encoding: "utf-8", highWaterMark: 64 * 1024 }),
};

export interface ReadToolOptions {
	/** Whether to auto-resize images to 2000x2000 max. Default: true */
	autoResizeImages?: boolean;
	/** Custom operations for file reading. Default: local filesystem */
	operations?: ReadOperations;
	/**
	 * 设备/二进制前置护栏。默认只在未注入自定义 operations(即内置本地文件系统)时启用 ——
	 * 远程 ops(ssh/gondolin 等)保持旧契约:只由 ops 自身报错,不按本地扩展名拒绝 `data.dat`。
	 */
	readGuards?: boolean;
	/**
	 * 会话级 shell cwd:注入后相对路径按实时 shell 目录解析 —— Bash 里 `cd` 之后
	 * 与模型心智一致。省略时用构造时的固定 cwd(扩展/SDK 直连场景不变)。
	 */
	cwdState?: ShellCwdTracker;
}

type ReadRenderArgs = { path?: string; file_path?: string; offset?: number; limit?: number };

function formatReadLineRange(args: ReadRenderArgs | undefined, theme: Theme): string {
	if (args?.offset === undefined && args?.limit === undefined) return "";
	const startLine = args.offset ?? 1;
	const endLine = args.limit !== undefined ? startLine + args.limit - 1 : "";
	return theme.fg("warning", `:${startLine}${endLine ? `-${endLine}` : ""}`);
}

function formatReadCall(args: ReadRenderArgs | undefined, theme: Theme, cwd: string): string {
	const pathDisplay = renderToolPath(str(args?.file_path ?? args?.path), theme, cwd);
	return `${theme.fg("toolTitle", theme.bold("read"))} ${pathDisplay}${formatReadLineRange(args, theme)}`;
}

function trimTrailingEmptyLines(lines: string[]): string[] {
	let end = lines.length;
	while (end > 0 && lines[end - 1] === "") {
		end--;
	}
	return lines.slice(0, end);
}

function getNonVisionImageNote(model: Model<Api> | undefined): string | undefined {
	if (!model || model.input.includes("image")) {
		return undefined;
	}
	return "[Current model does not support images. The image will be omitted from this request.]";
}

/** 把整文件内容包装成单个 chunk,喂给同一个范围引擎。 */
async function* singleTextChunk(text: string): AsyncIterable<string> {
	yield text;
}

/**
 * 把截断结果渲染成模型可见文案。
 */
function formatTextReadOutput({
	truncation,
	totalFileLines,
	startLine,
	limit,
	firstLineBytes,
	filePath,
}: {
	truncation: TruncationResult;
	totalFileLines: number;
	startLine: number;
	limit: number | undefined;
	firstLineBytes: number;
	filePath: string;
}): { text: string; moreLines: boolean } {
	const startLineDisplay = startLine + 1;
	if (truncation.firstLineExceedsLimit) {
		// First line alone exceeds the byte limit. Point the model at a bash fallback.
		return {
			text: `[Line ${startLineDisplay} is ${formatSize(firstLineBytes)}, exceeds ${formatSize(DEFAULT_MAX_BYTES)} limit. Use bash: sed -n '${startLineDisplay}p' ${filePath} | head -c ${DEFAULT_MAX_BYTES}]`,
			moreLines: false,
		};
	}
	if (truncation.truncated) {
		// Truncation occurred. Build an actionable continuation notice.
		const endLineDisplay = startLineDisplay + truncation.outputLines - 1;
		const nextOffset = endLineDisplay + 1;
		const notice =
			truncation.truncatedBy === "lines"
				? `[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines}. Use offset=${nextOffset} to continue.]`
				: `[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). Use offset=${nextOffset} to continue.]`;
		return { text: `${truncation.content}\n\n${notice}`, moreLines: false };
	}
	// User-specified limit stopped early, but the file still has more content.
	if (limit !== undefined) {
		const selectedLines = Math.min(limit, totalFileLines - startLine);
		if (startLine + selectedLines < totalFileLines) {
			const remaining = totalFileLines - (startLine + selectedLines);
			const nextOffset = startLine + selectedLines + 1;
			return {
				text: `${truncation.content}\n\n[${remaining} more lines in file. Use offset=${nextOffset} to continue.]`,
				moreLines: true,
			};
		}
	}
	return { text: truncation.content, moreLines: false };
}

function toPosixPath(filePath: string): string {
	return filePath.split(sep).join("/");
}

function getPiDocsClassification(absolutePath: string): CompactReadClassification | undefined {
	const packageRoot = dirname(getReadmePath());
	const relativePath = relative(resolvePath(packageRoot), resolvePath(absolutePath));
	if (
		relativePath === "" ||
		relativePath === ".." ||
		relativePath.startsWith(`..${sep}`) ||
		isAbsolute(relativePath)
	) {
		return undefined;
	}

	const label = toPosixPath(relativePath);
	if (label === "README.md" || label.startsWith("docs/") || label.startsWith("examples/")) {
		return { kind: "docs", label };
	}
	return undefined;
}

function getCompactReadClassification(
	args: ReadRenderArgs | undefined,
	cwd: string,
): CompactReadClassification | undefined {
	const rawPath = str(args?.file_path ?? args?.path);
	if (!rawPath) return undefined;

	const absolutePath = resolveToCwd(rawPath, cwd);
	const fileName = basename(absolutePath);
	if (fileName === "SKILL.md") {
		return { kind: "skill", label: basename(dirname(absolutePath)) || fileName };
	}

	const docsClassification = getPiDocsClassification(absolutePath);
	if (docsClassification) return docsClassification;

	if (COMPACT_RESOURCE_FILE_NAMES.has(fileName)) {
		return { kind: "resource", label: formatPathRelativeToCwdOrAbsolute(absolutePath, cwd) };
	}

	return undefined;
}

function formatCompactReadCall(
	classification: CompactReadClassification,
	args: ReadRenderArgs | undefined,
	theme: Theme,
): string {
	const expandHint = theme.fg("dim", ` (${keyText("app.tools.expand")} to expand)`);
	if (classification.kind === "skill") {
		return (
			theme.fg("customMessageLabel", `\x1b[1m[skill]\x1b[22m `) +
			theme.fg("customMessageText", classification.label) +
			formatReadLineRange(args, theme) +
			expandHint
		);
	}

	return (
		theme.fg("toolTitle", theme.bold(`read ${classification.kind}`)) +
		" " +
		theme.fg("accent", classification.label) +
		formatReadLineRange(args, theme) +
		expandHint
	);
}

function formatReadResult(
	args: ReadRenderArgs | undefined,
	result: { content: (TextContent | ImageContent)[]; details?: ReadToolDetails },
	options: ToolRenderResultOptions,
	theme: Theme,
	showImages: boolean,
	_cwd: string,
	isError: boolean,
): string {
	if (!options.expanded && !isError) {
		return "";
	}

	const rawPath = str(args?.file_path ?? args?.path);
	const output = getTextOutput(result, showImages);
	const lang = !isError && rawPath ? getLanguageFromPath(rawPath) : undefined;
	const renderedLines = lang ? highlightCode(replaceTabs(output), lang) : output.split("\n");
	const lines = trimTrailingEmptyLines(renderedLines);
	const maxLines = options.expanded ? lines.length : 10;
	const displayLines = lines.slice(0, maxLines);
	const remaining = lines.length - maxLines;
	let text = `\n${displayLines.map((line) => (lang ? replaceTabs(line) : theme.fg("toolOutput", replaceTabs(line)))).join("\n")}`;
	if (remaining > 0) {
		text += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
	}

	const truncation = result.details?.truncation;
	if (truncation?.truncated) {
		if (truncation.firstLineExceedsLimit) {
			text += `\n${theme.fg("warning", `[First line exceeds ${formatSize(truncation.maxBytes ?? DEFAULT_MAX_BYTES)} limit]`)}`;
		} else if (truncation.truncatedBy === "lines") {
			text += `\n${theme.fg("warning", `[Truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines (${truncation.maxLines ?? DEFAULT_MAX_LINES} line limit)]`)}`;
		} else {
			text += `\n${theme.fg("warning", `[Truncated: ${truncation.outputLines} lines shown (${formatSize(truncation.maxBytes ?? DEFAULT_MAX_BYTES)} limit)]`)}`;
		}
	}
	return text;
}

export function createReadToolDefinition(
	cwd: string,
	options?: ReadToolOptions,
): ToolDefinition<typeof readSchema, ReadToolDetails | undefined> {
	const autoResizeImages = options?.autoResizeImages ?? true;
	const ops = options?.operations ?? defaultReadOperations;
	// 护栏默认只服务内置本地 ops;自定义(远程)ops 不改变旧契约。
	const readGuards = options?.readGuards ?? options?.operations === undefined;
	// 解析基准:注入了会话级 shell cwd 就跟随实时值,否则用构造时的固定 cwd。
	const resolveBase = (): string => options?.cwdState?.get() ?? cwd;
	return {
		name: "Read",
		label: "Read",
		description: `Reads a file from the local filesystem. You can access any file directly by using this tool.
Assume this tool is able to read all files on the machine. If the User provides a path to a file assume that path is valid. It is okay to read a file that does not exist; an error will be returned.

Usage:
- The file_path parameter must be an absolute path, not a relative path
- By default, it reads up to 2000 lines starting from the beginning of the file
- You can optionally specify a line offset and limit (especially handy for long files), but it's recommended to read the whole file by not providing these parameters
- Results are returned as plain file content with no line-number prefixes, starting at line 1
- This tool allows you to read images (eg PNG, JPG, etc). When reading an image file the contents are presented visually as you are a multimodal LLM.
- This tool can read Jupyter notebooks (.ipynb files) and returns all cells with their outputs, combining code, text, and visualizations.
- This tool can only read files, not directories. To read a directory, use an ls command via the Bash tool.
- You will regularly be asked to read screenshots. If the user provides a path to a screenshot, ALWAYS use this tool to view the file at the path. This tool will work with all temporary file paths.
- If you read a file that exists but has empty contents you will receive a system reminder warning in place of file contents.`,
		promptSnippet: readToolSystemPromptContribution.snippet,
		parameters: readSchema,
		constrainedSampling: getExperimentalToolSampling(),
		prepareArguments: prepareReadArguments,
		async execute(
			_toolCallId,
			{ file_path, offset, limit }: { file_path: string; offset?: number; limit?: number },
			signal?: AbortSignal,
			_onUpdate?,
			ctx?,
		) {
			return new Promise<{ content: (TextContent | ImageContent)[]; details: ReadToolDetails | undefined }>(
				(resolve, reject) => {
					if (signal?.aborted) {
						reject(new Error("Operation aborted"));
						return;
					}
					let aborted = false;
					const onAbort = () => {
						aborted = true;
						reject(new Error("Operation aborted"));
					};
					signal?.addEventListener("abort", onAbort, { once: true });

					(async () => {
						try {
							const absolutePath = await resolveReadPathAsync(file_path, resolveBase());
							if (aborted) return;
							// Check if file exists and is readable.
							try {
								await ops.access(absolutePath);
							} catch (error) {
								// ENOENT 给可行动的文案(当前目录 + Did you mean)。
								if ((error as { code?: string })?.code === "ENOENT") {
									throw new Error(await formatFileNotFoundMessage(absolutePath, resolveBase()));
								}
								throw error;
							}
							if (aborted) return;
							// 设备文件必须先于任何读取拦掉:对 /dev/stdin 之类读 magic 也会阻塞。
							if (readGuards) {
								const blockedReason = getBlockedDeviceReadReason(absolutePath);
								if (blockedReason) throw new Error(blockedReason);
							}
							// 头部样本只读一次:内置 ops 用它做图片 magic(替代旧的单独 open),护栏用它嗅二进制。
							const wantsHead = readGuards || ops.detectImageMimeType === undefined;
							const head =
								wantsHead && ops.readHead
									? await ops.readHead(absolutePath, BINARY_CHECK_BYTES).catch(() => undefined)
									: undefined;
							const mimeType = ops.detectImageMimeType
								? await ops.detectImageMimeType(absolutePath)
								: head
									? detectSupportedImageMimeType(head)
									: undefined;
							let content: (TextContent | ImageContent)[];
							let details: ReadToolDetails | undefined;
							const nonVisionImageNote = getNonVisionImageNote(ctx?.model);
							if (mimeType) {
								// Read image as binary.
								const buffer = await ops.readFile(absolutePath);
								const processed = await processImage(buffer, mimeType, { autoResizeImages });
								if (!processed.ok) {
									let textNote = `Read image file [${mimeType}]\n${processed.message}`;
									if (nonVisionImageNote) textNote += `\n${nonVisionImageNote}`;
									content = [{ type: "text", text: textNote }];
								} else {
									let textNote = `Read image file [${processed.mimeType}]`;
									if (processed.hints.length > 0) textNote += `\n${processed.hints.join("\n")}`;
									if (nonVisionImageNote) textNote += `\n${nonVisionImageNote}`;
									content = [
										{ type: "text", text: textNote },
										{ type: "image", data: processed.data, mimeType: processed.mimeType },
									];
								}
							} else {
								if (readGuards) {
									// 图片扩展名的二进制豁免以"magic 判定跑过"为前提:头部样本读不到时 magic 没跑,
									// 整文件按文本解码只会得到 U+FFFD 垃圾 —— fail closed(旧图片通道的 open 无 catch)。
									if (
										head === undefined &&
										ops.detectImageMimeType === undefined &&
										hasImageReadExtension(absolutePath)
									) {
										throw new Error(
											`Cannot read '${absolutePath}': its file header could not be read to check whether it is a supported image.`,
										);
									}
									// 二进制文件读进来只会变成 U+FFFD 垃圾,先看扩展名再闻 8KB 样本。
									const binaryReason = describeBinaryRead(absolutePath, head);
									if (binaryReason) throw new Error(binaryReason);
								}

								// Convert 1-indexed input to 0-indexed array access; 小数在此收敛为整数,
								// 保证程序化直接调用 execute 时也只有一套范围语义。
								const startLine = offset === undefined ? 0 : Math.max(0, Math.trunc(offset) - 1);
								const lineLimit = limit === undefined ? undefined : Math.max(0, Math.trunc(limit));
								let stat: { size: number; isFile: boolean } | undefined;
								let statFailed = false;
								if (ops.readTextChunks && ops.stat) {
									try {
										stat = await ops.stat(absolutePath);
									} catch {
										// 尺寸未知时**不能**退回整读:几百 MB 的日志 toString 会撞 V8 单字符串上限,
										// 恰是这条路径要避免的失败。流式 chunk 的输出语义相同(同一个范围引擎)。
										statFailed = true;
									}
								}
								// 小文件整读后作为单个 chunk 喂给同一个范围引擎,大文件走流式 chunk:
								// 截断/记账只有一套实现,阈值只决定 chunk 来源,不再有双引擎漂移。
								let chunks: AsyncIterable<string>;
								if (
									ops.readTextChunks &&
									(statFailed || (stat?.isFile && stat.size > STREAM_READ_THRESHOLD_BYTES))
								) {
									chunks = ops.readTextChunks(absolutePath);
								} else {
									const buffer = await ops.readFile(absolutePath);
									chunks = singleTextChunk(buffer.toString("utf-8"));
								}
								const range = await readTextRangeFromChunks(chunks, {
									startLine,
									limit: lineLimit,
									maxLines: DEFAULT_MAX_LINES,
									maxBytes: DEFAULT_MAX_BYTES,
									signal,
								});
								if (aborted) return;
								if (startLine >= range.totalFileLines) {
									throw new Error(
										`Offset ${offset} is beyond end of file (${range.totalFileLines} lines total)`,
									);
								}
								const formatted = formatTextReadOutput({
									truncation: range.truncation,
									totalFileLines: range.totalFileLines,
									startLine,
									limit: lineLimit,
									firstLineBytes: range.firstLineBytes,
									filePath: file_path,
								});
								// `moreLines` 让下游(如 bg-shell 的 Read 探针)能区分"整读到了末尾"与
								// "`limit` 提前停",不靠解析提示文本。
								details = range.truncation.truncated
									? { truncation: range.truncation }
									: formatted.moreLines
										? { moreLines: true }
										: undefined;
								content = [{ type: "text", text: formatted.text }];
							}

							if (aborted) return;
							signal?.removeEventListener("abort", onAbort);
							resolve({ content, details });
						} catch (error: any) {
							signal?.removeEventListener("abort", onAbort);
							if (!aborted) reject(error);
						}
					})();
				},
			);
		},
		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const classification = !context.expanded ? getCompactReadClassification(args, context.cwd) : undefined;
			text.setText(
				classification
					? formatCompactReadCall(classification, args, theme)
					: formatReadCall(args, theme, context.cwd),
			);
			return text;
		},
		renderResult(result, options, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			text.setText(
				formatReadResult(context.args, result, options, theme, context.showImages, context.cwd, context.isError),
			);
			return text;
		},
	};
}

export function createReadTool(cwd: string, options?: ReadToolOptions): AgentTool<typeof readSchema> {
	return wrapToolDefinition(createReadToolDefinition(cwd, options));
}
