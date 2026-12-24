import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Box, Container, Spacer, Text } from "@earendil-works/pi-tui";
import { constants } from "fs";
import { access as fsAccess, readFile as fsReadFile, writeFile as fsWriteFile } from "fs/promises";
import { type Static, Type } from "typebox";
import { renderDiff } from "../../modes/interactive/components/diff.ts";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import { getExperimentalToolSampling } from "../experimental.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import type { ShellCwdTracker } from "../shell-cwd.ts";
import {
	applyEditsToNormalizedContent,
	computeEditsDiff,
	detectLineEnding,
	type Edit,
	type EditDiffError,
	type EditDiffResult,
	generateDiffString,
	generateUnifiedPatch,
	normalizeToLF,
	restoreLineEndings,
	stripBom,
} from "./edit-diff.ts";
import { withFileMutationQueue } from "./file-mutation-queue.ts";
import { formatFileNotFoundMessage, resolveFilePathAlias, resolveToCwd } from "./path-utils.ts";
import { renderToolPath, str } from "./render-utils.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

type EditPreview = EditDiffResult | EditDiffError;

type EditRenderState = {
	callComponent?: EditCallRenderComponent;
};

const editSchema = Type.Object(
	{
		// file_path 的模型可见描述;实现仍容忍相对路径,按实时 shell cwd 解析
		file_path: Type.String({ description: "The absolute path to the file to modify" }),
		old_string: Type.String({
			description: "Exact text to replace. Must be unique in the file unless replace_all is true.",
		}),
		new_string: Type.String({ description: "Text to replace old_string with." }),
		replace_all: Type.Optional(
			Type.Boolean({
				description:
					"If true, replace every occurrence of old_string (skip the uniqueness check). The match is exact — no whitespace, quote, or Unicode normalization is applied (unlike the default single-match path).",
			}),
		),
	},
	{},
);

export const editToolSystemPromptContribution = {
	snippet: "Make precise file edits with exact text replacement",
} as const;

export type EditToolInput = Static<typeof editSchema>;

// Legacy / variant forms accepted (best-effort) by prepareEditArguments: old sessions (incl.
// those recorded via the removed community pi-subagents extension), CLI/SDK callers, and
// callers that send camelCase variants.
type LegacyEditToolInput = {
	path?: unknown;
	file_path?: unknown;
	filePath?: unknown;
	file?: unknown;
	oldText?: unknown;
	newText?: unknown;
	oldString?: unknown;
	newString?: unknown;
	edits?: unknown;
	old_string?: unknown;
	new_string?: unknown;
	replace_all?: unknown;
	replaceAll?: unknown;
};

/** First argument that is a string, else undefined. */
function firstString(...values: unknown[]): string | undefined {
	for (const value of values) {
		if (typeof value === "string") return value;
	}
	return undefined;
}

export interface EditToolDetails {
	/** Display-oriented diff of the changes made */
	diff: string;
	/** Standard unified patch of the changes made */
	patch: string;
	/** Line number of the first change in the new file (for editor navigation) */
	firstChangedLine?: number;
}

/**
 * Pluggable operations for the edit tool.
 * Override these to delegate file editing to remote systems (for example SSH).
 */
export interface EditOperations {
	/** Read file contents as a Buffer */
	readFile: (absolutePath: string) => Promise<Buffer>;
	/** Write content to a file */
	writeFile: (absolutePath: string, content: string) => Promise<void>;
	/** Check if file is readable and writable (throw if not) */
	access: (absolutePath: string) => Promise<void>;
}

const defaultEditOperations: EditOperations = {
	readFile: (path) => fsReadFile(path),
	writeFile: (path, content) => fsWriteFile(path, content, "utf-8"),
	access: (path) => fsAccess(path, constants.R_OK | constants.W_OK),
};

export interface EditToolOptions {
	/** Custom operations for file editing. Default: local filesystem */
	operations?: EditOperations;
	/**
	 * 会话级 shell cwd:注入后相对路径按实时 shell 目录解析 —— Bash 里 `cd` 之后
	 * 与模型心智一致。省略时用构造时的固定 cwd(扩展/SDK 直连场景不变)。
	 */
	cwdState?: ShellCwdTracker;
}

function prepareEditArguments(input: unknown): EditToolInput {
	if (!input || typeof input !== "object") {
		return input as EditToolInput;
	}

	const args = input as LegacyEditToolInput;

	// File path: accept file_path / filePath / file / path, symmetric with Read/Write.
	const filePath = resolveFilePathAlias(args as Record<string, unknown>);

	// Top-level text pair (flat old_string/new_string, camelCase oldString/newString, legacy
	// oldText/newText) takes precedence over the edits[] array form.
	let oldText = firstString(args.old_string, args.oldString, args.oldText);
	let newText = firstString(args.new_string, args.newString, args.newText);

	// Only fall back to the edits[] array when no top-level text pair was provided. This keeps a
	// flat call that happens to carry a stray `edits[]` working, while a pure multi-edit edits[]
	// is rejected (the flat form is single-edit per call).
	if (oldText === undefined || newText === undefined) {
		let edits: unknown = args.edits;
		if (typeof edits === "string") {
			try {
				const parsed = JSON.parse(edits);
				if (Array.isArray(parsed)) edits = parsed;
			} catch {}
		}
		if (Array.isArray(edits)) {
			if (edits.length > 1) {
				throw new Error(
					"Multi-edit `edits[]` is no longer supported by the Edit tool. Split into multiple Edit calls (one old_string/new_string per call).",
				);
			}
			const first = edits[0] as { oldText?: unknown; newText?: unknown } | undefined;
			if (first) {
				oldText = firstString(oldText, first.oldText);
				newText = firstString(newText, first.newText);
			}
		}
	}

	if (filePath !== undefined && oldText !== undefined && newText !== undefined) {
		const result: EditToolInput = { file_path: filePath, old_string: oldText, new_string: newText };
		if (args.replace_all === true || args.replaceAll === true) {
			result.replace_all = true;
		}
		return result;
	}

	// Unrecognised or incomplete: return as-is so schema validation reports the precise missing field.
	return input as EditToolInput;
}

function validateEditInput(input: EditToolInput): { path: string; edits: Edit[] } {
	return {
		path: input.file_path,
		edits: [{ oldText: input.old_string, newText: input.new_string, replaceAll: input.replace_all === true }],
	};
}

type RenderableEditArgs = {
	path?: string;
	file_path?: string;
	edits?: Edit[];
	oldText?: string;
	newText?: string;
	old_string?: string;
	new_string?: string;
	replace_all?: boolean;
};

type EditToolResultLike = {
	content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
	details?: EditToolDetails;
};

type EditCallRenderComponent = Box & {
	preview?: EditPreview;
	previewArgsKey?: string;
	previewPending?: boolean;
	settledError?: boolean;
};

function createEditCallRenderComponent(): EditCallRenderComponent {
	return Object.assign(new Box(1, 1, (text: string) => text), {
		preview: undefined as EditPreview | undefined,
		previewArgsKey: undefined as string | undefined,
		previewPending: false,
		settledError: false,
	});
}

function getEditCallRenderComponent(state: EditRenderState, lastComponent: unknown): EditCallRenderComponent {
	if (lastComponent instanceof Box) {
		const component = lastComponent as EditCallRenderComponent;
		state.callComponent = component;
		return component;
	}
	if (state.callComponent) {
		return state.callComponent;
	}
	const component = createEditCallRenderComponent();
	state.callComponent = component;
	return component;
}

function getRenderablePreviewInput(args: RenderableEditArgs | undefined): { path: string; edits: Edit[] } | null {
	if (!args) {
		return null;
	}

	const path = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : null;
	if (!path) {
		return null;
	}

	// Canonical flat form.
	if (typeof args.old_string === "string" && typeof args.new_string === "string") {
		return {
			path,
			edits: [{ oldText: args.old_string, newText: args.new_string, replaceAll: args.replace_all === true }],
		};
	}

	// Legacy single-element edits[] (execute flattens it). Multi-edit edits[] is rejected by
	// prepareEditArguments, so do not preview it here — return null to fall through.
	if (
		Array.isArray(args.edits) &&
		args.edits.length === 1 &&
		args.edits.every((edit) => typeof edit?.oldText === "string" && typeof edit?.newText === "string")
	) {
		return { path, edits: args.edits };
	}

	if (typeof args.oldText === "string" && typeof args.newText === "string") {
		return { path, edits: [{ oldText: args.oldText, newText: args.newText }] };
	}

	return null;
}

function formatEditCall(args: RenderableEditArgs | undefined, theme: Theme, cwd: string): string {
	const pathDisplay = renderToolPath(str(args?.file_path ?? args?.path), theme, cwd);
	return `${theme.fg("toolTitle", theme.bold("edit"))} ${pathDisplay}`;
}

function formatEditResult(
	args: RenderableEditArgs | undefined,
	preview: EditPreview | undefined,
	result: EditToolResultLike,
	theme: Theme,
	isError: boolean,
): string | undefined {
	const rawPath = str(args?.file_path ?? args?.path);
	const previewDiff = preview && !("error" in preview) ? preview.diff : undefined;
	const previewError = preview && "error" in preview ? preview.error : undefined;
	if (isError) {
		const errorText = result.content
			.filter((c) => c.type === "text")
			.map((c) => c.text || "")
			.join("\n");
		if (!errorText || errorText === previewError) {
			return undefined;
		}
		return theme.fg("error", errorText);
	}

	const resultDiff = result.details?.diff;
	if (resultDiff && resultDiff !== previewDiff) {
		return renderDiff(resultDiff, { filePath: rawPath ?? undefined });
	}

	return undefined;
}

function getEditHeaderBg(
	preview: EditPreview | undefined,
	settledError: boolean | undefined,
	theme: Theme,
): (text: string) => string {
	if (preview) {
		if ("error" in preview) {
			return (text: string) => theme.bg("toolErrorBg", text);
		}
		return (text: string) => theme.bg("toolSuccessBg", text);
	}
	if (settledError) {
		return (text: string) => theme.bg("toolErrorBg", text);
	}
	return (text: string) => theme.bg("toolPendingBg", text);
}

function buildEditCallComponent(
	component: EditCallRenderComponent,
	args: RenderableEditArgs | undefined,
	theme: Theme,
	cwd: string,
): EditCallRenderComponent {
	component.setBgFn(getEditHeaderBg(component.preview, component.settledError, theme));
	component.clear();
	component.addChild(new Text(formatEditCall(args, theme, cwd), 0, 0));

	if (!component.preview) {
		return component;
	}

	const body =
		"error" in component.preview ? theme.fg("error", component.preview.error) : renderDiff(component.preview.diff);
	component.addChild(new Spacer(1));
	component.addChild(new Text(body, 0, 0));
	return component;
}

function setEditPreview(
	component: EditCallRenderComponent,
	preview: EditPreview,
	argsKey: string | undefined,
): boolean {
	const current = component.preview;
	const changed =
		current === undefined ||
		("error" in current && "error" in preview
			? current.error !== preview.error
			: "error" in current !== "error" in preview) ||
		(!("error" in current) &&
			!("error" in preview) &&
			(current.diff !== preview.diff || current.firstChangedLine !== preview.firstChangedLine));
	component.preview = preview;
	component.previewArgsKey = argsKey;
	component.previewPending = false;
	return changed;
}

export function createEditToolDefinition(
	cwd: string,
	options?: EditToolOptions,
): ToolDefinition<typeof editSchema, EditToolDetails | undefined, EditRenderState> {
	const ops = options?.operations ?? defaultEditOperations;
	return {
		name: "Edit",
		label: "Edit",
		description: `Performs exact string replacements in files.

Usage:
- Read the file before editing it, and re-read it if it may have changed since your last read: \`old_string\` must match the file's current bytes exactly, including indentation and newlines.
- Read returns the raw file content with no line-number prefixes: copy \`old_string\` from it as-is.
- ALWAYS prefer editing existing files in the codebase. NEVER write new files unless explicitly required.
- Only use emojis if the user explicitly requests it. Avoid adding emojis to files unless asked.
- The edit will FAIL if \`old_string\` is not unique in the file. Provide a larger string with more surrounding context to make it unique, or set \`replace_all\` to true to replace every occurrence.
- With \`replace_all: true\` the match is exact: it does NOT apply the whitespace/quote/Unicode normalization the default path uses, so copy \`old_string\` verbatim from the file.`,
		promptSnippet: editToolSystemPromptContribution.snippet,
		parameters: editSchema,
		// Edit/Write 不声明批内并行(工具默认 false)→ 批内屏障:同一轮里的
		// `Write(f)` 与 `Read(f)` 不会并行(写入未落盘时读到旧内容是静默错)。
		executionMode: "sequential",
		constrainedSampling: getExperimentalToolSampling(),
		renderShell: "self",
		prepareArguments: prepareEditArguments,
		async execute(_toolCallId, input: EditToolInput, signal?: AbortSignal, _onUpdate?, _ctx?) {
			const { path, edits } = validateEditInput(input);
			// 解析基准:注入了会话级 shell cwd 就跟随实时值,否则用构造时的固定 cwd。
			const absolutePath = resolveToCwd(path, options?.cwdState?.get() ?? cwd);

			return withFileMutationQueue(absolutePath, async () => {
				// Do not reject from an abort event listener here: that would release the
				// mutation queue while an in-flight filesystem operation may still finish.
				// Checking signal.aborted after each await observes the same aborts while
				// keeping the queue locked until the current operation has settled.
				const throwIfAborted = (): void => {
					if (signal?.aborted) throw new Error("Operation aborted");
				};

				throwIfAborted();

				// Check if file exists.
				try {
					await ops.access(absolutePath);
				} catch (error: unknown) {
					throwIfAborted();
					const code = error instanceof Error && "code" in error ? (error as { code?: string }).code : undefined;
					// 文件不存在时给同款兜底文案(当前目录 + Did you mean);
					// 其余访问错误保留原有 "Could not edit file: x. Error code: EACCES." 形态。
					if (code === "ENOENT") {
						throw new Error(await formatFileNotFoundMessage(absolutePath, options?.cwdState?.get() ?? cwd));
					}
					const errorMessage = code !== undefined ? `Error code: ${code}` : String(error);
					throw new Error(`Could not edit file: ${path}. ${errorMessage}.`);
				}
				throwIfAborted();

				// Read the file. 写入端固定按 UTF-8 编码,非 UTF-8 文件(GBK/UTF-16/二进制)读成
				// U+FFFD 再写回会静默腐蚀原始字节,所以这里用 fatal 解码直接拒绝(ignoreBOM 保持
				// 与 toString("utf-8") 相同的 BOM 行为,交给下面的 stripBom 处理)。
				const buffer = await ops.readFile(absolutePath);
				let rawContent: string;
				try {
					rawContent = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
				} catch {
					throw new Error(
						`Cannot edit ${path}: the file is not valid UTF-8. Convert it to UTF-8 first; editing it would overwrite the original bytes.`,
					);
				}
				throwIfAborted();

				// Strip BOM before matching. The model will not include an invisible BOM in oldText.
				const { bom, text: content } = stripBom(rawContent);
				const originalEnding = detectLineEnding(content);
				const normalizedContent = normalizeToLF(content);
				const { baseContent, newContent } = applyEditsToNormalizedContent(normalizedContent, edits, path);
				throwIfAborted();

				const finalContent = bom + restoreLineEndings(newContent, originalEnding);
				await ops.writeFile(absolutePath, finalContent);
				throwIfAborted();

				const diffResult = generateDiffString(baseContent, newContent);
				const patch = generateUnifiedPatch(path, baseContent, newContent);
				return {
					content: [
						{
							type: "text",
							text: `Successfully replaced ${edits.length} block(s) in ${path}.`,
						},
					],
					details: { diff: diffResult.diff, patch, firstChangedLine: diffResult.firstChangedLine },
				};
			});
		},
		renderCall(args, theme, context) {
			const component = getEditCallRenderComponent(context.state, context.lastComponent);
			const previewInput = getRenderablePreviewInput(args as RenderableEditArgs | undefined);
			const argsKey = previewInput
				? JSON.stringify({ path: previewInput.path, edits: previewInput.edits })
				: undefined;

			if (component.previewArgsKey !== argsKey) {
				component.preview = undefined;
				component.previewArgsKey = argsKey;
				component.previewPending = false;
				component.settledError = false;
			}

			if (context.argsComplete && previewInput && !component.preview && !component.previewPending) {
				component.previewPending = true;
				const requestKey = argsKey;
				void computeEditsDiff(previewInput.path, previewInput.edits, context.cwd).then((preview) => {
					if (component.previewArgsKey === requestKey) {
						setEditPreview(component, preview, requestKey);
						context.invalidate();
					}
				});
			}

			return buildEditCallComponent(component, args, theme, context.cwd);
		},
		renderResult(result, _options, theme, context) {
			const callComponent = context.state.callComponent;
			const previewInput = getRenderablePreviewInput(context.args as RenderableEditArgs | undefined);
			const argsKey = previewInput
				? JSON.stringify({ path: previewInput.path, edits: previewInput.edits })
				: undefined;
			const typedResult = result as EditToolResultLike;
			const resultDiff = !context.isError ? typedResult.details?.diff : undefined;
			let changed = false;
			if (callComponent) {
				if (typeof resultDiff === "string") {
					changed =
						setEditPreview(
							callComponent,
							{ diff: resultDiff, firstChangedLine: typedResult.details?.firstChangedLine },
							argsKey,
						) || changed;
				}
				if (callComponent.settledError !== context.isError) {
					callComponent.settledError = context.isError;
					changed = true;
				}
				if (changed) {
					buildEditCallComponent(
						callComponent,
						context.args as RenderableEditArgs | undefined,
						theme,
						context.cwd,
					);
				}
			}

			const output = formatEditResult(context.args, callComponent?.preview, typedResult, theme, context.isError);
			const component = (context.lastComponent as Container | undefined) ?? new Container();
			component.clear();
			if (!output) {
				return component;
			}
			component.addChild(new Spacer(1));
			component.addChild(new Text(output, 1, 0));
			return component;
		},
	};
}

export function createEditTool(cwd: string, options?: EditToolOptions): AgentTool<typeof editSchema> {
	return wrapToolDefinition(createEditToolDefinition(cwd, options));
}
