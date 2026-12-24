// Core Agent

export { uuidv7 } from "@earendil-works/pi-ai";
export type {
	AttributeValue,
	ExactTelemetryAttributes,
	InferEventAttributes,
	InferOptionalAttributes,
	InferRequiredAndOptionalAttributes,
	InferStartAttributes,
	RecordedTelemetryEvent,
	RecordedTelemetrySpan,
	SchemaTelemetrySpan,
	SpanAttributes,
	SpanAttributes as TelemetrySpanAttributes,
	SpanOptions,
	SpanStatus,
	TelemetryAttributeDefinition,
	TelemetryAttributeMetadata,
	TelemetryAttributeType,
	TelemetryContext,
	TelemetryEventAttributeDefinition,
	TelemetryEventDefinition,
	TelemetryParentDefinition,
	TelemetrySchemaDefinition,
	TelemetrySchemaSpanEndAttributes,
	TelemetrySchemaSpanEventAttributes,
	TelemetrySchemaSpanEventName,
	TelemetrySchemaSpanName,
	TelemetrySchemaSpanStartAttributes,
	TelemetrySchemaSpanUnion,
	TelemetrySpan,
	TelemetrySpanDefinition,
	TelemetryStartAttributeDefinition,
	TypedSpanStarter,
} from "@earendil-works/pi-telemetry";
export {
	createTypedSpanStarter,
	defineTelemetrySchema,
	InMemoryTelemetryContext,
	NOOP_TELEMETRY_CONTEXT,
} from "@earendil-works/pi-telemetry";
export * from "./agent.ts";
// Loop functions
export * from "./agent-loop.ts";
export * from "./harness/agent-harness.ts";
export {
	type BranchPreparation,
	type BranchSummaryResult,
	type CollectEntriesResult,
	collectEntriesForBranchSummary,
	type GenerateBranchSummaryOptions,
	generateBranchSummary,
	prepareBranchEntries,
} from "./harness/compaction/branch-summarization.ts";
export {
	// 显式包含: 测试隔离用, 插件测试经包名导入(先例: coding-agent 的 _resetTelemetrySinkForTest)
	_resetCompactGuardBridgeForTest,
	type CompactGuardBridge,
	type CompactGuardEnhanceSummaryArgs,
	type CompactGuardSummarizationResolution,
	type CompactGuardTurnPrefixFoldArgs,
	getCompactGuardBridge,
	registerCompactGuardBridge,
	unregisterCompactGuardBridge,
} from "./harness/compaction/compact-guard-bridge.ts";
export {
	type CompactionModelWindow,
	type CompactionPreparation,
	type CompactionSettings,
	type CompactionTrigger,
	type CompactResult,
	calculateContextTokens,
	clampKeepRecentTokens,
	clampReserveTokensToWindow,
	compact,
	compactionTriggerForOutputRoom,
	DEFAULT_COMPACTION_SETTINGS,
	deriveReserveTokens,
	estimateContextTokens,
	estimateTokens,
	findCutPoint,
	findTurnStartIndex,
	formatTruncationMarker,
	generateSummary,
	generateSummaryWithUsage,
	getLastAssistantUsage,
	MAX_COMPACTION_RESERVE_WINDOW_RATIO,
	MAX_OUTPUT_RESERVE_WINDOW_RATIO,
	MAX_SUMMARY_OUTPUT_TOKENS,
	MIN_REQUEST_OUTPUT_TOKENS,
	OUTPUT_RESERVE_SAFETY_TOKENS,
	outputRoomBelowFloor,
	prepareCompaction,
	SUMMARIZATION_PROMPT,
	serializeConversation,
	shouldCompact,
	summarizationMaxOutputTokens,
	summarizationTokensUpperBound,
	TURN_PREFIX_SUMMARIZATION_PROMPT,
	UPDATE_SUMMARIZATION_INSTRUCTIONS,
	UPDATE_SUMMARIZATION_PROMPT,
} from "./harness/compaction/compaction.ts";
export * from "./harness/messages.ts";
export * from "./harness/prompt-templates.ts";
// Harness
export * from "./harness/result.ts";
export * from "./harness/session/index.ts";
export * from "./harness/skills.ts";
export * from "./harness/system-prompt.ts";
export type {
	AiSpan,
	AiSpanAttributes,
	AiSpanEndAttributes,
	AiSpanEventAttributes,
	AiSpanEventName,
	AiSpanName,
	AiSpanStartAttributes,
	AiTelemetrySpan,
	HarnessSpan,
	HarnessSpanAttributes,
	HarnessSpanEndAttributes,
	HarnessSpanEventAttributes,
	HarnessSpanEventName,
	HarnessSpanName,
	HarnessSpanStartAttributes,
	HarnessTelemetrySpan,
} from "./harness/telemetry.ts";
export {
	AGENT_TELEMETRY_SCHEMAS,
	AI_TELEMETRY_SCHEMA,
	HARNESS_TELEMETRY_SCHEMA,
	startAiSpan,
	startHarnessSpan,
} from "./harness/telemetry.ts";
export * from "./harness/tools/index.ts";
export {
	type AgentHarnessResources,
	type AgentHarnessStreamOptions,
	type AgentHarnessStreamOptionsPatch,
	type AgentHarnessTool,
	type AgentHarnessToolContextSource,
	BranchSummaryError,
	type BranchSummaryErrorCode,
	CompactionError,
	type CompactionErrorCode,
	type ExecutionEnv,
	ExecutionError,
	type ExecutionErrorCode,
	err,
	FileError,
	type FileErrorCode,
	type FileInfo,
	type FileKind,
	type FileSystem,
	getOrThrow,
	getOrUndefined,
	ok,
	type PromptTemplate,
	type Shell,
	type ShellExecOptions,
	type Skill,
	toError,
} from "./harness/types.ts";
export * from "./harness/utils/bash-utils.ts";
export * from "./harness/utils/shell-output.ts";
export * from "./harness/utils/truncate.ts";
// Proxy utilities
export * from "./proxy.ts";
export * from "./search/index.ts";
// Stream defaults
export { setDefaultStreamFn } from "./stream-fn.ts";
// Types
export * from "./types.ts";
