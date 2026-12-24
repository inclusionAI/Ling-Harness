export {
	type BashOperations,
	type BashSpawnContext,
	type BashSpawnHook,
	type BashToolDetails,
	type BashToolInput,
	type BashToolOptions,
	createBashTool,
	createBashToolDefinition,
	createLocalBashOperations,
} from "./bash.ts";
export {
	createEditTool,
	createEditToolDefinition,
	type EditOperations,
	type EditToolDetails,
	type EditToolInput,
	type EditToolOptions,
} from "./edit.ts";
export { withFileMutationQueue } from "./file-mutation-queue.ts";
export {
	createFindTool,
	createFindToolDefinition,
	type FindOperations,
	type FindToolDetails,
	type FindToolInput,
	type FindToolOptions,
} from "./find.ts";
export {
	createGrepTool,
	createGrepToolDefinition,
	type GrepOperations,
	type GrepToolDetails,
	type GrepToolInput,
	type GrepToolOptions,
} from "./grep.ts";
export {
	createLsTool,
	createLsToolDefinition,
	type LsOperations,
	type LsToolDetails,
	type LsToolInput,
	type LsToolOptions,
} from "./ls.ts";
export {
	createReadTool,
	createReadToolDefinition,
	type ReadOperations,
	type ReadToolDetails,
	type ReadToolInput,
	type ReadToolOptions,
} from "./read.ts";
export {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	type TruncationOptions,
	type TruncationResult,
	truncateHead,
	truncateLine,
	truncateTail,
} from "./truncate.ts";
export {
	createWriteTool,
	createWriteToolDefinition,
	type WriteOperations,
	type WriteToolInput,
	type WriteToolOptions,
} from "./write.ts";

import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ToolDefinition } from "../extensions/types.ts";
import type { ShellCwdTracker } from "../shell-cwd.ts";
import { type BashToolOptions, createBashTool, createBashToolDefinition } from "./bash.ts";
import { createEditTool, createEditToolDefinition, type EditToolOptions } from "./edit.ts";
import { createFindTool, createFindToolDefinition, type FindToolOptions } from "./find.ts";
import { createGrepTool, createGrepToolDefinition, type GrepToolOptions } from "./grep.ts";
import { createLsTool, createLsToolDefinition, type LsToolOptions } from "./ls.ts";
import { createReadTool, createReadToolDefinition, type ReadToolOptions } from "./read.ts";
import { createWriteTool, createWriteToolDefinition, type WriteToolOptions } from "./write.ts";

export type Tool = AgentTool<any>;
export type ToolDef = ToolDefinition<any, any>;
export type ToolName = "Read" | "Bash" | "Edit" | "Write" | "grep" | "find" | "ls";
export const allToolNames: Set<ToolName> = new Set(["Read", "Bash", "Edit", "Write", "grep", "find", "ls"]);

export interface ToolsOptions {
	read?: ReadToolOptions;
	bash?: BashToolOptions;
	write?: WriteToolOptions;
	edit?: EditToolOptions;
	grep?: GrepToolOptions;
	find?: FindToolOptions;
	ls?: LsToolOptions;
	/**
	 * 共享的会话级 shell cwd:注入后所有按 cwd 解析相对路径的工具
	 * (Read/Write/Edit/grep/find/ls,以及 Bash 的执行目录)都跟随实时 shell 目录 —— Bash 里 `cd` 之后,
	 * 相对路径与模型心智一致。省略时各工具用自己的固定 cwd(扩展/SDK 直连场景不变)。
	 */
	cwdState?: ShellCwdTracker;
}

/** 把共享的 shell cwd 追踪器并入单个工具的选项(工具自带时优先;未提供时保持工具的固定 cwd)。 */
function withCwdState<T extends { cwdState?: ShellCwdTracker }>(
	toolOptions: T | undefined,
	shared: ShellCwdTracker | undefined,
): T | undefined {
	if (shared === undefined || toolOptions?.cwdState !== undefined) return toolOptions;
	return { ...toolOptions, cwdState: shared } as T;
}

export function createToolDefinition(toolName: ToolName, cwd: string, options?: ToolsOptions): ToolDef {
	switch (toolName) {
		case "Read":
			return createReadToolDefinition(cwd, withCwdState(options?.read, options?.cwdState));
		case "Bash":
			return createBashToolDefinition(cwd, withCwdState(options?.bash, options?.cwdState));
		case "Edit":
			return createEditToolDefinition(cwd, withCwdState(options?.edit, options?.cwdState));
		case "Write":
			return createWriteToolDefinition(cwd, withCwdState(options?.write, options?.cwdState));
		case "grep":
			return createGrepToolDefinition(cwd, withCwdState(options?.grep, options?.cwdState));
		case "find":
			return createFindToolDefinition(cwd, withCwdState(options?.find, options?.cwdState));
		case "ls":
			return createLsToolDefinition(cwd, withCwdState(options?.ls, options?.cwdState));
		default:
			throw new Error(`Unknown tool name: ${toolName}`);
	}
}

export function createTool(toolName: ToolName, cwd: string, options?: ToolsOptions): Tool {
	switch (toolName) {
		case "Read":
			return createReadTool(cwd, withCwdState(options?.read, options?.cwdState));
		case "Bash":
			return createBashTool(cwd, withCwdState(options?.bash, options?.cwdState));
		case "Edit":
			return createEditTool(cwd, withCwdState(options?.edit, options?.cwdState));
		case "Write":
			return createWriteTool(cwd, withCwdState(options?.write, options?.cwdState));
		case "grep":
			return createGrepTool(cwd, withCwdState(options?.grep, options?.cwdState));
		case "find":
			return createFindTool(cwd, withCwdState(options?.find, options?.cwdState));
		case "ls":
			return createLsTool(cwd, withCwdState(options?.ls, options?.cwdState));
		default:
			throw new Error(`Unknown tool name: ${toolName}`);
	}
}

export function createCodingToolDefinitions(cwd: string, options?: ToolsOptions): ToolDef[] {
	return [
		createReadToolDefinition(cwd, withCwdState(options?.read, options?.cwdState)),
		createBashToolDefinition(cwd, withCwdState(options?.bash, options?.cwdState)),
		createEditToolDefinition(cwd, withCwdState(options?.edit, options?.cwdState)),
		createWriteToolDefinition(cwd, withCwdState(options?.write, options?.cwdState)),
	];
}

export function createReadOnlyToolDefinitions(cwd: string, options?: ToolsOptions): ToolDef[] {
	return [
		createReadToolDefinition(cwd, withCwdState(options?.read, options?.cwdState)),
		createGrepToolDefinition(cwd, withCwdState(options?.grep, options?.cwdState)),
		createFindToolDefinition(cwd, withCwdState(options?.find, options?.cwdState)),
		createLsToolDefinition(cwd, withCwdState(options?.ls, options?.cwdState)),
	];
}

export function createAllToolDefinitions(cwd: string, options?: ToolsOptions): Record<ToolName, ToolDef> {
	return {
		Read: createReadToolDefinition(cwd, withCwdState(options?.read, options?.cwdState)),
		Bash: createBashToolDefinition(cwd, withCwdState(options?.bash, options?.cwdState)),
		Edit: createEditToolDefinition(cwd, withCwdState(options?.edit, options?.cwdState)),
		Write: createWriteToolDefinition(cwd, withCwdState(options?.write, options?.cwdState)),
		grep: createGrepToolDefinition(cwd, withCwdState(options?.grep, options?.cwdState)),
		find: createFindToolDefinition(cwd, withCwdState(options?.find, options?.cwdState)),
		ls: createLsToolDefinition(cwd, withCwdState(options?.ls, options?.cwdState)),
	};
}

export function createCodingTools(cwd: string, options?: ToolsOptions): Tool[] {
	return [
		createReadTool(cwd, withCwdState(options?.read, options?.cwdState)),
		createBashTool(cwd, withCwdState(options?.bash, options?.cwdState)),
		createEditTool(cwd, withCwdState(options?.edit, options?.cwdState)),
		createWriteTool(cwd, withCwdState(options?.write, options?.cwdState)),
	];
}

export function createReadOnlyTools(cwd: string, options?: ToolsOptions): Tool[] {
	return [
		createReadTool(cwd, withCwdState(options?.read, options?.cwdState)),
		createGrepTool(cwd, withCwdState(options?.grep, options?.cwdState)),
		createFindTool(cwd, withCwdState(options?.find, options?.cwdState)),
		createLsTool(cwd, withCwdState(options?.ls, options?.cwdState)),
	];
}

export function createAllTools(cwd: string, options?: ToolsOptions): Record<ToolName, Tool> {
	return {
		Read: createReadTool(cwd, withCwdState(options?.read, options?.cwdState)),
		Bash: createBashTool(cwd, withCwdState(options?.bash, options?.cwdState)),
		Edit: createEditTool(cwd, withCwdState(options?.edit, options?.cwdState)),
		Write: createWriteTool(cwd, withCwdState(options?.write, options?.cwdState)),
		grep: createGrepTool(cwd, withCwdState(options?.grep, options?.cwdState)),
		find: createFindTool(cwd, withCwdState(options?.find, options?.cwdState)),
		ls: createLsTool(cwd, withCwdState(options?.ls, options?.cwdState)),
	};
}
