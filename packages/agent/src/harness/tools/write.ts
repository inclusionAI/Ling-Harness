import { type Static, Type } from "typebox";
import type { AgentHarnessTool } from "../types.ts";
import { getOrThrow } from "../types.ts";
import { withFileMutationQueue } from "./file-mutation-queue.ts";
import { normalizeFilePathArg, resolveToolPath } from "./path-utils.ts";
import type { ExecutionToolContext } from "./tool-context.ts";

const writeSchema = Type.Object({
	// file_path 的模型可见描述;实现仍容忍相对路径,按 env.cwd(随 Bash 的 `cd` 走)解析
	file_path: Type.String({ description: "The absolute path to the file to write (must be absolute, not relative)" }),
	content: Type.String({ description: "Content to write to the file" }),
});

export type WriteToolInput = Static<typeof writeSchema>;

/** Accept the legacy `path`/`filePath`/`file` aliases for `file_path`. See path-utils.ts. */
function prepareWriteArguments(args: unknown): WriteToolInput {
	if (!args || typeof args !== "object") return args as WriteToolInput;
	return normalizeFilePathArg(args as Record<string, unknown>) as WriteToolInput;
}

export function createWriteTool<TContext extends ExecutionToolContext = ExecutionToolContext>(): AgentHarnessTool<
	TContext,
	typeof writeSchema,
	undefined
> {
	return {
		name: "Write",
		label: "Write",
		description:
			"Write content to a file. Creates the file if it doesn't exist, overwrites if it does. Automatically creates parent directories.",
		parameters: writeSchema,
		executionMode: "sequential",
		prepareArguments: prepareWriteArguments,
		async execute(_toolCallId, { file_path, content }, signal, _onUpdate, { env }) {
			const absolutePath = await resolveToolPath(env, file_path, signal);
			return withFileMutationQueue(env, absolutePath, async () => {
				if (signal?.aborted) throw new Error("Operation aborted");
				getOrThrow(await env.writeFile(absolutePath, content, signal));
				if (signal?.aborted) throw new Error("Operation aborted");
				return {
					content: [{ type: "text", text: `Successfully wrote ${content.length} bytes to ${file_path}` }],
					details: undefined,
				};
			});
		},
	};
}
