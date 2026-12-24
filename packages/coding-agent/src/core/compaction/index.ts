/**
 * Compaction and summarization utilities.
 */

export * from "./branch-summarization.ts";
export * from "./compaction.ts";
// Explicit list rather than `export *`: the rest of this module is implementation
// detail (constants, content helpers, the text-form predicates), and a star export
// turns every one of them into something callers can come to depend on. Tests
// reach the internals through the module path instead.
export {
	CLEARED_OUTPUT_MARKER,
	decideToolResultGc,
	getToolResultGcBridge,
	hasOverBudgetToolResultRun,
	type ProjectedEntryMessage,
	registerToolResultGcBridge,
	spillToolResult,
	type ToolResultCandidate,
	type ToolResultGcBridge,
	unregisterToolResultGcBridge,
} from "./tool-result-gc.ts";
export * from "./utils.ts";
