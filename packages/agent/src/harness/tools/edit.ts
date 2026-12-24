import { type Static, Type } from "typebox";
import type { AgentHarnessTool, FileError } from "../types.ts";
import {
	applyEditsToNormalizedContent,
	detectLineEnding,
	type Edit,
	generateDiffString,
	generateUnifiedPatch,
	normalizeToLF,
	restoreLineEndings,
	stripBom,
} from "./edit-diff.ts";
import { withFileMutationQueue } from "./file-mutation-queue.ts";
import { resolveFilePathAlias, resolveToolPath } from "./path-utils.ts";
import type { ExecutionToolContext } from "./tool-context.ts";

const editSchema = Type.Object(
	{
		// file_path 的模型可见描述;实现仍容忍相对路径,按 env.cwd(随 Bash 的 `cd` 走)解析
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

export type EditToolInput = Static<typeof editSchema>;

// Legacy / variant forms accepted (best-effort) by prepareEditArguments.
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
	diff: string;
	patch: string;
	firstChangedLine?: number;
}

function prepareEditArguments(input: unknown): EditToolInput {
	if (!input || typeof input !== "object") return input as EditToolInput;
	const args = input as LegacyEditToolInput;

	// File path: accept file_path / filePath / file / path, symmetric with Read/Write.
	const filePath = resolveFilePathAlias(args as Record<string, unknown>);

	// Top-level text pair takes precedence over the edits[] array form.
	let oldText = firstString(args.old_string, args.oldString, args.oldText);
	let newText = firstString(args.new_string, args.newString, args.newText);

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

	return input as EditToolInput;
}

function validateEditInput(input: EditToolInput): { path: string; edits: Edit[] } {
	return {
		path: input.file_path,
		edits: [{ oldText: input.old_string, newText: input.new_string, replaceAll: input.replace_all === true }],
	};
}

function editAccessError(path: string, error: FileError): Error {
	return new Error(`Could not edit file: ${path}. Error code: ${error.code}.`, { cause: error });
}

export function createEditTool<TContext extends ExecutionToolContext = ExecutionToolContext>(): AgentHarnessTool<
	TContext,
	typeof editSchema,
	EditToolDetails | undefined
> {
	return {
		name: "Edit",
		label: "Edit",
		description:
			"Performs exact string replacements in files. `old_string` must match exactly (including whitespace and newlines) and be unique in the file; if it appears multiple times, add more surrounding context or set `replace_all` to true. `replace_all: true` replaces every occurrence with an exact match (no whitespace/quote/Unicode normalization). For multiple disjoint changes, make multiple Edit calls.",
		parameters: editSchema,
		executionMode: "sequential",
		prepareArguments: prepareEditArguments,
		async execute(_toolCallId, input, signal, _onUpdate, { env }) {
			const { path, edits } = validateEditInput(input);
			const absolutePath = await resolveToolPath(env, path, signal);
			return withFileMutationQueue(env, absolutePath, async () => {
				if (signal?.aborted) throw new Error("Operation aborted");
				const info = await env.fileInfo(absolutePath, signal);
				if (!info.ok) throw editAccessError(path, info.error);
				if (info.value.kind !== "file" && info.value.kind !== "symlink") {
					throw new Error(`Could not edit file: ${path}. Path is not a file.`);
				}

				const readResult = await env.readTextFile(absolutePath, signal);
				if (!readResult.ok) throw editAccessError(path, readResult.error);
				if (signal?.aborted) throw new Error("Operation aborted");

				const { bom, text: content } = stripBom(readResult.value);
				const originalEnding = detectLineEnding(content);
				const normalizedContent = normalizeToLF(content);
				const { baseContent, newContent } = applyEditsToNormalizedContent(normalizedContent, edits, path);
				if (signal?.aborted) throw new Error("Operation aborted");

				const finalContent = bom + restoreLineEndings(newContent, originalEnding);
				const writeResult = await env.writeFile(absolutePath, finalContent, signal);
				if (!writeResult.ok) throw editAccessError(path, writeResult.error);
				if (signal?.aborted) throw new Error("Operation aborted");

				const diffResult = generateDiffString(baseContent, newContent);
				return {
					content: [{ type: "text", text: `Successfully replaced ${edits.length} block(s) in ${path}.` }],
					details: {
						diff: diffResult.diff,
						patch: generateUnifiedPatch(path, baseContent, newContent),
						firstChangedLine: diffResult.firstChangedLine,
					},
				};
			});
		},
	};
}
