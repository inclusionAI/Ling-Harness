/**
 * AgentSession - Core abstraction for agent lifecycle and session management.
 *
 * This class is shared between all run modes (interactive, print, rpc).
 * It encapsulates:
 * - Agent state access
 * - Event subscription with automatic session persistence
 * - Model and thinking level management
 * - Compaction (manual and auto)
 * - Bash execution
 * - Session switching and branching
 *
 * Modes use this class and add their own I/O layer on top.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import type {
	AfterToolCallResult,
	Agent,
	AgentContext,
	AgentEvent,
	AgentMessage,
	AgentState,
	AgentTool,
	AgentToolResult,
	BeforeToolCallResult,
	PrepareNextTurnContext,
	ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import {
	type CompactionTrigger,
	compactionTriggerForOutputRoom,
	mergeAfterToolCallResult,
	outputRoomBelowFloor,
} from "@earendil-works/pi-agent-core";
import type { SystemMessage } from "@earendil-works/pi-ai";
import { contentText, validateToolArguments } from "@earendil-works/pi-ai";
import type {
	AssistantMessage,
	AuthResult,
	ImageContent,
	Model,
	ProviderHeaders,
	TextContent,
	Usage,
} from "@earendil-works/pi-ai/compat";
import {
	clampMaxTokensToWindow,
	clampThinkingLevel,
	cleanupSessionResources,
	getSupportedThinkingLevels,
	isContextOverflow,
	isRecoverableLength,
	isRetryableAssistantError,
	modelsAreEqual,
	type RetryCallbacks,
	resetApiProviders,
	streamSimple,
} from "@earendil-works/pi-ai/compat";
import { getThemeByName, theme } from "../modes/interactive/theme/theme.ts";
import { stripFrontmatter } from "../utils/frontmatter.ts";
import { resolvePath } from "../utils/paths.ts";
import { sleep } from "../utils/sleep.ts";
import { normalizeToolResultImages } from "../utils/tool-result-images.ts";
import { formatNoApiKeyFoundMessage, formatNoModelSelectedMessage } from "./auth-guidance.ts";
import { type BashResult, executeBashWithOperations } from "./bash-executor.ts";
import {
	CLEARED_OUTPUT_MARKER,
	type CompactionPreparation,
	type CompactionResult,
	calculateContextTokens,
	collectEntriesForBranchSummary,
	compact,
	decideToolResultGc,
	estimateContextTokens,
	estimateProjectedContextTokens,
	estimateRequestPrefixTokens,
	estimateTokens,
	generateBranchSummary,
	getToolResultGcBridge,
	hasOverBudgetToolResultRun,
	prepareCompaction,
	shouldCompact,
	spillToolResult,
} from "./compaction/index.ts";
import { DEFAULT_THINKING_LEVEL, THINKING_LEVEL_OPTIONS } from "./defaults.ts";
import { exportSessionToHtml, type ToolHtmlRenderer } from "./export-html/index.ts";
import { createToolHtmlRenderer } from "./export-html/tool-renderer.ts";
import {
	type ContextUsage,
	type ExtensionCommandContextActions,
	type ExtensionErrorListener,
	type ExtensionMode,
	type ExtensionNestedToolCallOutcome,
	ExtensionRunner,
	type ExtensionUIContext,
	type InputSource,
	isSearchableToolExposure,
	type MessageEndEvent,
	type MessageStartEvent,
	type MessageUpdateEvent,
	type ReplacedSessionContext,
	type SessionBeforeCompactResult,
	type SessionBeforeTreeResult,
	type SessionCompactFailedEvent,
	type SessionStartEvent,
	type ShutdownHandler,
	type ToolDefinition,
	type ToolExecutionEndEvent,
	type ToolExecutionStartEvent,
	type ToolExecutionUpdateEvent,
	type ToolExposure,
	type ToolInfo,
	type ToolLoadout,
	type TreePreparation,
	type TurnEndEvent,
	type TurnStartEvent,
	wrapRegisteredTools,
} from "./extensions/index.ts";
import { type BeforeAgentStartTrigger, emitSessionShutdownEvent } from "./extensions/runner.ts";
import type { BashExecutionMessage, CustomMessage } from "./messages.ts";
import { ModelRegistry } from "./model-registry.ts";
import type { ModelRuntime } from "./model-runtime.ts";
import { logRawStderrLine } from "./output-guard.ts";
import { getOutputGuardBridge } from "./output-guard-bridge.ts";
import { expandPromptTemplate, type PromptTemplate } from "./prompt-templates.ts";
import type { ResourceExtensionPaths, ResourceLoader } from "./resource-loader.ts";
import type { BranchSummaryEntry, CompactionEntry, SessionEntry, SessionManager } from "./session-manager.ts";
import { CURRENT_SESSION_VERSION, getLatestCompactionEntry, type SessionHeader } from "./session-manager.ts";
import { resolveSpillTarget, type SpillTarget } from "./session-spill.ts";
import type { CompactionModelRef, ResolvedCompactionSettings, SettingsManager } from "./settings-manager.ts";
import { ShellCwdTracker } from "./shell-cwd.ts";
import type { SlashCommandInfo } from "./slash-commands.ts";
import { createSyntheticSourceInfo, type SourceInfo } from "./source-info.ts";
import { type BuildSystemPromptOptions, buildSystemPrompt } from "./system-prompt.ts";
import {
	applyToolModifiers,
	type CodemodeSwitch,
	codemodeModeOverride,
	createToolNameMatcher,
	DEFAULT_ACTIVE_TOOL_NAMES,
} from "./tool-selection.ts";
import { type BashOperations, createLocalBashOperations } from "./tools/bash.ts";
import { createAllToolDefinitions } from "./tools/index.ts";
import { createToolDefinitionFromAgentTool } from "./tools/tool-definition-wrapper.ts";
import { scanSessionUsage } from "./usage-totals.ts";

// ============================================================================
// Skill Block Parsing
// ============================================================================

/** Parsed skill block from a user message */
export interface ParsedSkillBlock {
	name: string;
	location: string;
	content: string;
	userMessage: string | undefined;
}

/**
 * Parse a skill block from message text.
 * Returns null if the text doesn't contain a skill block.
 */
export function parseSkillBlock(text: string): ParsedSkillBlock | null {
	const match = text.match(/^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/);
	if (!match) return null;
	return {
		name: match[1],
		location: match[2],
		content: match[3],
		userMessage: match[4]?.trim() || undefined,
	};
}

/** Session-specific events that extend the core AgentEvent */
export type AgentSessionEvent =
	| Exclude<AgentEvent, { type: "agent_end" }>
	| {
			type: "agent_end";
			messages: AgentMessage[];
			willRetry: boolean;
	  }
	| {
			type: "agent_settled";
			/** LingCode: 本次 run 收尾时会话当前分支末条 assistant 消息的 stopReason(分支无任何
			 *  assistant 时为 "none")。据此区分"正常收尾"与"截断终局": length 表示输出被
			 *  输出上限截断且未被恢复(此前只能从 message_stats 反推, 且执行状态一律 completed)。
			 *  注意口径是分支末条而非"本 run 产出": 本 run 未产出任何 assistant 时沿用更早一条。 */
			runEndReason: AssistantMessage["stopReason"] | "none";
			/** LingCode: 末条 assistant 为 length 截断(未恢复)时 true, 等价 runEndReason === "length"。 */
			truncated: boolean;
			/** True when cancellation cut off a model request of this run (Escape, timeout,
			 *  gateway interrupt) rather than the model stopping on its own. Counterpart to
			 *  upstream `agent_settled.aborted`, tightened to the run body: an abort that lands
			 *  after the model already stopped (post-run compaction, retry delay, before a queued
			 *  continuation starts) is false here, so this and `runEndReason === "aborted"` are
			 *  interchangeable for run attribution. Upstream reports the abort request
			 *  itself, which its OSC-status consumers want; LingCode's stricter contract
			 *  needs the run-body attribution (see `_agentRunBodyAborted`). */
			aborted: boolean;
	  }
	| {
			type: "queue_update";
			steering: readonly string[];
			followUp: readonly string[];
	  }
	| {
			type: "compaction_start";
			reason: "manual" | "threshold" | "overflow" | "output-floor";
			/** Estimated context tokens at the trigger, when known. */
			tokensBefore?: number;
			/** Threshold the context was measured against (`contextWindow - reserveTokens`). */
			limitTokens?: number;
			/** Effective reserve after derivation and the window guard. */
			reserveTokens?: number;
			reserveSource?: "model-override" | "settings" | "default-derived" | "default";
			/** The window guard reduced a configured reserve. */
			reserveClamped?: boolean;
	  }
	| { type: "entry_appended"; entry: SessionEntry }
	| { type: "session_info_changed"; name: string | undefined }
	| { type: "thinking_level_changed"; level: ThinkingLevel }
	| {
			type: "compaction_end";
			reason: "manual" | "threshold" | "overflow" | "output-floor";
			result: CompactionResult | undefined;
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
	  }
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	| {
			type: "summarization_retry_scheduled";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| { type: "summarization_retry_attempt_start"; source: "branchSummary" }
	| {
			type: "summarization_retry_attempt_start";
			source: "compaction";
			reason: "manual" | "threshold" | "overflow" | "output-floor";
	  }
	| { type: "summarization_retry_finished" }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	| { type: "bash_execution_update"; id?: string; delta: string };

/** Listener function for agent session events */
export type AgentSessionEventListener = (event: AgentSessionEvent) => void;

// ============================================================================
// Types
// ============================================================================

function withoutDeletedHeaders(headers: ProviderHeaders | undefined): Record<string, string> | undefined {
	return headers
		? Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== null))
		: undefined;
}

/**
 * Latest context_edit timestamp on the branch in ms, or null when none exists.
 * Used to invalidate usage captured before an omit-style edit, mirroring
 * estimateProjectedContextTokens (compaction.ts) at the threshold path.
 */
function getLatestContextEditTimestamp(entries: SessionEntry[]): number | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i].type === "context_edit") {
			return new Date(entries[i].timestamp).getTime();
		}
	}
	return null;
}

export interface AgentSessionConfig {
	agent: Agent;
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	cwd: string;
	/** Models to cycle through with Ctrl+P (from --models flag) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	/** Resource loader for extensions, skills, prompts, themes, context files, and system prompt */
	resourceLoader: ResourceLoader;
	/** SDK custom tools registered outside extensions */
	customTools?: ToolDefinition[];
	/** Canonical model/auth runtime used by coding-agent internals. */
	modelRuntime: ModelRuntime;
	/** Initial active built-in tool names. Default: [Read, Bash, Edit, Write] */
	initialActiveToolNames?: string[];
	/**
	 * Parsed `LINGCODE_CODEMODE` mode. `on`/`only` force the presentation seen through the
	 * extension API's `getSettings()`; `off`/`undefined` leave `codemode.mode` alone. Captured once
	 * when the session is created so a later env change cannot flip a running session's mode.
	 */
	codemodeOverride?: CodemodeSwitch;
	/**
	 * True when the initial selection came from the `defaultTools` setting (or `+name`/`-name`
	 * modifiers), so `/reload` may activate names newly added to that setting (上游 db6cc71dc).
	 */
	usesDefaultTools?: boolean;
	/** `+name`/`-name` entries applied to the `defaultTools` selection. */
	defaultToolModifiers?: readonly string[];
	/** Optional allowlist of tool names or patterns. When provided, only matching tool names are exposed. */
	allowedToolNames?: string[];
	/** Optional denylist of tool names. When provided, these tool names are not exposed. */
	excludedToolNames?: string[];
	/**
	 * Override base tools (useful for custom runtimes).
	 *
	 * These are synthesized into minimal ToolDefinitions internally so AgentSession can keep
	 * a definition-first registry even when callers provide plain AgentTool instances.
	 */
	baseToolsOverride?: Record<string, AgentTool>;
	/** Mutable ref used by Agent to access the current ExtensionRunner */
	extensionRunnerRef?: { current?: ExtensionRunner };
	/** Session start event metadata emitted when extensions bind to this runtime. */
	sessionStartEvent?: SessionStartEvent;
	/** LingCode timing: 取最近一次 LLM 请求开始时间(供 [timing:llm] totalMs), 由 sdk 注入。 */
	getLlmReqStart?: () => number;
	/** LingCode timing: 取最近一次 LLM 响应头到达时间(供 [timing:llm] streamMs, 跨 buffer 真实), 由 sdk 注入。 */
	getLlmResponseStart?: () => number;
	/** LingCode: 允许从 output-guard bridge 回退装载守卫(子代理会话等 noExtension 会话; 模型无关管道)。
	 *  guard 扩展未启用时 bridge 未注册, 即便置 true 也等效 false(零行为)。 */
	useOutputGuardBridge?: boolean;
}

export interface ExtensionBindings {
	uiContext?: ExtensionUIContext;
	mode?: ExtensionMode;
	commandContextActions?: ExtensionCommandContextActions;
	abortHandler?: () => void;
	shutdownHandler?: ShutdownHandler;
	onError?: ExtensionErrorListener;
}

/** Options for AgentSession.prompt() */
export interface PromptOptions {
	/** Whether to dispatch extension commands and expand skill commands and prompt templates (default: true) */
	expandPromptTemplates?: boolean;
	/** Image attachments */
	images?: ImageContent[];
	/** When streaming, how to queue the message: "steer" (interrupt) or "followUp" (wait). Required if streaming. */
	streamingBehavior?: "steer" | "followUp";
	/** Source of input for extension input event handlers. Defaults to "interactive". */
	source?: InputSource;
	/** Internal hook used by RPC mode to observe prompt preflight acceptance or rejection. */
	preflightResult?: (success: boolean) => void;
}

/** Options for model/thinking mutations. */
export interface ModelMutationOptions {
	/** Persist the new value to global defaults. Defaults to session-only. */
	persist?: boolean;
}

/** Result from cycleModel() */
export interface ModelCycleResult {
	model: Model<any>;
	thinkingLevel: ThinkingLevel;
	/** Whether cycling through scoped models (--models flag) or all available */
	isScoped: boolean;
}

/** Session statistics for /session command */
export interface SessionStats {
	sessionFile: string | undefined;
	sessionId: string;
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	contextUsage?: ContextUsage;
}

interface ToolDefinitionEntry {
	definition: ToolDefinition;
	sourceInfo: SourceInfo;
}

function estimateMessagesTokens(messages: AgentMessage[]): number {
	let tokens = 0;
	for (const message of messages) {
		tokens += estimateTokens(message);
	}
	return tokens;
}

// ============================================================================
// Constants
// ============================================================================

/**
 * Upper bound on tool-result collection passes per turn boundary.
 *
 * Each pass is a decision plus the edits it implies, and the loop normally ends
 * after one or two passes: once the projected context is back under the
 * compaction threshold the next decision reports nothing to collect. The cap
 * exists so a projection that never shrinks (a pathological estimator, or an
 * extension bridge that keeps proposing victims) cannot spin here.
 */
const MAX_TOOL_RESULT_GC_PASSES = 6;

// ============================================================================
// AgentSession Class
// ============================================================================

export class AgentSession {
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;

	private _scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;

	// Event subscription state
	private _unsubscribeAgent?: () => void;
	private _eventListeners: AgentSessionEventListener[] = [];
	private _isAgentRunActive = false;
	/**
	 * Set by abort() while a run is active. The post-run handler can otherwise
	 * schedule a retry, compaction, or continuation after the user cancelled,
	 * because each of those decisions is made from state captured before abort().
	 */
	private _agentRunAbortRequested = false;
	/**
	 * Latched when a model run body returns with `_agentRunAbortRequested` set, i.e. the
	 * cancellation cut off a request of this run. A cancellation that arrives after the body
	 * already stopped (during post-run compaction, a retry delay, or before a queued
	 * continuation starts) leaves it false, so `agent_settled.aborted` describes the run's
	 * own end and cannot contradict `runEndReason`.
	 */
	private _agentRunBodyAborted = false;
	private _idleWaitPromise: Promise<void> | undefined;
	private _resolveIdleWait: (() => void) | undefined;

	/** Tracks pending steering messages for UI display. Removed when delivered. */
	private _steeringMessages: string[] = [];
	/** Tracks pending follow-up messages for UI display. Removed when delivered. */
	private _followUpMessages: string[] = [];
	/** Messages queued to be included with the next user prompt as context ("asides"). */
	private _pendingNextTurnMessages: CustomMessage[] = [];
	/** Context-only custom messages queued during a run, flushed once the current turn's tool results are in. */
	private _pendingCustomMessages: CustomMessage[] = [];
	/** Context-only role:"system" messages (task reminder) queued during a run. */
	private _pendingSystemMessages: SystemMessage[] = [];

	// Compaction state
	private _compactionAbortController: AbortController | undefined = undefined;
	private _autoCompactionAbortController: AbortController | undefined = undefined;
	private _overflowRecoveryAttempted = false;
	/** Window-guard reports already written to stderr, keyed by model + effective values (once per session). */
	private _reportedCompactionGuards = new Set<string>();

	// Branch summarization state
	private _branchSummaryAbortController: AbortController | undefined = undefined;

	// Retry state
	private _retryAbortController: AbortController | undefined = undefined;
	private _retryAttempt = 0;

	// Bash execution state
	private readonly _bashAbortControllers = new Set<AbortController>();
	private _pendingBashMessages: BashExecutionMessage[] = [];

	// Extension system
	private _extensionRunner!: ExtensionRunner;
	private _turnIndex = 0;
	private _turnStartMs = 0;
	private _toolStartMs = new Map<string, number>();
	private _llmTurnStart = 0;
	private _llmFirstTokenLogged = false;
	private _getLlmReqStart?: () => number;
	private _getLlmResponseStart?: () => number;
	private _useOutputGuardBridge: boolean;

	private _resourceLoader: ResourceLoader;
	private _customTools: ToolDefinition[];
	private _baseToolDefinitions: Map<string, ToolDefinition> = new Map();
	private _cwd: string;
	/**
	 * 持久 shell cwd:模型侧 Bash 工具与用户 `!` 命令共用这一份,
	 * `cd` 双向可见;挂在会话上而不是工具实例上,扩展 reload / 工具面重建后不丢。初值=会话 cwd;
	 * 新会话/resume/fork 走新的 AgentSession 实例,自然从各自 cwd 重新起步;子代理各自建会话 → 天然隔离。
	 */
	private _shellCwd: ShellCwdTracker;
	private _extensionRunnerRef?: { current?: ExtensionRunner };
	private _initialActiveToolNames?: string[];
	private _codemodeOverride?: CodemodeSwitch;
	private _usesDefaultTools: boolean;
	private _defaultToolModifiers: readonly string[];
	private _allowedToolNames?: (name: string) => boolean;
	private _excludedToolNames?: (name: string) => boolean;
	private _baseToolsOverride?: Record<string, AgentTool>;
	private _sessionStartEvent: SessionStartEvent;
	private _extensionUIContext?: ExtensionUIContext;
	private _extensionMode: ExtensionMode = "print";
	private _extensionCommandContextActions?: ExtensionCommandContextActions;
	private _extensionAbortHandler?: () => void;
	private _extensionShutdownHandler?: ShutdownHandler;
	private _extensionErrorListener?: ExtensionErrorListener;
	private _extensionErrorUnsubscriber?: () => void;

	private _modelRuntime: ModelRuntime;

	// Tool registry for extension getTools/setTools
	private _toolRegistry: Map<string, AgentTool> = new Map();
	private _toolDefinitions: Map<string, ToolDefinitionEntry> = new Map();
	/**
	 * The requested active set. It is the source of truth for activation, so a tool whose declaration
	 * a `prepareLoadout` hook hides (`hiddenDeclarations`) stays active and callable even though
	 * `agent.state.tools` leaves its declaration out.
	 */
	private _activeToolNames: string[] = [];
	/** Call ids for nested `ctx.executeTool()` runs that did not bring their own id. */
	private _nestedToolCallCount = 0;
	/** Lowercase tool name -> canonical registry name, rebuilt with the registry. */
	private _toolNameLookup: Map<string, string> = new Map();
	private _toolPromptSnippets: Map<string, string> = new Map();
	private _toolPromptGuidelines: Map<string, string[]> = new Map();

	// Base system prompt (without extension appends) - used to apply fresh appends each turn
	private _baseSystemPrompt = "";
	private _baseSystemPromptOptions!: BuildSystemPromptOptions;
	private _systemPromptOverride?: string;

	constructor(config: AgentSessionConfig) {
		this.agent = config.agent;
		this.sessionManager = config.sessionManager;
		this.settingsManager = config.settingsManager;
		this._scopedModels = config.scopedModels ?? [];
		this._resourceLoader = config.resourceLoader;
		this._customTools = config.customTools ?? [];
		this._cwd = config.cwd;
		this._shellCwd = new ShellCwdTracker(config.cwd);
		this._modelRuntime = config.modelRuntime;
		this._extensionRunnerRef = config.extensionRunnerRef;
		this._initialActiveToolNames = config.initialActiveToolNames;
		this._codemodeOverride = config.codemodeOverride;
		this._usesDefaultTools = config.usesDefaultTools ?? false;
		this._defaultToolModifiers = config.defaultToolModifiers ?? [];
		this._allowedToolNames = config.allowedToolNames ? createToolNameMatcher(config.allowedToolNames) : undefined;
		this._excludedToolNames = config.excludedToolNames ? createToolNameMatcher(config.excludedToolNames) : undefined;
		this._baseToolsOverride = config.baseToolsOverride;
		this._sessionStartEvent = config.sessionStartEvent ?? { type: "session_start", reason: "startup" };
		this._getLlmReqStart = config.getLlmReqStart;
		this._getLlmResponseStart = config.getLlmResponseStart;
		this._useOutputGuardBridge = config.useOutputGuardBridge ?? false;

		// Always subscribe to agent events for internal handling
		// (session persistence, extensions, auto-compaction, retry logic)
		this._unsubscribeAgent = this.agent.subscribe(this._handleAgentEvent);
		this._installAgentToolHooks();
		this._installAgentNextTurnRefresh();

		this._buildRuntime({
			activeToolNames: this._initialActiveToolNames,
			includeAllExtensionTools: true,
		});
	}

	get modelRuntime(): ModelRuntime {
		return this._modelRuntime;
	}

	private async _getRequiredRequestAuth(
		model: Model<any>,
		signal?: AbortSignal,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		let result: AuthResult | undefined;
		try {
			result = await this._modelRuntime.getAuth(model, { signal });
		} catch (error) {
			const cause = error instanceof Error ? error.cause : undefined;
			if (cause instanceof Error && cause.message === "authHeader requires a resolved API key") {
				throw new Error(formatNoApiKeyFoundMessage(model.provider));
			}
			throw error;
		}
		if (result && (result.auth.apiKey || result.auth.headers)) {
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
			};
		}

		const isOAuth = this._modelRuntime.isUsingOAuth(model.provider);
		if (isOAuth) {
			throw new Error(
				`Authentication failed for "${model.provider}". ` +
					`Credentials may have expired or network is unavailable. ` +
					`Run '/login ${model.provider}' to re-authenticate.`,
			);
		}
		throw new Error(formatNoApiKeyFoundMessage(model.provider));
	}

	private async _getSummarizationRequestAuth(
		model: Model<any>,
		signal?: AbortSignal,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		if (this.agent.streamFunction === streamSimple) {
			return this._getRequiredRequestAuth(model, signal);
		}

		try {
			const result = await this._modelRuntime.getAuth(model, { signal });
			if (!result) return { model };
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
			};
		} catch (error) {
			// A cancelled auth resolution must not degrade into an unauthenticated
			// summary request; let the abort surface so compaction reports aborted.
			if (signal?.aborted) throw error;
			return { model };
		}
	}

	/**
	 * Install tool hooks once on the Agent instance.
	 *
	 * The callbacks read `this._extensionRunner` at execution time, so extension reload swaps in the
	 * new runner without reinstalling hooks. Extension-specific tool wrappers are still used to adapt
	 * registered tool execution to the extension context. Tool call and tool result interception now
	 * happens here instead of in wrappers.
	 */
	private _installAgentToolHooks(): void {
		this.agent.beforeToolCall = async ({ toolCall, args }) => this._runToolCallHook(toolCall.id, toolCall.name, args);

		this.agent.afterToolCall = async ({ toolCall, args, result, isError }) =>
			this._runToolResultHook(toolCall.id, toolCall.name, args, result, isError);
	}

	/** `tool_call` handlers for one call: the agent loop's tool calls and nested `ctx.executeTool` runs. */
	private async _runToolCallHook(
		toolCallId: string,
		toolName: string,
		args: unknown,
	): Promise<BeforeToolCallResult | undefined> {
		const runner = this._extensionRunner;
		if (!runner.hasHandlers("tool_call")) {
			return undefined;
		}

		try {
			return await runner.emitToolCall({
				type: "tool_call",
				toolName,
				toolCallId,
				input: args as Record<string, unknown>,
			});
		} catch (err) {
			if (err instanceof Error) {
				throw err;
			}
			throw new Error(`Extension failed, blocking execution: ${String(err)}`);
		}
	}

	/** `tool_result` handlers for one call: the agent loop's tool calls and nested `ctx.executeTool` runs. */
	private async _runToolResultHook(
		toolCallId: string,
		toolName: string,
		args: unknown,
		result: AgentToolResult<unknown>,
		isError: boolean,
	): Promise<AfterToolCallResult | undefined> {
		const runner = this._extensionRunner;
		const hookResult = runner.hasHandlers("tool_result")
			? await runner.emitToolResult({
					type: "tool_result",
					toolName,
					toolCallId,
					input: args as Record<string, unknown>,
					content: result.content,
					details: result.details,
					structuredContent: result.structuredContent,
					isError,
					usage: result.usage,
				})
			: undefined;

		const content = hookResult?.content ?? result.content ?? [];
		// Runs after the extension hook so images injected or replaced by extensions are normalized too.
		const normalizedContent = await normalizeToolResultImages(content, {
			autoResizeImages: this.settingsManager.getImageAutoResize(),
		});

		if (!hookResult && normalizedContent === content) {
			return undefined;
		}

		// The runner already dropped structured content that replaced content no longer matches; when
		// no handler ran, the tool's own structured content stays.
		return {
			content: normalizedContent,
			details: hookResult?.details,
			structuredContent: hookResult ? hookResult.structuredContent : result.structuredContent,
			isError: hookResult?.isError ?? isError,
			usage: hookResult?.usage,
		};
	}

	/**
	 * Run a registered, callable tool through the same pipeline as a model tool call: argument
	 * preparation, schema validation, and the `tool_call` / `tool_result` hooks. Exposed as
	 * `ctx.executeTool()` (codemode runs its scripts' nested calls this way).
	 *
	 * Nested calls emit no `tool_execution_*` events and are not persisted; the caller reports them
	 * (the codemode tool records them in its result details). A tool blocked by a `tool_call`
	 * handler returns an error outcome instead of executing.
	 */
	private async _executeNestedTool(
		name: string,
		args: unknown,
		options?: { signal?: AbortSignal; toolCallId?: string },
	): Promise<ExtensionNestedToolCallOutcome> {
		// Case-insensitive like `--tools`/`defaultTools` (local deviation).
		const canonicalName = this._toolRegistry.has(name) ? name : this._toolNameLookup.get(name.toLowerCase());
		const tool = canonicalName === undefined ? undefined : this._toolRegistry.get(canonicalName);
		if (!tool) {
			throw new Error(`Tool "${name}" not found`);
		}
		if (!this._isToolCallable(tool.name)) {
			throw new Error(`Tool "${tool.name}" is not callable`);
		}
		const toolCallId = options?.toolCallId ?? `${tool.name}/nested/${++this._nestedToolCallCount}`;
		const preparedArguments = tool.prepareArguments?.(args) ?? args;
		const validated = validateToolArguments(tool, {
			type: "toolCall",
			id: toolCallId,
			name: tool.name,
			arguments: preparedArguments as Record<string, unknown>,
		}) as Record<string, unknown>;
		const blocked = await this._runToolCallHook(toolCallId, tool.name, validated);
		if (blocked?.block) {
			return {
				toolCall: { id: toolCallId, name: tool.name, arguments: validated },
				result: {
					content: [{ type: "text", text: blocked.reason || "Tool execution was blocked" }],
					details: undefined,
				},
				isError: true,
				durationMs: 0,
			};
		}
		if (options?.signal?.aborted) {
			return {
				toolCall: { id: toolCallId, name: tool.name, arguments: validated },
				result: { content: [{ type: "text", text: "Operation aborted" }], details: undefined },
				isError: true,
				durationMs: 0,
			};
		}

		// Monotonic clock, matching the agent loop: hooks and validation are not part of the duration.
		const startedAt = performance.now();
		let result: AgentToolResult<unknown>;
		let isError: boolean;
		try {
			result = await tool.execute(toolCallId, validated, options?.signal, undefined);
			// A tool may report a failure without throwing (`AgentToolResult.isError`), same as the loop.
			isError = result.isError === true;
		} catch (error) {
			result = {
				content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
				details: undefined,
			};
			isError = true;
		}
		const durationMs = Math.round(performance.now() - startedAt);

		const hookResult = await this._runToolResultHook(toolCallId, tool.name, validated, result, isError);
		if (hookResult) {
			// The same merge as the loop's `finalizeExecutedToolCall`. `hookResult.structuredContent` is
			// already the effective value: the runner drops it when a handler replaced `content`.
			result = mergeAfterToolCallResult(result, hookResult);
			isError = hookResult.isError ?? isError;
		}
		return { toolCall: { id: toolCallId, name: tool.name, arguments: validated }, result, isError, durationMs };
	}

	/**
	 * Resolve the compaction settings for a model and report the window guards once.
	 *
	 * The guards (reserve capped to half the window, retained tail capped so a
	 * compacted context fits back under the threshold) silently change what a
	 * settings.json value does, so each distinct model + configuration pair is
	 * reported to stderr once per session. Reporting here rather than in
	 * SettingsManager keeps that class free of logging and gives one place where
	 * every compaction decision gets its numbers from.
	 */
	private _compactionSettings(model: CompactionModelRef | undefined = this.model): ResolvedCompactionSettings {
		const settings = this.settingsManager.getCompactionSettings(model);
		if (!settings.reserveClamped && !settings.keepRecentClamped) return settings;
		const key = [
			model ? `${model.provider}/${model.id}` : "",
			model?.contextWindow ?? 0,
			settings.reserveTokensRequested,
			settings.reserveTokens,
			settings.keepRecentTokensRequested,
			settings.keepRecentTokens,
		].join(":");
		if (this._reportedCompactionGuards.has(key)) return settings;
		this._reportedCompactionGuards.add(key);
		const reserve = settings.reserveClamped
			? `reserve ${settings.reserveTokensRequested}->${settings.reserveTokens}`
			: `reserve ${settings.reserveTokens}`;
		const keepRecent = settings.keepRecentClamped
			? ` keepRecent ${settings.keepRecentTokensRequested}->${settings.keepRecentTokens}`
			: "";
		logRawStderrLine(
			`[compaction] window guard: model=${model ? `${model.provider}/${model.id}` : "none"} window=${model?.contextWindow ?? 0} ${reserve}${keepRecent} source=${settings.reserveSource}`,
		);
		return settings;
	}

	/**
	 * Collect stale tool results before the next assistant response.
	 *
	 * Two zero-token mechanisms run here, both before the compaction check so a
	 * cheap pass can spare an LLM summarization:
	 *
	 *   - per-message budget: a turn whose parallel tool results together exceed
	 *     the wire budget has its largest results spilled to disk and replaced
	 *     with a preview plus path;
	 *   - eviction: when the projected context crosses the compaction threshold,
	 *     the largest stale results outside the protected tail are dropped from
	 *     model context entirely.
	 *
	 * Both write append-only context edits, so the projection IS the state: the
	 * next pass (and the next session load) sees the collected form, which is what
	 * keeps the provider prompt cache warm. Decisions are made against the
	 * projection rather than the raw branch for the same reason.
	 *
	 * Runs on the turn boundary that `_installAgentNextTurnRefresh` already owns,
	 * not per provider request: collecting inside a streaming turn would rewrite
	 * the surface the retry paths are still working against.
	 *
	 * `unpersistedTokens` covers messages that are in `context.messages` but not in
	 * the persisted projection — a prompt's own messages are not written before the
	 * run starts, and a large paste is the very thing that makes the eviction layer
	 * worth running. Projection-based estimates add them; message-list estimates
	 * already contain them.
	 */
	private async _collectStaleToolResults(context: AgentContext, unpersistedTokens = 0): Promise<AgentContext> {
		const model = this.model;
		if (!model || model.contextWindow <= 0) return context;
		const settings = this._compactionSettings(model);

		// Neither layer can act unless a wire message is over its own budget or the
		// context needs preparation before the next request, and both are answerable
		// from the message list. This matters because the projection below is the
		// expensive part of the turn boundary, and most boundaries have nothing to
		// collect. The estimate used here cannot miss a real crossing: it anchors on
		// the newest usage, and every edit only shrinks what is sent, so an edit can
		// only make it read HIGH.
		//
		// The eviction layer runs for the output-room gate too, not only for the
		// threshold: dropping stale results is the cheap way to restore answer room,
		// and it is the alternative to the LLM summary the gate would otherwise pay
		// for.
		const needsPreparationNow =
			this._requestPreparationTrigger(estimateContextTokens(context.messages).tokens, model, settings) !== undefined;
		if (!needsPreparationNow && !hasOverBudgetToolResultRun(context.messages)) return context;

		let current = context;
		// One projection per pass, carried across passes: it is both the decision
		// input and what refreshes state.messages below.
		let projection = this.sessionManager.buildSessionProjection();
		for (let pass = 0; pass < MAX_TOOL_RESULT_GC_PASSES; pass++) {
			const projected = projection.entries.flatMap((entry) =>
				entry.messages.map((message) => ({ entryId: entry.sourceEntry.id, message })),
			);
			if (projected.length === 0) return current;

			// The same estimate the compaction check below uses, so the two gates
			// cannot disagree about whether the projected context needs preparation:
			// this one decides the eviction trade, that one decides the LLM summary,
			// and a mismatch either wastes the eviction or the summary.
			const projectedTokens = estimateProjectedContextTokens(projection, this.sessionManager.getBranch()).tokens;
			const decision = decideToolResultGc(projected, {
				overThreshold:
					this._requestPreparationTrigger(projectedTokens + unpersistedTokens, model, settings) !== undefined,
			});

			// An extension may narrow the eviction policy, but only where there is a
			// built-in choice to narrow: the bridge is a brake on victims the built-in
			// policy already picked, so it is not consulted when there are none.
			const clear =
				decision.clear.length > 0
					? (getToolResultGcBridge()?.selectStaleResults?.({
							candidates: decision.clear,
							projectedTokens,
							contextWindow: model.contextWindow,
						})?.clear ?? decision.clear)
					: decision.clear;

			if (decision.spill.length === 0 && clear.length === 0) return current;

			// The spills of one pass are independent files, so they are written
			// together rather than one round trip at a time: a burst can select several
			// hundred-KB results, and this runs inside the turn boundary. The edits are
			// appended as each write finishes, so the order among them is completion
			// order; the projection keys edits by target entry, so that order carries no
			// meaning.
			const spillResults = await Promise.all(
				decision.spill.map(async (candidate) => {
					const { replacement, discard } = await spillToolResult({
						text: candidate.text,
						target: this._spillTarget(),
					});
					if (this._appendToolResultEdit(candidate.entryId, replacement)) return true;
					// The replacement never reached the session, so the file it points at
					// is unreachable: drop it rather than leaving a leak per failed pass.
					discard();
					return false;
				}),
			);
			let edited = spillResults.some(Boolean);
			const spilledIds = new Set(decision.spill.map((candidate) => candidate.entryId));
			for (const candidate of clear) {
				// A spill in this same pass already rewrote the entry; clearing it now
				// would drop the pointer to the file that was just written.
				if (spilledIds.has(candidate.entryId)) continue;
				// Replace rather than omit. The assistant's toolCall stays in the
				// history, and the provider synthesizes an `isError: true` "No result
				// provided" placeholder for any tool call without a result
				// (ai/api/transform-messages.ts) — the model would read "this output was
				// collected" as "this tool failed".
				edited = this._appendToolResultEdit(candidate.entryId, CLEARED_OUTPUT_MARKER) || edited;
			}
			if (!edited) return current;

			// Rebuild once per pass, and reuse it for the next decision: the projection
			// is the expensive part, and building it twice per pass doubled the cost of
			// every boundary that collected something.
			projection = this.sessionManager.buildSessionProjection();
			this.agent.state.messages = projection.messages;
			current = { ...current, messages: projection.messages };
		}
		return current;
	}

	/**
	 * Where this session's spilled output goes.
	 *
	 * Read live rather than cached: the spill directory follows the session
	 * manager, which a non-persisted `/fork` rewrites in place (see
	 * `AgentSessionRuntime._currentSessionId`), and the replacement should get the
	 * target of the session it actually belongs to.
	 */
	private _spillTarget(): SpillTarget {
		return resolveSpillTarget({
			sessionDir: this.sessionManager.isPersisted() ? this.sessionManager.getSessionDir() : undefined,
			sessionId: this.sessionManager.getSessionId(),
			isDefaultSessionDir: this.sessionManager.usesDefaultSessionDir(),
		});
	}

	/**
	 * Append a context edit against a projected entry and notify listeners.
	 * Returns false when the edit could not be persisted (the entry is not on the
	 * branch, or is not editable), in which case the caller must not treat the
	 * collection as applied.
	 */
	private _appendToolResultEdit(entryId: string, replacement: string | null): boolean {
		let editId: string;
		try {
			editId = this.sessionManager.appendContextEdit(
				entryId,
				replacement === null ? null : { content: replacement },
			);
		} catch (error) {
			logRawStderrLine(
				`[tool-result-gc] appendContextEdit failed for ${entryId}: ${error instanceof Error ? error.message : String(error)}`,
			);
			return false;
		}
		const entry = this.sessionManager.getEntry(editId);
		if (entry) this._emit({ type: "entry_appended", entry });
		return true;
	}

	/**
	 * Prepare the context before the next assistant response.
	 *
	 * Two triggers, both meaning "this request cannot be sent as-is": the context
	 * crossed the compaction threshold, or the request would have less than
	 * `MIN_REQUEST_OUTPUT_TOKENS` of answer room after the provider-side clamp. The
	 * second one matters because the clamp keeps such a request legal by cutting
	 * `max_tokens` to a stub — the answer is truncated, and the recovery path pays
	 * for a summary anyway.
	 */
	private async _compactBeforeNextAssistantResponse(context: AgentContext): Promise<AgentContext> {
		const model = this.model;
		const settings = this._compactionSettings(model);

		if (!model || model.contextWindow <= 0) return context;
		const trigger = this._requestPreparationTrigger(estimateContextTokens(context.messages).tokens, model, settings);
		if (trigger === undefined) return context;

		// The cheap estimate above anchors on the newest provider usage, which any
		// context edit from this boundary has already invalidated: it still describes
		// the pre-collection size, so it reads HIGH after a pass that just shrank
		// something. Confirm against the projection before spending an LLM summary on
		// it — the same guarded estimate the collection pass and the compaction
		// pipeline itself (compaction.ts) use.
		const projection = this.sessionManager.buildSessionProjection();
		const confirmed = this._requestPreparationTrigger(
			estimateProjectedContextTokens(projection, this.sessionManager.getBranch()).tokens,
			model,
			settings,
		);
		if (confirmed === undefined) return context;

		await this._runAutoCompaction(confirmed, false);
		// state.messages 由随后的无条件回灌(_installAgentNextTurnRefresh)统一替换:
		// _runAutoCompaction 内 buildSessionContext() 已重建 state,await 返回后回灌读到的即压缩后列表。
		return context;
	}

	/**
	 * Why this request needs context preparation before it is sent, or undefined
	 * when it does not.
	 *
	 * Single place where the resolved settings feed the decision, so the turn
	 * boundary, the tool-result pass and the prompt preflight cannot disagree, and
	 * so the value reported to extensions as the compaction `reason` is the one the
	 * check actually produced rather than a re-derivation from token counts.
	 */
	private _requestPreparationTrigger(
		contextTokens: number,
		model: CompactionModelRef,
		settings: ResolvedCompactionSettings,
	): CompactionTrigger | undefined {
		return compactionTriggerForOutputRoom({
			contextTokens,
			contextWindow: model.contextWindow ?? 0,
			settings,
			summaryTokensUpperBound: settings.summaryTokensUpperBound,
		});
	}

	/**
	 * Estimated request size for a message list, including the request prefix the
	 * provider clamp counts when the estimate has no usage anchor.
	 *
	 * `estimateContextTokens` sees messages only; an anchored estimate starts from a
	 * provider-reported input size (which contains the system prompt and tools), but
	 * a fresh session — or one whose newest anchor was invalidated by a compaction or
	 * context edit — falls back to a messages-only count. Without the prefix the
	 * floor gate would under-report by the prefix size and let through exactly the
	 * requests it exists to catch.
	 */
	private _estimateRequestTokens(messages: AgentMessage[]): number {
		const estimate = estimateContextTokens(messages);
		if (estimate.lastUsageIndex !== null) return estimate.tokens;
		return estimate.tokens + estimateRequestPrefixTokens(this.agent.state.systemPrompt, this.agent.state.tools);
	}

	/**
	 * Prepare the context for the first request of a prompt.
	 *
	 * `_checkCompaction` earlier in `prompt()` runs before the new messages exist
	 * and only sees the previous assistant's usage, so a large paste is invisible to
	 * it: the first request of the run is the one request in a session that has no
	 * turn boundary in front of it. Now that the messages that will be sent exist,
	 * re-check them together with the committed context. The cheap tool-result pass
	 * runs first, the same order the turn boundary uses, so a spill or an eviction
	 * can spare the LLM summary.
	 *
	 * Only the output floor is checked here, not the threshold: a prompt that pushes
	 * the context just past the threshold still has a usable answer budget, and the
	 * turn boundary right after this response re-evaluates the threshold with the
	 * same messages included. The floor is what cannot wait — it is the difference
	 * between an answer and a stub (or a provider error).
	 *
	 * A compaction that was cancelled or that found nothing to summarize is not an
	 * error: the request goes out as-is (the clamp keeps it legal) and the abort has
	 * already reached the UI through `compaction_end`. Cancelling is also not a
	 * reason to drop the prompt the user just submitted.
	 */
	private async _preparePromptRequest(messages: AgentMessage[]): Promise<void> {
		const model = this.model;
		if (!model || model.contextWindow <= 0 || messages.length === 0) return;
		const settings = this._compactionSettings(model);
		if (!settings.enabled) return;

		// Messages about to be sent are not in state yet, so they are combined once
		// and reused for the cheap gate and the collection pass.
		const combined = [...this.agent.state.messages, ...messages];
		const pendingTokens = estimateContextTokens(messages).tokens;
		const belowFloor = (contextTokens: number): boolean =>
			outputRoomBelowFloor({
				contextTokens,
				contextWindow: model.contextWindow,
				settings,
				summaryTokensUpperBound: settings.summaryTokensUpperBound,
			});
		if (!belowFloor(this._estimateRequestTokens(combined))) return;

		await this._collectStaleToolResults(
			{
				systemPrompt: this.agent.state.systemPrompt,
				messages: combined,
				tools: this.agent.state.tools,
			},
			pendingTokens,
		);

		// Re-check against the projection, not the pre-collection estimate: an
		// eviction or spill appends a context edit, which invalidates the usage
		// anchor (the anchor still describes the pre-collection request), so the
		// messages-only estimate above would keep reporting the old size and the
		// LLM summary would be paid even though the cheap pass already restored the
		// room. `estimateProjectedContextTokens` applies the same staleness guard the
		// turn boundary uses.
		const projection = this.sessionManager.buildSessionProjection();
		const projected = estimateProjectedContextTokens(projection, this.sessionManager.getBranch());
		const projectedTokens =
			projected.tokens +
			(projected.lastUsageIndex === null
				? estimateRequestPrefixTokens(this.agent.state.systemPrompt, this.agent.state.tools)
				: 0);
		if (!belowFloor(projectedTokens + pendingTokens)) return;

		await this._runAutoCompaction("output-floor", false);
	}

	private _installAgentNextTurnRefresh(): void {
		const previousPrepareNextTurnWithContext =
			this.agent.prepareNextTurnWithContext ??
			(this.agent.prepareNextTurn
				? async (_turn: PrepareNextTurnContext, signal?: AbortSignal) => await this.agent.prepareNextTurn?.(signal)
				: undefined);
		this.agent.prepareNextTurnWithContext = async (turn, signal) => {
			const collected = await this._collectStaleToolResults(turn.context);
			const context = await this._compactBeforeNextAssistantResponse(collected);
			const previousSnapshot = await previousPrepareNextTurnWithContext?.({ ...turn, context }, signal);
			const nextContext = previousSnapshot?.context ?? context;

			return {
				...previousSnapshot,
				context: {
					...nextContext,
					// LingCode: turn 边界无条件回灌 state.messages。run 启动时的 createContextSnapshot 是
					// 快照,run 内经 _appendSystemMessage(task reminder 等 sendSystemMessage)只写 state 一轨,
					// 不回灌则 mid-run 注入的 system 消息永远进不了后续 LLM 请求。
					// turn 边界处 turn N 的 assistant/toolResult 已同步入轨(state ⊇ loop),
					// streaming 期间 defer 的 pending system/custom 消息也已在 turn_end 监听器 flush,此处
					// 回灌把两条轨合并。此前仅 compaction 分支做同样替换(时序在本 await 之后,压缩重建已
					// 落入 state),故其专属 messages 替换已移除、统一由这里承担。guided-retry 的
					// pendingCorrection 是 streamAssistantResponseBuffered 函数局部瞬态、accept 前消散,
					// 与 turn 边界互斥,整体替换无冲突。
					messages: this.agent.state.messages.slice(),
					systemPrompt: this._systemPromptOverride ?? this._baseSystemPrompt,
					tools: this.agent.state.tools.slice(),
				},
				model: this.agent.state.model,
				thinkingLevel: this.agent.state.thinkingLevel,
			};
		};
	}

	/** LingCode: gate — 仅当有插件订阅 output_check(即 output-anomaly-guard 加载)才装 onAssistantResponse 钩子,
	 *  启用 streamAssistantResponse buffer 模式(退化条目零污染)。reload 时先清再 gate, 应对守卫被禁用。
	 *  LingCode 兜底: 子代理会话 noExtensions → runner 无 output_check handler;配置 useOutputGuardBridge 时
	 *  从 output-guard bridge 装同一 guard 逻辑(bridge 由 guard 扩展实例化时注册; guard 未启用 → 未注册 → 不装)。
	 */
	private _installOutputAnomalyHook(): void {
		const runner = this._extensionRunner;
		this.agent.onAssistantResponse = undefined;
		if (runner.hasHandlers("output_check")) {
			this.agent.onAssistantResponse = async (message, ctx) => {
				return runner.emitOutputCheck({ type: "output_check", message, messageLength: ctx?.messageLength ?? 0 });
			};
			return;
		}
		if (!this._useOutputGuardBridge) return;
		const bridge = getOutputGuardBridge();
		if (!bridge) return;
		const sessionId = this.sessionManager.getSessionId();
		const handler = bridge.createHandler({ sessionId });
		this.agent.onAssistantResponse = (message, ctx) =>
			handler(message, { signal: ctx?.signal, messageLength: ctx?.messageLength ?? 0, sessionId });
	}

	// =========================================================================
	// Event Subscription
	// =========================================================================

	/** Emit an event to all listeners */
	private _emit(event: AgentSessionEvent): void {
		for (const l of this._eventListeners) {
			l(event);
		}
	}

	private async _emitSessionCompactFailed(event: Omit<SessionCompactFailedEvent, "type">): Promise<void> {
		if (this._extensionRunner.hasHandlers("session_compact_failed")) {
			await this._extensionRunner.emit({ type: "session_compact_failed", ...event });
		}
	}

	private _emitQueueUpdate(): void {
		this._emit({
			type: "queue_update",
			steering: [...this._steeringMessages],
			followUp: [...this._followUpMessages],
		});
	}

	private _getIdleWaitPromise(): Promise<void> {
		if (!this._idleWaitPromise) {
			this._idleWaitPromise = new Promise((resolve) => {
				this._resolveIdleWait = resolve;
			});
		}
		return this._idleWaitPromise;
	}

	private _resolveIdleWaitIfIdle(): void {
		if (!this.isIdle || !this._resolveIdleWait) {
			return;
		}
		const resolve = this._resolveIdleWait;
		this._idleWaitPromise = undefined;
		this._resolveIdleWait = undefined;
		resolve();
	}

	/** LingCode: run 终局信号 —— 取会话末条 assistant 消息的 stopReason。在 prompt 处理收尾
	 *  (agent 循环 + 压缩重试 + queued 消息都跑完)后计算, 故 length 表示"截断终局"(重采预算与
	 *  压缩重试都没能恢复), 而非中间某次被丢弃的 attempt。
	 *  读会话历史而非 agent.state: 压缩重试路径会先把截断消息从 state 移除再尝试压缩, 压缩失败时
	 *  state 里已无该消息(历史里仍在), 读 state 会把截断终局误报成正常收尾。 */
	private _runEndSignal(): { runEndReason: AssistantMessage["stopReason"] | "none"; truncated: boolean } {
		const entries = this.sessionManager.getBranch();
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			const stopReason = (entry.message as AssistantMessage).stopReason;
			return { runEndReason: stopReason, truncated: stopReason === "length" };
		}
		return { runEndReason: "none", truncated: false };
	}

	private async _emitAgentSettled(): Promise<void> {
		this._isAgentRunActive = false;
		// The run body's own cancellation, not `_agentRunAbortRequested`: an abort that lands
		// after the model already stopped (post-run compaction, retry delay) must not report the
		// run as aborted, or the event contradicts `runEndReason` (LingCode reads both for
		// run attribution). Only reset by the next run's `_beginRun()`.
		const aborted = this._agentRunBodyAborted;
		try {
			await this._extensionRunner.emit({ type: "agent_settled", aborted });
			this._emit({ type: "agent_settled", aborted, ...this._runEndSignal() });
		} finally {
			this._resolveIdleWaitIfIdle();
		}
	}

	// Track last assistant message for auto-compaction check
	private _lastAssistantMessage: AssistantMessage | undefined = undefined;

	/** Internal handler for agent events - shared by subscribe and reconnect */
	private _handleAgentEvent = async (event: AgentEvent): Promise<void> => {
		// An abort requested while the run was starting (e.g. during before_agent_start) stops it
		// here: agent_start is awaited before the first request. The agent itself may not exist yet
		// when abort() was called, so the request is honored at this boundary instead.
		if (event.type === "agent_start" && this._agentRunAbortRequested) this.agent.abort();
		// When a user message starts, check if it's from either queue and remove it BEFORE emitting
		// This ensures the UI sees the updated queue state
		if (event.type === "message_start" && event.message.role === "user") {
			this._overflowRecoveryAttempted = false;
			const messageText = contentText(event.message.content, "");
			if (messageText) {
				// Check steering queue first
				const steeringIndex = this._steeringMessages.indexOf(messageText);
				if (steeringIndex !== -1) {
					this._steeringMessages.splice(steeringIndex, 1);
					this._emitQueueUpdate();
				} else {
					// Check follow-up queue
					const followUpIndex = this._followUpMessages.indexOf(messageText);
					if (followUpIndex !== -1) {
						this._followUpMessages.splice(followUpIndex, 1);
						this._emitQueueUpdate();
					}
				}
			}
		}

		// Emit to extensions first
		await this._emitExtensionEvent(event);

		// Notify all listeners
		this._emit(event.type === "agent_end" ? { ...event, willRetry: this._willRetryAfterAgentEnd(event) } : event);

		// Handle session persistence
		if (event.type === "message_end") {
			// Check if this is a custom message from extensions
			if (event.message.role === "custom") {
				// Persist as CustomMessageEntry
				this.sessionManager.appendCustomMessageEntry(
					event.message.customType,
					event.message.content,
					event.message.display,
					event.message.details,
				);
			} else if (
				event.message.role === "user" ||
				event.message.role === "assistant" ||
				event.message.role === "toolResult"
			) {
				// Regular LLM message - persist as SessionMessageEntry
				this.sessionManager.appendMessage(event.message);
			}
			// Other message types (bashExecution, compactionSummary, branchSummary) are persisted elsewhere

			// Track assistant message for auto-compaction (checked on agent_end)
			if (event.message.role === "assistant") {
				this._lastAssistantMessage = event.message;

				const assistantMsg = event.message as AssistantMessage;
				if (assistantMsg.stopReason !== "error" && assistantMsg.stopReason !== "length") {
					this._overflowRecoveryAttempted = false;
				}

				// Reset retry counter immediately on successful assistant response
				// This prevents accumulation across multiple LLM calls within a turn
				if (assistantMsg.stopReason !== "error" && this._retryAttempt > 0) {
					this._emit({
						type: "auto_retry_end",
						success: true,
						attempt: this._retryAttempt,
					});
					this._retryAttempt = 0;
				}
			}
		}

		// A turn ends after its assistant message and every tool result has been appended,
		// so this is the first point in the run where a context-only custom message can be
		// inserted without landing between a tool call and its result. Flushing after the
		// extension and listener dispatch above also picks up messages that turn_end
		// handlers queued.
		if (event.type === "turn_end") {
			this._flushPendingMessages();
		}
	};

	private _willRetryAfterAgentEnd(event: Extract<AgentEvent, { type: "agent_end" }>): boolean {
		if (this._agentRunAbortRequested) return false;
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled || this._retryAttempt >= settings.maxRetries) {
			return false;
		}

		for (let i = event.messages.length - 1; i >= 0; i--) {
			const message = event.messages[i];
			if (message.role === "assistant") {
				return this._isRetryableError(message as AssistantMessage);
			}
		}
		return false;
	}

	/** Find the last assistant message in agent state (including aborted ones) */
	private _findLastAssistantMessage(): AssistantMessage | undefined {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg.role === "assistant") {
				return msg as AssistantMessage;
			}
		}
		return undefined;
	}

	private _replaceMessageInPlace(target: AgentMessage, replacement: AgentMessage): void {
		// Agent-core stores the finalized message object in its state before emitting message_end.
		// SessionManager persistence happens later in _handleAgentEvent() with event.message.
		// Mutating this object in place keeps agent state, later turn/agent events, listeners,
		// and the eventual SessionManager.appendMessage(event.message) persistence in sync.
		if (target === replacement) {
			return;
		}

		const targetRecord = target as unknown as Record<string, unknown>;
		for (const key of Object.keys(targetRecord)) {
			delete targetRecord[key];
		}
		Object.assign(targetRecord, replacement);
	}

	/** Emit extension events based on agent events */
	private async _emitExtensionEvent(event: AgentEvent): Promise<void> {
		if (event.type === "agent_start") {
			this._turnIndex = 0;
			// 透传 systemPrompt(若 agent-loop 事件携带),让 extension 也能读到生效的系统提示词。
			await this._extensionRunner.emit({
				type: "agent_start",
				systemPrompt: event.systemPrompt,
			});
		} else if (event.type === "agent_end") {
			await this._extensionRunner.emit({ type: "agent_end", messages: event.messages });
		} else if (event.type === "turn_start") {
			const extensionEvent: TurnStartEvent = {
				type: "turn_start",
				turnIndex: this._turnIndex,
				timestamp: Date.now(),
			};
			await this._extensionRunner.emit(extensionEvent);
			this._turnStartMs = Date.now();
			this._llmFirstTokenLogged = false;
		} else if (event.type === "turn_end") {
			const extensionEvent: TurnEndEvent = {
				type: "turn_end",
				turnIndex: this._turnIndex,
				message: event.message,
				toolResults: event.toolResults,
			};
			await this._extensionRunner.emit(extensionEvent);
			if (process.env.PI_TIMING === "1") {
				const responseId = (event.message as any).responseId ?? "n/a";
				logRawStderrLine(
					`[timing:turn] turn=${this._turnIndex} ms=${Date.now() - this._turnStartMs} responseId=${responseId}`,
				);
			}
			this._turnIndex++;
		} else if (event.type === "message_start") {
			// LingCode: provisional 是守卫模式下的实时预览 —— 计时锚点照记(TTFT 认首 token 到达),
			// 但不派发给扩展(扩展只看已提交消息)。
			if (event.message.role === "assistant") {
				this._llmTurnStart = Date.now();
			}
			if (event.provisional !== true) {
				const extensionEvent: MessageStartEvent = {
					type: "message_start",
					message: event.message,
				};
				await this._extensionRunner.emit(extensionEvent);
			}
		} else if (event.type === "message_update") {
			if (
				process.env.PI_TIMING === "1" &&
				event.message.role === "assistant" &&
				!this._llmFirstTokenLogged &&
				this._llmTurnStart > 0
			) {
				logRawStderrLine(`[timing:ttft] turn=${this._turnIndex} ms=${Date.now() - this._llmTurnStart}`);
				this._llmFirstTokenLogged = true;
			}
			if (event.provisional !== true) {
				const extensionEvent: MessageUpdateEvent = {
					type: "message_update",
					message: event.message,
					assistantMessageEvent: event.assistantMessageEvent,
				};
				await this._extensionRunner.emit(extensionEvent);
			}
		} else if (event.type === "message_end") {
			const extensionEvent: MessageEndEvent = {
				type: "message_end",
				message: event.message,
			};
			const replacement = await this._extensionRunner.emitMessageEnd(extensionEvent);
			if (replacement) {
				// Untyped extension handlers can return messages with null/missing content;
				// normalize so it never enters agent state or session history.
				const normalized =
					(replacement.role === "user" ||
						replacement.role === "assistant" ||
						replacement.role === "toolResult" ||
						replacement.role === "custom") &&
					replacement.content == null
						? ({ ...replacement, content: [] } as AgentMessage)
						: replacement;
				this._replaceMessageInPlace(event.message, normalized);
			}
			if (process.env.PI_TIMING === "1" && event.message.role === "assistant") {
				const now = Date.now();
				const reqStart = this._getLlmReqStart?.() ?? 0;
				const respStart = this._getLlmResponseStart?.() ?? 0;
				const totalMs = reqStart > 0 ? now - reqStart : now - this._turnStartMs;
				const streamMs = respStart > 0 ? now - respStart : now - this._turnStartMs;
				const responseId = (event.message as any).responseId ?? "n/a";
				logRawStderrLine(
					`[timing:llm] turn=${this._turnIndex} responseId=${responseId} ms=${totalMs} streamMs=${streamMs}`,
				);
			}
		} else if (event.type === "tool_execution_start") {
			const extensionEvent: ToolExecutionStartEvent = {
				type: "tool_execution_start",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
			};
			await this._extensionRunner.emit(extensionEvent);
			this._toolStartMs.set(event.toolCallId, Date.now());
		} else if (event.type === "tool_execution_update") {
			const extensionEvent: ToolExecutionUpdateEvent = {
				type: "tool_execution_update",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
				partialResult: event.partialResult,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_end") {
			const extensionEvent: ToolExecutionEndEvent = {
				type: "tool_execution_end",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				result: event.result,
				isError: event.isError,
				...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
			};
			await this._extensionRunner.emit(extensionEvent);
			const _tStart = this._toolStartMs.get(event.toolCallId);
			if (process.env.PI_TIMING === "1" && _tStart !== undefined) {
				// `durationMs` is the recorded (monotonic) execution time; the wall-clock delta is kept
				// alongside it so the two accounting paths stay comparable.
				const recorded = event.durationMs === undefined ? "n/a" : `${event.durationMs}ms`;
				logRawStderrLine(
					`[timing:tool] turn=${this._turnIndex} toolCallId=${event.toolCallId} tool=${event.toolName} ms=${Date.now() - _tStart} recorded=${recorded} isError=${event.isError}`,
				);
			}
			this._toolStartMs.delete(event.toolCallId);
		}
	}

	/**
	 * Subscribe to agent events.
	 * Session persistence is handled internally (saves messages on message_end).
	 * Multiple listeners can be added. Returns unsubscribe function for this listener.
	 */
	subscribe(listener: AgentSessionEventListener): () => void {
		this._eventListeners.push(listener);

		// Return unsubscribe function for this specific listener
		return () => {
			const index = this._eventListeners.indexOf(listener);
			if (index !== -1) {
				this._eventListeners.splice(index, 1);
			}
		};
	}

	/** Disconnect from agent events during disposal. */
	private _disconnectFromAgent(): void {
		if (this._unsubscribeAgent) {
			this._unsubscribeAgent();
			this._unsubscribeAgent = undefined;
		}
	}

	/**
	 * Remove all listeners and disconnect from agent.
	 * Call this when completely done with the session.
	 */
	dispose(): void {
		try {
			this.abortRetry();
			this.abortCompaction();
			this.abortBranchSummary();
			this.abortBash();
			this.agent.abort();
		} catch {
			// Dispose must succeed even if an abort hook throws.
		}

		this._extensionRunner.invalidate(
			"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().",
		);
		this._disconnectFromAgent();
		this._eventListeners = [];
		cleanupSessionResources(this.sessionId);
	}

	// =========================================================================
	// Read-only State Access
	// =========================================================================

	/** Full agent state */
	get state(): AgentState {
		return this.agent.state;
	}

	/** Current model (may be undefined if not yet selected) */
	get model(): Model<any> | undefined {
		return this.agent.state.model;
	}

	/** Current thinking level */
	get thinkingLevel(): ThinkingLevel {
		return this.agent.state.thinkingLevel;
	}

	/**
	 * Current shell working directory:模型侧 Bash、`!` 命令与
	 * UI(footer/git 分支)读同一个值,`cd` 之后三者一致。初值=会话 cwd。
	 */
	get shellCwd(): string {
		return this._shellCwd.get();
	}

	/** Whether the session is currently processing an agent run or post-run continuation. */
	get isStreaming(): boolean {
		return this._isAgentRunActive;
	}

	/** Whether the session has no active agent run, compaction, branch summary, retry, or queued continuation. */
	get isIdle(): boolean {
		return !this._isAgentRunActive && !this.isCompacting;
	}

	/** Current effective system prompt (includes any per-turn extension modifications) */
	get systemPrompt(): string {
		return this.agent.state.systemPrompt;
	}

	/** Current retry attempt (0 if not retrying) */
	get retryAttempt(): number {
		return this._retryAttempt;
	}

	/**
	 * Get the names of currently active tools. Includes tools whose declarations a `prepareLoadout`
	 * hook hides from requests: they stay active and callable.
	 */
	getActiveToolNames(): string[] {
		return [...this._activeToolNames];
	}

	/** Get the tools that tools can call through `ctx.executeTool()`. */
	getCallableTools(): AgentTool[] {
		return this._getCallableTools();
	}

	/**
	 * Get all configured tools with name, description, parameter schema, prompt guidelines, and source metadata.
	 */
	getAllTools(): ToolInfo[] {
		return Array.from(this._toolDefinitions.values()).map(({ definition, sourceInfo }) => ({
			name: definition.name,
			description: definition.description,
			parameters: definition.parameters,
			promptGuidelines: definition.promptGuidelines,
			exposure: this._getToolExposure(definition.name),
			sourceInfo,
		}));
	}

	getToolDefinition(name: string): ToolDefinition | undefined {
		return this._toolDefinitions.get(name)?.definition;
	}

	/**
	 * Set active tools by name.
	 * Only tools in the registry can be enabled. Unknown tool names are ignored.
	 * Runs the active tools' `prepareLoadout` hooks, which may override declarations and hide them;
	 * hidden tools stay active and callable but are not declared to the model.
	 * Also rebuilds the system prompt to reflect the new tool set.
	 * Changes take effect on the next agent turn.
	 */
	setActiveToolsByName(toolNames: string[]): void {
		const requested: string[] = [];
		for (const name of toolNames) {
			// A hidden tool stays registered but activating it has no effect.
			if (this._toolRegistry.has(name) && this._getToolExposure(name) !== "hidden" && !requested.includes(name)) {
				requested.push(name);
			}
		}
		this._activeToolNames = requested;
		const declared = this._applyToolLoadout(requested);
		this.agent.state.tools = declared;

		// Rebuild base system prompt with the declarations the requests carry.
		this._baseSystemPrompt = this._rebuildSystemPrompt(declared.map((tool) => tool.name));
		this.agent.state.systemPrompt = this._systemPromptOverride ?? this._baseSystemPrompt;
	}

	/** A tool's exposure; `direct` when the definition does not set one. */
	private _getToolExposure(name: string): ToolExposure {
		return this._toolDefinitions.get(name)?.definition.exposure ?? "direct";
	}

	/**
	 * Tools callable through `ctx.executeTool()`: the active `direct` tools and every registered
	 * `codemode` or `deferred` tool. `model-only` and `hidden` tools are never callable.
	 */
	private _getCallableTools(): AgentTool[] {
		return [...this._toolRegistry.values()].filter((tool) => this._isToolCallable(tool.name));
	}

	/** Whether one registered tool is callable; the per-name form of {@link _getCallableTools}. */
	private _isToolCallable(name: string): boolean {
		const exposure = this._getToolExposure(name);
		return isSearchableToolExposure(exposure) || (exposure === "direct" && this._activeToolNames.includes(name));
	}

	/**
	 * Run the active tools' `prepareLoadout` hooks and return the declarations to hand the model:
	 * descriptions overridden by the hooks, hidden declarations left out. `toolNames` is the active
	 * set (`setActiveToolsByName` already dropped `hidden` tools, which are never declared).
	 */
	private _applyToolLoadout(toolNames: readonly string[]): AgentTool[] {
		const tools = toolNames.flatMap((name) => {
			const tool = this._toolRegistry.get(name);
			return tool ? [tool] : [];
		});
		const hooks = tools.flatMap((tool) => {
			const entry = this._toolDefinitions.get(tool.name);
			return entry?.definition.prepareLoadout ? [entry] : [];
		});
		if (hooks.length === 0) {
			return tools;
		}
		const loadout: ToolLoadout = {
			declared: tools,
			callable: this._getCallableTools(),
			registered: [...this._toolRegistry.values()],
			getExposure: (name) => this._getToolExposure(name),
			getPromptGuidelines: (name) => this._toolPromptGuidelines.get(name) ?? [],
		};
		const descriptions = new Map<string, string>();
		const hidden = new Set<string>();
		for (const { definition, sourceInfo } of hooks) {
			try {
				const changes = definition.prepareLoadout?.(loadout);
				for (const [name, description] of Object.entries(changes?.descriptions ?? {})) {
					descriptions.set(name, description);
				}
				for (const name of changes?.hiddenDeclarations ?? []) hidden.add(name);
			} catch (error) {
				this._extensionRunner.emitError({
					extensionPath: sourceInfo.path,
					event: "prepare_loadout",
					error: error instanceof Error ? error.message : String(error),
					stack: error instanceof Error ? error.stack : undefined,
				});
			}
		}
		return tools
			.filter((tool) => !hidden.has(tool.name))
			.map((tool) => {
				const description = descriptions.get(tool.name);
				return description === undefined ? tool : { ...tool, description };
			});
	}

	/** Whether compaction or branch summarization is currently running */
	get isCompacting(): boolean {
		return (
			this._autoCompactionAbortController !== undefined ||
			this._compactionAbortController !== undefined ||
			this._branchSummaryAbortController !== undefined
		);
	}

	/** All messages including custom types like BashExecutionMessage */
	get messages(): AgentMessage[] {
		return this.agent.state.messages;
	}

	/** Current steering mode */
	get steeringMode(): "all" | "one-at-a-time" {
		return this.agent.steeringMode;
	}

	/** Current follow-up mode */
	get followUpMode(): "all" | "one-at-a-time" {
		return this.agent.followUpMode;
	}

	/** Current session file path, or undefined if sessions are disabled */
	get sessionFile(): string | undefined {
		return this.sessionManager.getSessionFile();
	}

	/** Current session ID */
	get sessionId(): string {
		return this.sessionManager.getSessionId();
	}

	/** Current session display name, if set */
	get sessionName(): string | undefined {
		return this.sessionManager.getSessionName();
	}

	/** Scoped models for cycling (from --models flag) */
	get scopedModels(): ReadonlyArray<{ model: Model<any>; thinkingLevel?: ThinkingLevel }> {
		return this._scopedModels;
	}

	/** Update scoped models for cycling */
	setScopedModels(scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>): void {
		this._scopedModels = scopedModels;
	}

	/** File-based prompt templates */
	get promptTemplates(): ReadonlyArray<PromptTemplate> {
		return this._resourceLoader.getPrompts().prompts;
	}

	private _normalizePromptSnippet(text: string | undefined): string | undefined {
		if (!text) return undefined;
		const oneLine = text
			.replace(/[\r\n]+/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		return oneLine.length > 0 ? oneLine : undefined;
	}

	private _normalizePromptGuidelines(guidelines: string[] | undefined): string[] {
		if (!guidelines || guidelines.length === 0) {
			return [];
		}

		const unique = new Set<string>();
		for (const guideline of guidelines) {
			const normalized = guideline.trim();
			if (normalized.length > 0) {
				unique.add(normalized);
			}
		}
		return Array.from(unique);
	}

	private _rebuildSystemPrompt(toolNames: string[]): string {
		const validToolNames = toolNames.filter((name) => this._toolRegistry.has(name));
		const toolSnippets: Record<string, string> = {};
		const promptGuidelines: string[] = [];
		for (const name of validToolNames) {
			const snippet = this._toolPromptSnippets.get(name);
			if (snippet) {
				toolSnippets[name] = snippet;
			}

			const toolGuidelines = this._toolPromptGuidelines.get(name);
			if (toolGuidelines) {
				promptGuidelines.push(...toolGuidelines);
			}
		}

		const loaderSystemPrompt = this._resourceLoader.getSystemPrompt();
		const loaderAppendSystemPrompt = this._resourceLoader.getAppendSystemPrompt();
		const appendSystemPrompt =
			loaderAppendSystemPrompt.length > 0 ? loaderAppendSystemPrompt.join("\n\n") : undefined;
		const loadedSkills = this._resourceLoader.getSkills().skills;
		const loadedContextFiles = this._resourceLoader.getAgentsFiles().agentsFiles;

		this._baseSystemPromptOptions = {
			cwd: this._cwd,
			skills: loadedSkills,
			contextFiles: loadedContextFiles,
			customPrompt: loaderSystemPrompt,
			appendSystemPrompt,
			selectedTools: validToolNames,
			toolSnippets,
			promptGuidelines,
		};
		return buildSystemPrompt(this._baseSystemPromptOptions);
	}

	// =========================================================================
	// Prompting
	// =========================================================================

	/**
	 * Mark the session busy before run setup begins (compaction check, `before_agent_start`
	 * handlers). Messages sent while handlers run then queue into the starting run instead of
	 * starting a second one, and an abort requested meanwhile takes effect as soon as the run
	 * exists. Counterpart to `_abortRunSetup()`; both are called only from `_startRun()`.
	 */
	private _beginRun(): void {
		this._agentRunAbortRequested = false;
		this._agentRunBodyAborted = false;
		this._isAgentRunActive = true;
	}

	/**
	 * Undo `_beginRun()` when setup failed before the agent loop took over the run.
	 *
	 * Known limitation: a `before_agent_start` handler that called `pi.sendMessage(...)` while
	 * the setup window was busy steered that message into the agent's queue (idle sends append to
	 * the transcript instead). It stays queued and is delivered by the next run — late and out of
	 * context, and lost only if the process exits first. Upstream behaves the same; fixing it
	 * needs either a queue hand-back in the agent or a setup-window routing rule here.
	 */
	private _abortRunSetup(): void {
		this._isAgentRunActive = false;
		this._resolveIdleWaitIfIdle();
	}

	/** Latch a cancellation that cut off a model run body (see `_agentRunBodyAborted`). */
	private _noteRunBodyEnd(): void {
		if (this._agentRunAbortRequested) this._agentRunBodyAborted = true;
	}

	/**
	 * Normalize an extension-supplied custom message into a transcript message. Shared by the
	 * starting message of a custom run and the messages `before_agent_start` handlers return, so
	 * all entry points normalize the same way (untyped extensions can pass null/missing content).
	 */
	private _normalizeCustomMessage(
		message: Pick<CustomMessage, "customType" | "content" | "display" | "details">,
	): CustomMessage {
		return {
			role: "custom",
			customType: message.customType,
			// Untyped extensions can pass null/missing content; normalize at ingestion.
			content: message.content ?? [],
			display: message.display,
			details: message.details,
			timestamp: Date.now(),
		};
	}

	/**
	 * Start a run from a submitted prompt or an idle `sendMessage(..., { triggerTurn: true })`.
	 * The session counts as busy from the first line of setup, so messages sent while
	 * `before_agent_start` handlers run queue into this run instead of starting a second one, and
	 * an abort requested meanwhile takes effect as soon as the run exists.
	 *
	 * Every failure path releases the run again, `preflightResult` included: `prompt()` calls it
	 * with `true` here rather than from its own body, because a caller callback that throws must
	 * not leave the session busy forever (the next `prompt()` would report "already processing"
	 * and `waitForIdle()`/`abort()` would never return).
	 */
	private async _startRun(
		trigger: BeforeAgentStartTrigger,
		preflightResult?: (success: boolean) => void,
	): Promise<void> {
		this._beginRun();
		let messages: AgentMessage[];
		try {
			messages = await this._prepareRun(trigger);
		} catch (error) {
			this._abortRunSetup();
			preflightResult?.(false);
			throw error;
		}

		// The run's messages exist and are ready to send.
		try {
			preflightResult?.(true);
		} catch (error) {
			this._abortRunSetup();
			throw error;
		}

		await this._runAgentPrompt(messages);
	}

	/**
	 * Prepare a run and return its starting messages: check compaction, emit `before_agent_start`,
	 * append the pending nextTurn messages and the handler messages, apply the run's system
	 * prompt, and prepare the request (tool-result GC, answer-room floor) against the messages
	 * that will be sent.
	 *
	 * Shared by `prompt()` and custom-message runs. A custom run used to skip the setup and then
	 * had its handler-added prompt sections patched away at the first turn boundary, changing the
	 * system prompt mid-run.
	 */
	private async _prepareRun(trigger: BeforeAgentStartTrigger): Promise<AgentMessage[]> {
		// Check if we need to compact before sending (catches aborted responses).
		// The starting message is sent below, so do not call agent.continue() here.
		const lastAssistant = this._findLastAssistantMessage();
		if (lastAssistant) {
			await this._checkCompaction(lastAssistant, false);
		}

		const messages: AgentMessage[] = [];
		if (trigger.messageType === "custom") {
			messages.push(trigger.message);
		} else {
			const userContent: (TextContent | ImageContent)[] = [{ type: "text", text: trigger.prompt }];
			if (trigger.images) {
				userContent.push(...trigger.images);
			}
			messages.push({
				role: "user",
				content: userContent,
				timestamp: Date.now(),
			});
		}

		// Inject any pending "nextTurn" messages as context alongside the starting message
		for (const msg of this._pendingNextTurnMessages) {
			messages.push(msg);
		}
		this._pendingNextTurnMessages = [];

		const result = await this._extensionRunner.emitBeforeAgentStart(
			trigger,
			this._baseSystemPrompt,
			this._baseSystemPromptOptions,
		);
		if (result?.messages) {
			for (const msg of result.messages) {
				messages.push(this._normalizeCustomMessage(msg));
			}
		}
		if (result?.systemPrompt !== undefined) {
			this._systemPromptOverride = result.systemPrompt;
			this.agent.state.systemPrompt = result.systemPrompt;
		} else {
			// Ensure we're using the base prompt (in case previous turn had modifications)
			this._systemPromptOverride = undefined;
			this.agent.state.systemPrompt = this._baseSystemPrompt;
		}

		// Runs after the messages exist and before they are sent: this is the only
		// request in a run with no turn boundary in front of it.
		await this._preparePromptRequest(messages);
		return messages;
	}

	private async _runAgentPrompt(messages: AgentMessage | AgentMessage[]): Promise<void> {
		this._isAgentRunActive = true;
		try {
			await this.agent.prompt(messages);
			this._noteRunBodyEnd();
			while (await this._handlePostAgentRun()) {
				if (this._agentRunAbortRequested) break;
				await this.agent.continue();
				this._noteRunBodyEnd();
			}
		} finally {
			if (this._agentRunAbortRequested) this._finishCancelledRetry();
			this._systemPromptOverride = undefined;
			this._flushPendingBashMessages();
			this._flushPendingMessages();
			await this._emitAgentSettled();
		}
	}

	private async _handlePostAgentRun(): Promise<boolean> {
		const msg = this._lastAssistantMessage;
		this._lastAssistantMessage = undefined;
		if (this._agentRunAbortRequested) {
			this._finishCancelledRetry();
			return false;
		}
		if (!msg) {
			return false;
		}

		if (this._isRetryableError(msg) && (await this._prepareRetry(msg))) {
			if (this._agentRunAbortRequested) this._finishCancelledRetry();
			return !this._agentRunAbortRequested;
		}
		if (this._agentRunAbortRequested) {
			this._finishCancelledRetry();
			return false;
		}

		if (msg.stopReason === "error" && this._retryAttempt > 0) {
			this._emit({
				type: "auto_retry_end",
				success: false,
				attempt: this._retryAttempt,
				finalError: msg.errorMessage,
			});
			this._retryAttempt = 0;
		}

		if (await this._checkCompaction(msg)) {
			return !this._agentRunAbortRequested;
		}

		// The agent loop drains both queues before emitting agent_end. Any messages
		// here were queued by agent_end extension handlers and need a continuation.
		return !this._agentRunAbortRequested && this.agent.hasQueuedMessages();
	}

	/**
	 * Send a prompt to the agent.
	 * - Handles extension commands (registered via pi.registerCommand) immediately, even during streaming
	 * - Expands file-based prompt templates by default
	 * - During streaming, queues via steer() or followUp() based on streamingBehavior option
	 * - Validates model and API key before sending (when not streaming)
	 * @throws Error if streaming and no streamingBehavior specified
	 * @throws Error if no model selected or no API key available (when not streaming)
	 */
	async prompt(text: string, options?: PromptOptions): Promise<void> {
		const expandPromptTemplates = options?.expandPromptTemplates ?? true;
		const preflightResult = options?.preflightResult;
		let expandedText = text;
		let currentImages = options?.images;

		try {
			// Handle extension commands first (execute immediately, even during streaming)
			// Extension commands manage their own LLM interaction via pi.sendMessage()
			if (expandPromptTemplates && text.startsWith("/")) {
				const handled = await this._tryExecuteExtensionCommand(text);
				if (handled) {
					// Extension command executed, no prompt to send
					preflightResult?.(true);
					return;
				}
			}

			if (this._compactionAbortController !== undefined) {
				throw new Error(
					"Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.",
				);
			}

			// Emit input event for extension interception (before skill/template expansion)
			let currentText = text;
			if (this._extensionRunner.hasHandlers("input")) {
				const inputResult = await this._extensionRunner.emitInput(
					currentText,
					currentImages,
					options?.source ?? "interactive",
					this.isStreaming ? options?.streamingBehavior : undefined,
				);
				if (inputResult.action === "handled") {
					preflightResult?.(true);
					return;
				}
				if (inputResult.action === "transform") {
					currentText = inputResult.text;
					currentImages = inputResult.images ?? currentImages;
				}
			}

			// Expand skill commands (/skill:name args) and prompt templates (/template args)
			expandedText = currentText;
			if (expandPromptTemplates) {
				expandedText = this._expandSkillCommand(expandedText);
				expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);
			}

			// If streaming, queue via steer() or followUp() based on option
			if (this.isStreaming) {
				if (!options?.streamingBehavior) {
					throw new Error(
						"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
					);
				}
				if (options.streamingBehavior === "followUp") {
					await this._queueFollowUp(expandedText, currentImages);
				} else {
					await this._queueSteer(expandedText, currentImages);
				}
				preflightResult?.(true);
				return;
			}

			// Validate model
			if (!this.model) {
				throw new Error(formatNoModelSelectedMessage());
			}

			const hasConfiguredAuth =
				this._modelRuntime.hasConfiguredAuth(this.model.provider) ||
				(await this._modelRuntime.checkAuth(this.model.provider)) !== undefined;
			if (!hasConfiguredAuth) {
				const isOAuth = this._modelRuntime.isUsingOAuth(this.model.provider);
				if (isOAuth) {
					throw new Error(
						`Authentication failed for "${this.model.provider}". ` +
							`Credentials may have expired or network is unavailable. ` +
							`Run '/login ${this.model.provider}' to re-authenticate.`,
					);
				}
				throw new Error(formatNoApiKeyFoundMessage(this.model.provider));
			}
		} catch (error) {
			preflightResult?.(false);
			throw error;
		}

		// Flush any pending bash and custom messages before the new prompt
		this._flushPendingBashMessages();
		this._flushPendingMessages();

		await this._startRun({ messageType: "user", prompt: expandedText, images: currentImages }, preflightResult);
	}

	/**
	 * Try to execute an extension command. Returns true if command was found and executed.
	 */
	private async _tryExecuteExtensionCommand(text: string): Promise<boolean> {
		// Parse command name and args
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

		const command = this._extensionRunner.getCommand(commandName);
		if (!command) return false;

		// Get command context from extension runner (includes session control methods)
		const ctx = this._extensionRunner.createCommandContext();

		try {
			await command.handler(args, ctx);
			return true;
		} catch (err) {
			// Emit error via extension runner
			this._extensionRunner.emitError({
				extensionPath: `command:${commandName}`,
				event: "command",
				error: err instanceof Error ? err.message : String(err),
			});
			return true;
		}
	}

	/**
	 * Expand skill commands (/skill:name args) to their full content.
	 * Returns the expanded text, or the original text if not a skill command or skill not found.
	 * Emits errors via extension runner if file read fails.
	 */
	private _expandSkillCommand(text: string): string {
		if (!text.startsWith("/skill:")) return text;

		const spaceIndex = text.indexOf(" ");
		const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();

		const skill = this.resourceLoader.getSkills().skills.find((s) => s.name === skillName);
		if (!skill) return text; // Unknown skill, pass through

		try {
			const content = readFileSync(skill.filePath, "utf-8");
			const body = stripFrontmatter(content).trim();
			const skillBlock = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
			return args ? `${skillBlock}\n\n${args}` : skillBlock;
		} catch (err) {
			// Emit error like extension commands do
			this._extensionRunner.emitError({
				extensionPath: skill.filePath,
				event: "skill_expansion",
				error: err instanceof Error ? err.message : String(err),
			});
			return text; // Return original on error
		}
	}

	/**
	 * Queue a steering message while the agent is running.
	 * Delivered after the current assistant turn finishes executing its tool calls,
	 * before the next LLM call.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @throws Error if text is an extension command
	 */
	async steer(text: string, images?: ImageContent[]): Promise<void> {
		// Check for extension commands (cannot be queued)
		if (text.startsWith("/")) {
			this._throwIfExtensionCommand(text);
		}

		// Expand skill commands and prompt templates
		let expandedText = this._expandSkillCommand(text);
		expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);

		await this._queueSteer(expandedText, images);
	}

	/**
	 * Queue a follow-up message to be processed after the agent finishes.
	 * Delivered only when agent has no more tool calls or steering messages.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @throws Error if text is an extension command
	 */
	async followUp(text: string, images?: ImageContent[]): Promise<void> {
		// Check for extension commands (cannot be queued)
		if (text.startsWith("/")) {
			this._throwIfExtensionCommand(text);
		}

		// Expand skill commands and prompt templates
		let expandedText = this._expandSkillCommand(text);
		expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);

		await this._queueFollowUp(expandedText, images);
	}

	/**
	 * Internal: Queue a steering message (already expanded, no extension command check).
	 */
	private async _queueSteer(text: string, images?: ImageContent[]): Promise<void> {
		this._steeringMessages.push(text);
		this._emitQueueUpdate();
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		this.agent.steer({
			role: "user",
			content,
			timestamp: Date.now(),
		});
	}

	/**
	 * Internal: Queue a follow-up message (already expanded, no extension command check).
	 */
	private async _queueFollowUp(text: string, images?: ImageContent[]): Promise<void> {
		this._followUpMessages.push(text);
		this._emitQueueUpdate();
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		this.agent.followUp({
			role: "user",
			content,
			timestamp: Date.now(),
		});
	}

	/**
	 * Throw an error if the text is an extension command.
	 */
	private _throwIfExtensionCommand(text: string): void {
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const command = this._extensionRunner.getCommand(commandName);

		if (command) {
			throw new Error(
				`Extension command "/${commandName}" cannot be queued. Use prompt() or execute the command when not streaming.`,
			);
		}
	}

	/**
	 * Send a custom message to the session. Creates a CustomMessageEntry.
	 *
	 * Handles four cases:
	 * - Streaming: queues message, processed when loop pulls from queue
	 * - Streaming + triggerTurn false: appended to state/session once the current turn ends
	 * - Not streaming + triggerTurn: appends to state/session, starts new turn
	 * - Not streaming + no trigger: appends to state/session, no turn
	 *
	 * @param message Custom message with customType, content, display, details
	 * @param options.triggerTurn If true and not streaming, triggers a new LLM turn
	 * @param options.deliverAs Delivery mode: "steer", "followUp", or "nextTurn"
	 */
	async sendCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void> {
		const appMessage = this._normalizeCustomMessage(message);
		if (options?.deliverAs === "nextTurn") {
			this._pendingNextTurnMessages.push(appMessage);
		} else if (this.isStreaming && options?.triggerTurn !== false) {
			if (options?.deliverAs === "followUp") {
				this.agent.followUp(appMessage);
			} else {
				this.agent.steer(appMessage);
			}
		} else if (options?.triggerTurn) {
			// This branch starts a run whose first request has no turn boundary in front
			// of it, exactly like `prompt()`; without this the injected message (a file
			// trigger can carry tens of thousands of tokens) would be sent into a
			// starved context.
			await this._startRun({ messageType: "custom", message: appMessage });
		} else if (this.isStreaming) {
			// Appending now would put the message between an assistant tool call and its
			// result, which providers that validate message order reject on replay. Defer
			// to the end of the turn. Nothing is emitted yet: message events must not
			// describe messages the session tree does not contain.
			this._pendingCustomMessages.push(appMessage);
		} else {
			this._appendCustomMessage(appMessage);
		}
	}

	private _appendCustomMessage(appMessage: CustomMessage): void {
		this.agent.state.messages.push(appMessage);
		this.sessionManager.appendCustomMessageEntry(
			appMessage.customType,
			appMessage.content,
			appMessage.display,
			appMessage.details,
		);
		this._emit({ type: "message_start", message: appMessage });
		this._emit({ type: "message_end", message: appMessage });
	}

	/**
	 * Append custom messages queued while the agent was running.
	 * Called once the current turn's tool results are in agent state and session history.
	 */
	private _flushPendingMessages(): void {
		if (this._pendingCustomMessages.length === 0 && this._pendingSystemMessages.length === 0) return;

		const pendingCustom = this._pendingCustomMessages;
		this._pendingCustomMessages = [];
		for (const appMessage of pendingCustom) {
			this._appendCustomMessage(appMessage);
		}

		const pendingSystem = this._pendingSystemMessages;
		this._pendingSystemMessages = [];
		for (const systemMessage of pendingSystem) {
			this._appendSystemMessage(systemMessage);
		}
	}

	/**
	 * Persist a mid-stream `role:"system"` message (context-only task reminder).
	 * Stored as a real {@link SystemMessage} AgentMessage (no customType hardcode). On the wire
	 * providers with a mid-history `system` branch pass it through (openai-completions, mistral);
	 * providers without one (Anthropic) fall back — a `user` message wrapped
	 * in `<system-reminder>`. Never triggers a turn: while streaming it defers to end-of-turn
	 * (same rationale as custom — avoid inserting between a tool call and its result, which some
	 * providers reject on replay); when idle it appends at once.
	 */
	async sendSystemMessage(content: string | (TextContent | ImageContent)[]): Promise<void> {
		const systemMessage: SystemMessage = {
			role: "system",
			content,
			timestamp: Date.now(),
		};
		if (this.isStreaming) {
			this._pendingSystemMessages.push(systemMessage);
		} else {
			this._appendSystemMessage(systemMessage);
		}
	}

	private _appendSystemMessage(systemMessage: SystemMessage): void {
		this.agent.state.messages.push(systemMessage);
		this.sessionManager.appendMessage(systemMessage);
		this._emit({ type: "message_start", message: systemMessage });
		this._emit({ type: "message_end", message: systemMessage });
	}

	/**
	 * Send a user message to the agent. Always triggers a turn.
	 * When the agent is streaming, use deliverAs to specify how to queue the message.
	 *
	 * @param content User message content (string or content array)
	 * @param options.deliverAs Delivery mode when streaming: "steer" or "followUp"
	 * @param options.expandPromptTemplates Whether to dispatch extension commands and expand skill commands and prompt templates. Default: false.
	 */
	async sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
	): Promise<void> {
		// Normalize content to text string + optional images
		let text: string;
		let images: ImageContent[] | undefined;

		if (typeof content === "string") {
			text = content;
		} else {
			const textParts: string[] = [];
			images = [];
			for (const part of content) {
				if (part.type === "text") {
					textParts.push(part.text);
				} else {
					images.push(part);
				}
			}
			text = textParts.join("\n");
			if (images.length === 0) images = undefined;
		}

		await this.prompt(text, {
			expandPromptTemplates: options?.expandPromptTemplates ?? false,
			streamingBehavior: options?.deliverAs,
			images,
			source: "extension",
		});
	}

	/**
	 * Clear all queued messages and return them.
	 * Useful for restoring to editor when user aborts.
	 * @returns Object with steering and followUp arrays
	 */
	clearQueue(): { steering: string[]; followUp: string[] } {
		const steering = [...this._steeringMessages];
		const followUp = [...this._followUpMessages];
		this._steeringMessages = [];
		this._followUpMessages = [];
		this.agent.clearAllQueues();
		this._emitQueueUpdate();
		return { steering, followUp };
	}

	/** Number of pending messages (includes both steering and follow-up) */
	get pendingMessageCount(): number {
		return this._steeringMessages.length + this._followUpMessages.length;
	}

	/** Get pending steering messages (read-only) */
	getSteeringMessages(): readonly string[] {
		return this._steeringMessages;
	}

	/** Get pending follow-up messages (read-only) */
	getFollowUpMessages(): readonly string[] {
		return this._followUpMessages;
	}

	get resourceLoader(): ResourceLoader {
		return this._resourceLoader;
	}

	/**
	 * Abort current operation and wait for agent to become idle.
	 */
	async abort(): Promise<void> {
		if (this._isAgentRunActive) {
			this._agentRunAbortRequested = true;
		}
		this.abortRetry();
		this.abortCompaction();
		this.abortBranchSummary();
		this.agent.abort();
		await this.waitForIdle();
	}

	async waitForIdle(): Promise<void> {
		if (this.isIdle) {
			return;
		}
		await this._getIdleWaitPromise();
	}

	// =========================================================================
	// Model Management
	// =========================================================================

	private async _emitModelSelect(
		nextModel: Model<any>,
		previousModel: Model<any> | undefined,
		source: "set" | "cycle" | "restore",
	): Promise<void> {
		if (modelsAreEqual(previousModel, nextModel)) return;
		await this._extensionRunner.emit({
			type: "model_select",
			model: nextModel,
			previousModel,
			source,
		});
	}

	/**
	 * Set model directly.
	 * Validates that auth is configured and saves to the session transcript.
	 * Persists to global defaults only when options.persist is true.
	 * @throws Error if no auth is configured for the model
	 */
	async setModel(model: Model<any>, options: ModelMutationOptions = {}): Promise<void> {
		if (!(await this._modelRuntime.checkAuth(model.provider))) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}

		const previousModel = this.model;
		const thinkingLevel = this._getThinkingLevelForModelSwitch(model);
		this.agent.state.model = model;
		this.sessionManager.appendModelChange(model.provider, model.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
			this._addPersistedDefaultToNonEmptyScope(model);
		}

		// Re-clamp session thinking level for new model's capabilities.
		// Per-model thinking level overrides take priority over session carry-over.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(model, previousModel, "set");
	}

	private _addPersistedDefaultToNonEmptyScope(model: Model<any>): void {
		if (this._scopedModels.length === 0) return;
		if (this._scopedModels.some((scoped) => modelsAreEqual(scoped.model, model))) return;

		this._scopedModels = [...this._scopedModels, { model }];

		const enabledModels = this.settingsManager.getEnabledModels();
		if (!enabledModels?.length) return;

		const modelReference = `${model.provider}/${model.id}`;
		if (enabledModels.some((pattern) => pattern.toLowerCase() === modelReference.toLowerCase())) return;
		this.settingsManager.setEnabledModels([...enabledModels, modelReference]);
	}

	/**
	 * Cycle to next/previous model.
	 * Uses scoped models (from --models flag) if available, otherwise all available models.
	 * @param direction - "forward" (default) or "backward"
	 * @returns The new model info, or undefined if only one model available
	 */
	async cycleModel(
		direction: "forward" | "backward" = "forward",
		options: ModelMutationOptions = {},
	): Promise<ModelCycleResult | undefined> {
		if (this._scopedModels.length > 0) {
			return this._cycleScopedModel(direction, options);
		}
		return this._cycleAvailableModel(direction, options);
	}

	private async _cycleScopedModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableIds = new Set(
			this._modelRuntime.getAvailableSnapshot().map((model) => `${model.provider}\0${model.id}`),
		);
		const scopedModels = this._scopedModels.filter((scoped) =>
			availableIds.has(`${scoped.model.provider}\0${scoped.model.id}`),
		);
		if (scopedModels.length <= 1) return undefined;

		const currentModel = this.model;
		let currentIndex = scopedModels.findIndex((sm) => modelsAreEqual(sm.model, currentModel));

		if (currentIndex === -1) currentIndex = 0;
		const len = scopedModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const next = scopedModels[nextIndex];
		const thinkingLevel = this._getThinkingLevelForModelSwitch(next.model, next.thinkingLevel);

		// Apply model
		this.agent.state.model = next.model;
		this.sessionManager.appendModelChange(next.model.provider, next.model.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(next.model.provider, next.model.id);
			this._addPersistedDefaultToNonEmptyScope(next.model);
		}

		// Apply session thinking level.
		// - Explicit scoped model thinking level overrides current session level
		// - Undefined scoped model thinking level inherits the current session preference
		// setThinkingLevel clamps to model capabilities.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(next.model, currentModel, "cycle");

		return { model: next.model, thinkingLevel: this.thinkingLevel, isScoped: true };
	}

	private async _cycleAvailableModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableModels = this._modelRuntime.getAvailableSnapshot();
		if (availableModels.length <= 1) return undefined;

		const currentModel = this.model;
		let currentIndex = availableModels.findIndex((m) => modelsAreEqual(m, currentModel));

		if (currentIndex === -1) currentIndex = 0;
		const len = availableModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const nextModel = availableModels[nextIndex];

		const thinkingLevel = this._getThinkingLevelForModelSwitch(nextModel);
		this.agent.state.model = nextModel;
		this.sessionManager.appendModelChange(nextModel.provider, nextModel.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(nextModel.provider, nextModel.id);
			this._addPersistedDefaultToNonEmptyScope(nextModel);
		}

		// Re-clamp session thinking level for new model's capabilities.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(nextModel, currentModel, "cycle");

		return { model: nextModel, thinkingLevel: this.thinkingLevel, isScoped: false };
	}

	// =========================================================================
	// Thinking Level Management
	// =========================================================================

	/**
	 * Set thinking level.
	 * Clamps to model capabilities based on available thinking levels.
	 * Saves the clamped level to the session transcript only if the level actually changes.
	 * Persists the requested level to global defaults only when options.persist is true.
	 */
	setThinkingLevel(level: ThinkingLevel, options: ModelMutationOptions = {}): void {
		const availableLevels = this.getAvailableThinkingLevels();
		const effectiveLevel = availableLevels.includes(level) ? level : this._clampThinkingLevel(level, availableLevels);

		// Only persist if actually changing
		const previousLevel = this.agent.state.thinkingLevel;
		const isChanging = effectiveLevel !== previousLevel;

		this.agent.state.thinkingLevel = effectiveLevel;

		if (options.persist) {
			this.settingsManager.setDefaultThinkingLevel(level);
		}

		if (isChanging) {
			this.sessionManager.appendThinkingLevelChange(effectiveLevel);
			this._emit({ type: "thinking_level_changed", level: effectiveLevel });
			void this._extensionRunner.emit({
				type: "thinking_level_select",
				level: effectiveLevel,
				previousLevel,
			});
		}
	}

	/**
	 * Cycle to next thinking level.
	 * @returns New level, or undefined if model doesn't support thinking
	 */
	cycleThinkingLevel(options: ModelMutationOptions = {}): ThinkingLevel | undefined {
		if (!this.supportsThinking()) return undefined;

		const levels = this.getAvailableThinkingLevels();
		const currentIndex = levels.indexOf(this.thinkingLevel);
		const nextIndex = (currentIndex + 1) % levels.length;
		const nextLevel = levels[nextIndex];

		this.setThinkingLevel(nextLevel, options);
		return nextLevel;
	}

	/**
	 * Get available thinking levels for current model.
	 * The provider will clamp to what the specific model supports internally.
	 */
	getAvailableThinkingLevels(): ThinkingLevel[] {
		if (!this.model) return [...THINKING_LEVEL_OPTIONS];
		return getSupportedThinkingLevels(this.model) as ThinkingLevel[];
	}

	/**
	 * Check if current model supports thinking/reasoning.
	 */
	supportsThinking(): boolean {
		return !!this.model?.reasoning;
	}

	private _getThinkingLevelForModelSwitch(targetModel?: Model<any>, explicitLevel?: ThinkingLevel): ThinkingLevel {
		if (explicitLevel !== undefined) {
			return explicitLevel;
		}
		// Per-model default takes priority when switching to a model that has one
		if (targetModel) {
			const perModel = this.settingsManager.getModelThinkingLevel(targetModel.provider, targetModel.id);
			if (perModel !== undefined) {
				return perModel;
			}
		}
		if (!this.supportsThinking()) {
			return this.settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL;
		}
		return this.thinkingLevel;
	}

	private _clampThinkingLevel(level: ThinkingLevel, _availableLevels: ThinkingLevel[]): ThinkingLevel {
		return this.model ? (clampThinkingLevel(this.model, level) as ThinkingLevel) : "off";
	}

	// =========================================================================
	// Queue Mode Management
	// =========================================================================

	private syncQueueModesFromSettings(): void {
		this.agent.steeringMode = this.settingsManager.getSteeringMode();
		this.agent.followUpMode = this.settingsManager.getFollowUpMode();
	}

	/**
	 * Set steering message mode.
	 * Saves to settings.
	 */
	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.agent.steeringMode = mode;
		this.settingsManager.setSteeringMode(mode);
	}

	/**
	 * Set follow-up message mode.
	 * Saves to settings.
	 */
	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.agent.followUpMode = mode;
		this.settingsManager.setFollowUpMode(mode);
	}

	// =========================================================================
	// Compaction
	// =========================================================================

	private async _runDefaultCompaction(
		preparation: CompactionPreparation,
		requestModel: Model<any>,
		apiKey: string | undefined,
		headers: Record<string, string> | undefined,
		customInstructions: string | undefined,
		signal: AbortSignal,
		env: Record<string, string> | undefined,
		reason: "manual" | "threshold" | "overflow" | "output-floor",
	): Promise<CompactionResult> {
		return compact(
			preparation,
			requestModel,
			apiKey,
			headers,
			customInstructions,
			signal,
			this.thinkingLevel,
			this.agent.streamFunction,
			env,
			this.settingsManager.getRetrySettings(),
			this._summarizationRetryCallbacks({ source: "compaction", reason }),
			undefined, // sessionId
		);
	}

	private _clearManualCompactionState(): void {
		this._compactionAbortController = undefined;
		this._resolveIdleWaitIfIdle();
	}

	/**
	 * Manually compact the session context.
	 *
	 * This is the manual entry point used by `/compact`, RPC, and extensions. It is
	 * separate from automatic threshold/overflow compaction, which enters through
	 * `_checkCompaction()` and `_runAutoCompaction()`. After preparation and the
	 * `session_before_compact` hook, both paths call the lower-level `compact()`
	 * function imported from `./compaction/index.ts`, unless the hook cancels or
	 * supplies a custom result.
	 *
	 * Aborts the current agent operation first. Manual compaction never retries or
	 * continues the interrupted agent turn.
	 *
	 * @param customInstructions Optional instructions for the compaction summary
	 */
	async compact(customInstructions?: string): Promise<CompactionResult> {
		await this.abort();
		this._compactionAbortController = new AbortController();
		const startSettings = this._compactionSettings(this.model);
		this._emit({
			type: "compaction_start",
			reason: "manual",
			limitTokens: startSettings.limitTokens,
			reserveTokens: startSettings.reserveTokens,
			reserveSource: startSettings.reserveSource,
			reserveClamped: startSettings.reserveClamped,
		});
		let fromExtension = false;
		let cancelledByExtension = false;

		try {
			if (!this.model) {
				throw new Error(formatNoModelSelectedMessage());
			}

			const {
				model: requestModel,
				apiKey,
				headers,
				env,
			} = await this._getSummarizationRequestAuth(this.model, this._compactionAbortController.signal);

			const pathEntries = this.sessionManager.getBranch();
			const settings = this._compactionSettings(this.model);

			const preparation = prepareCompaction(pathEntries, settings);
			if (!preparation) {
				// Check why we can't compact
				const lastEntry = pathEntries[pathEntries.length - 1];
				if (lastEntry?.type === "compaction") {
					throw new Error("Already compacted");
				}
				throw new Error("Nothing to compact (session too small)");
			}

			let extensionCompaction: CompactionResult | undefined;

			if (this._extensionRunner.hasHandlers("session_before_compact")) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntries,
					customInstructions,
					reason: "manual",
					willRetry: false,
					signal: this._compactionAbortController.signal,
				})) as SessionBeforeCompactResult | undefined;

				if (result?.cancel) {
					cancelledByExtension = true;
					throw new Error("Compaction cancelled");
				}

				if (result?.compaction) {
					extensionCompaction = result.compaction;
					fromExtension = true;
				}
			}

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let usage: Usage | undefined;
			let details: unknown;

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				usage = extensionCompaction.usage;
				details = extensionCompaction.details;
			} else {
				// Shared default summary generator, also used by automatic compaction.
				const result = await this._runDefaultCompaction(
					preparation,
					requestModel,
					apiKey,
					headers,
					customInstructions,
					this._compactionAbortController.signal,
					env,
					"manual",
				);
				summary = result.summary;
				firstKeptEntryId = result.firstKeptEntryId;
				tokensBefore = result.tokensBefore;
				usage = result.usage;
				details = result.details;
			}

			if (this._compactionAbortController.signal.aborted) {
				throw new Error("Compaction cancelled");
			}

			this.sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromExtension, usage);
			const newEntries = this.sessionManager.getEntries();
			const sessionContext = this.sessionManager.buildSessionContext();
			this.agent.state.messages = sessionContext.messages;
			const estimatedTokensAfter = estimateMessagesTokens(sessionContext.messages);

			// Get the saved compaction entry for the extension event
			const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.summary === summary) as
				| CompactionEntry
				| undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				await this._extensionRunner.emit({
					type: "session_compact",
					compactionEntry: savedCompactionEntry,
					fromExtension,
					reason: "manual",
					willRetry: false,
				});
			}

			const compactionResult: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				usage,
				details,
			};
			// compaction_end listeners may submit queued prompts, so expose idle state before notifying them.
			this._clearManualCompactionState();
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: compactionResult,
				aborted: false,
				willRetry: false,
			});
			return compactionResult;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			// Message matching missed cancellations raised as provider AbortErrors from
			// nested awaits; the controller is the authoritative signal.
			const aborted = this._compactionAbortController?.signal.aborted === true || cancelledByExtension;
			const errorMessage = aborted ? undefined : `Compaction failed: ${message}`;
			this._clearManualCompactionState();
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: undefined,
				aborted,
				willRetry: false,
				errorMessage,
			});
			await this._emitSessionCompactFailed({
				reason: "manual",
				errorMessage,
				aborted,
				willRetry: false,
				fromExtension,
			});
			throw error;
		} finally {
			this._clearManualCompactionState();
		}
	}

	/**
	 * Cancel in-progress compaction (manual or auto).
	 */
	abortCompaction(): void {
		this._compactionAbortController?.abort();
		this._autoCompactionAbortController?.abort();
	}

	/**
	 * Cancel in-progress branch summarization.
	 */
	abortBranchSummary(): void {
		this._branchSummaryAbortController?.abort();
	}

	/**
	 * Resolve the persisted message entry that owns a state message.
	 */
	private _findPersistedMessageEntryId(message: AgentMessage): string | undefined {
		// SessionManager stores the same object reference that agent state holds
		// for message entries, so identity locates the entry directly.
		for (const entry of [...this.sessionManager.getBranch()].reverse()) {
			if (entry.type === "message" && entry.message === message) return entry.id;
		}
		const messageIndex = this.agent.state.messages.indexOf(message);
		if (messageIndex < 0) return undefined;
		// Rebuilt contexts can recreate message objects for non-message entries;
		// fall back to positional resolution against the projection.
		const projection = this.sessionManager.buildSessionProjection();
		let projectedIndex = 0;
		for (const entry of projection.entries) {
			for (let i = 0; i < entry.messages.length; i++) {
				if (projectedIndex === messageIndex) return entry.sourceEntry.id;
				projectedIndex++;
			}
		}
		return undefined;
	}

	/**
	 * Durably omit an abandoned assistant attempt from model context. The raw
	 * message entry stays on disk (history, /export, billing) while the projection
	 * stops sending it; state is rebuilt so the retry starts from repaired context.
	 * Returns the appended edit id, or undefined when the attempt was never
	 * persisted (callers fall back to in-memory stripping).
	 */
	private _omitRecoveryAttempt(message: AssistantMessage): string | undefined {
		const targetId = this._findPersistedMessageEntryId(message);
		if (!targetId) return undefined;
		let editId: string | undefined;
		try {
			editId = this.sessionManager.appendContextEdit(targetId, null);
		} catch (error) {
			// The target resolves to a persisted-but-non-editable entry (e.g. a label
			// or non-message entry). Let the caller fall back to in-memory stripping so
			// the original overflow/error the user saw is not replaced by a context-edit
			// error thrown out of _handlePostAgentRun.
			logRawStderrLine(
				`[omit-recovery] appendContextEdit failed: ${error instanceof Error ? error.message : String(error)}`,
			);
			return undefined;
		}
		const entry = this.sessionManager.getEntry(editId);
		if (entry) this._emit({ type: "entry_appended", entry });
		this.agent.state.messages = this.sessionManager.buildSessionContext().messages;
		return editId;
	}

	/**
	 * Dispatch automatic compaction after `agent_end` or before prompt submission.
	 * Manual compaction does not call this method; it enters through `compact()`.
	 *
	 * Automatic cases:
	 * 1. Overflow with retry: a context-overflow error or recoverable length stop;
	 *    durably omit the failed assistant message, compact, and retry the turn once.
	 * 2. Overflow without retry: a successful response exceeded the configured
	 *    context window; compact but preserve the completed response.
	 * 3. Threshold without retry: valid or estimated context usage crossed the
	 *    configured threshold; compact without retrying the completed response.
	 *
	 * Each case calls `_runAutoCompaction()`. After preparation and the
	 * `session_before_compact` hook, that method calls the lower-level `compact()`
	 * function imported from `./compaction/index.ts`, unless the hook cancels or
	 * supplies a custom result.
	 *
	 * @param assistantMessage The assistant message to check
	 * @param skipAbortedCheck If false, include aborted messages (for pre-prompt check). Default: true
	 * @returns Whether the post-run loop should call `agent.continue()` for overflow recovery or queued messages
	 */
	private async _checkCompaction(assistantMessage: AssistantMessage, skipAbortedCheck = true): Promise<boolean> {
		const settings = this._compactionSettings(this.model);
		if (!settings.enabled) return false;

		// Skip if message was aborted (user cancelled) - unless skipAbortedCheck is false
		if (skipAbortedCheck && assistantMessage.stopReason === "aborted") return false;

		const contextWindow = this.model?.contextWindow ?? 0;

		// Skip overflow check if the message came from a different model.
		// This handles the case where user switched from a smaller-context model (e.g. opus)
		// to a larger-context model (e.g. codex) - the overflow error from the old model
		// shouldn't trigger compaction for the new model.
		const sameModel =
			this.model && assistantMessage.provider === this.model.provider && assistantMessage.model === this.model.id;

		// Skip compaction checks if this assistant message is older than the latest
		// compaction boundary. This prevents a stale pre-compaction usage/error
		// from retriggering compaction on the first prompt after compaction.
		const branchEntries = this.sessionManager.getBranch();
		const compactionEntry = getLatestCompactionEntry(branchEntries);
		const assistantIsFromBeforeCompaction =
			compactionEntry !== null && assistantMessage.timestamp <= new Date(compactionEntry.timestamp).getTime();
		if (assistantIsFromBeforeCompaction) {
			return false;
		}
		// Mirror estimateProjectedContextTokens (compaction.ts): a context_edit appended
		// after the usage-bearing message also invalidates that usage, because the edit
		// changes what the projection sends. This covers the omit-then-abort path where
		// _omitRecoveryAttempt appended a context_edit but _runAutoCompaction did not
		// produce a newer compaction.
		const contextEditTimestamp = getLatestContextEditTimestamp(branchEntries);
		const assistantIsFromBeforeContextEdit =
			contextEditTimestamp !== null && assistantMessage.timestamp <= contextEditTimestamp;
		if (assistantIsFromBeforeContextEdit) {
			return false;
		}

		// Automatic cases 1 and 2: context overflow.
		// A length stop is recoverable when output ended below the model's original desired limit,
		// independent of the configured context size or any context-clamped provider request limit.
		const contextOverflow = sameModel && isContextOverflow(assistantMessage, contextWindow);
		const recoverableLength = sameModel && isRecoverableLength(assistantMessage, this.model?.maxTokens ?? 0);
		if (contextOverflow || recoverableLength) {
			const willRetry = assistantMessage.stopReason !== "stop";

			// Case 2: the response completed successfully. Compact, but do not retry because
			// agent.continue() cannot continue from a completed assistant response.
			if (!willRetry) {
				return await this._runAutoCompaction("overflow", false);
			}

			if (this._overflowRecoveryAttempted) {
				const errorMessage = contextOverflow
					? "Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model."
					: "Truncated response recovery failed after one compact-and-retry attempt.";
				this._emit({
					type: "compaction_end",
					reason: "overflow",
					result: undefined,
					aborted: false,
					willRetry: false,
					errorMessage,
				});
				await this._emitSessionCompactFailed({
					reason: "overflow",
					errorMessage,
					aborted: false,
					willRetry: false,
					fromExtension: false,
				});
				return false;
			}

			// Case 1: durably omit the failed or truncated message, compact, and retry
			// once. The message remains in raw session history (visible to /export,
			// billing, and history search) but the projection stops sending it, so
			// the retry starts from repaired context.
			this._overflowRecoveryAttempted = true;
			if (!this._omitRecoveryAttempt(assistantMessage)) {
				// Defensive: unpersisted message (custom SDK flows) — fall back to the
				// pre-projection behavior so agent.continue() still sees continuable state.
				const messages = this.agent.state.messages;
				if (messages.length > 0 && messages[messages.length - 1].role === "assistant") {
					this.agent.state.messages = messages.slice(0, -1);
				}
			}
			return await this._runAutoCompaction("overflow", willRetry);
		}

		// Case 3: threshold compaction without retry.
		// For error messages or all-zero usage messages, estimate from the last valid response.
		// This ensures sessions that hit persistent API errors (e.g. 529) or malformed zero-usage
		// responses can still compact and do not reset context accounting.
		let contextTokens: number;
		const directContextTokens = assistantMessage.usage ? calculateContextTokens(assistantMessage.usage) : 0;
		if (assistantMessage.stopReason === "error" || directContextTokens === 0) {
			const messages = this.agent.state.messages;
			const estimate = estimateContextTokens(messages);
			// Without provider usage, estimate.tokens is the pure message-size estimate.
			// Only usage-backed estimates need the stale pre-compaction check.
			if (estimate.lastUsageIndex !== null) {
				// Verify the usage source is post-compaction and post-context-edit. Kept
				// pre-compaction messages have stale usage reflecting the old (larger)
				// context and would falsely trigger compaction right after one just
				// finished. A context_edit appended after the usage-bearing message (e.g.
				// an omit whose compaction aborted) likewise invalidates that usage, since
				// the edit changed what the projection sends — see estimateProjectedContextTokens
				// (compaction.ts) for the projection-level twin of this guard.
				const usageMsg = messages[estimate.lastUsageIndex];
				if (
					compactionEntry &&
					usageMsg.role === "assistant" &&
					(usageMsg as AssistantMessage).timestamp <= new Date(compactionEntry.timestamp).getTime()
				) {
					return false;
				}
				if (
					contextEditTimestamp !== null &&
					usageMsg.role === "assistant" &&
					(usageMsg as AssistantMessage).timestamp <= contextEditTimestamp
				) {
					return false;
				}
			}
			contextTokens = estimate.tokens;
		} else {
			contextTokens = directContextTokens;
		}
		if (shouldCompact(contextTokens, contextWindow, settings)) {
			return await this._runAutoCompaction("threshold", false);
		}
		return false;
	}

	/**
	 * Execute threshold or overflow compaction. Manual compaction uses
	 * `AgentSession.compact()` instead. Both paths call the lower-level `compact()`
	 * function imported from `./compaction/index.ts` after preparation and extension
	 * interception.
	 *
	 * @param reason Automatic trigger selected by `_checkCompaction()`
	 * @param willRetry Whether to continue the interrupted turn after overflow compaction
	 * @returns Whether the post-run loop should call `agent.continue()`
	 */
	private async _runAutoCompaction(reason: CompactionTrigger | "overflow", willRetry: boolean): Promise<boolean> {
		const settings = this._compactionSettings(this.model);
		let abortController: AbortController | undefined;
		let started = false;
		let fromExtension = false;
		let cancelledByExtension = false;

		try {
			if (!this.model) {
				return false;
			}

			const pathEntries = this.sessionManager.getBranch();

			const preparation = prepareCompaction(pathEntries, settings);
			if (!preparation) {
				return false;
			}

			// Publish the controller before compaction_start so an abort raised by a
			// listener is observed, and resolve auth under it so a cancellation during
			// credential refresh does not run compaction anyway.
			abortController = new AbortController();
			this._autoCompactionAbortController = abortController;
			started = true;
			this._emit({
				type: "compaction_start",
				reason,
				tokensBefore: preparation.tokensBefore,
				limitTokens: settings.limitTokens,
				reserveTokens: settings.reserveTokens,
				reserveSource: settings.reserveSource,
				reserveClamped: settings.reserveClamped,
			});
			abortController.signal.throwIfAborted();

			const {
				model: requestModel,
				apiKey,
				headers,
				env,
			} = await this._getSummarizationRequestAuth(this.model, abortController.signal);
			abortController.signal.throwIfAborted();

			let extensionCompaction: CompactionResult | undefined;

			if (this._extensionRunner.hasHandlers("session_before_compact")) {
				const extensionResult = (await this._extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntries,
					customInstructions: undefined,
					reason,
					willRetry,
					signal: abortController.signal,
				})) as SessionBeforeCompactResult | undefined;

				if (extensionResult?.cancel) {
					cancelledByExtension = true;
					throw new Error("Compaction cancelled");
				}

				if (extensionResult?.compaction) {
					extensionCompaction = extensionResult.compaction;
					fromExtension = true;
				}
			}
			abortController.signal.throwIfAborted();

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let usage: Usage | undefined;
			let details: unknown;

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				usage = extensionCompaction.usage;
				details = extensionCompaction.details;
			} else {
				// Shared default summary generator, also used by manual compaction.
				const compactResult = await this._runDefaultCompaction(
					preparation,
					requestModel,
					apiKey,
					headers,
					undefined,
					abortController.signal,
					env,
					reason,
				);
				summary = compactResult.summary;
				firstKeptEntryId = compactResult.firstKeptEntryId;
				tokensBefore = compactResult.tokensBefore;
				usage = compactResult.usage;
				details = compactResult.details;
			}
			abortController.signal.throwIfAborted();

			this.sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromExtension, usage);
			const newEntries = this.sessionManager.getEntries();
			const sessionContext = this.sessionManager.buildSessionContext();
			this.agent.state.messages = sessionContext.messages;
			const estimatedTokensAfter = estimateMessagesTokens(sessionContext.messages);

			// Get the saved compaction entry for the extension event
			const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.summary === summary) as
				| CompactionEntry
				| undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				await this._extensionRunner.emit({
					type: "session_compact",
					compactionEntry: savedCompactionEntry,
					fromExtension,
					reason,
					willRetry,
				});
			}

			const result: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				usage,
				details,
			};
			this._emit({ type: "compaction_end", reason, result, aborted: false, willRetry });

			if (willRetry) {
				const messages = this.agent.state.messages;
				const lastMsg = messages[messages.length - 1];
				// This strip only applies to the legacy unpersisted fallback path: when
				// _omitRecoveryAttempt could not durably omit the attempt (no persisted
				// entry, or appendContextEdit failed), _checkCompaction stripped the last
				// assistant in memory. Rebuilding state from the new compaction can restore
				// that kept entry, leaving an assistant as the final message, which
				// agent.continue() rejects; remove it again before continuing. A successful
				// _omitRecoveryAttempt durably excludes the message via a context_edit, so the
				// rebuild cannot restore it and this branch is a no-op there.
				if (lastMsg?.role === "assistant" && (lastMsg.stopReason === "error" || lastMsg.stopReason === "length")) {
					this.agent.state.messages = messages.slice(0, -1);
				}
				return true;
			}

			// Auto-compaction can complete while follow-up/steering/custom messages are waiting.
			// Continue once so queued messages are delivered.
			return this.agent.hasQueuedMessages();
		} catch (error) {
			const message = error instanceof Error ? error.message : "compaction failed";
			const aborted = abortController?.signal.aborted === true || cancelledByExtension;
			if (started) {
				const errorMessage = aborted
					? undefined
					: reason === "overflow"
						? `Context overflow recovery failed: ${message}`
						: `Auto-compaction failed: ${message}`;
				this._emit({
					type: "compaction_end",
					reason,
					result: undefined,
					aborted,
					willRetry: false,
					errorMessage,
				});
				await this._emitSessionCompactFailed({
					reason,
					errorMessage,
					aborted,
					willRetry: false,
					fromExtension,
				});
			}
			return false;
		} finally {
			// A later compaction may already own the field; only the owner clears it.
			if (this._autoCompactionAbortController === abortController) {
				this._autoCompactionAbortController = undefined;
			}
			this._resolveIdleWaitIfIdle();
		}
	}

	/**
	 * Toggle auto-compaction setting.
	 */
	setAutoCompactionEnabled(enabled: boolean): void {
		this.settingsManager.setCompactionEnabled(enabled);
	}

	/** Whether auto-compaction is enabled */
	get autoCompactionEnabled(): boolean {
		return this.settingsManager.getCompactionEnabled();
	}

	async bindExtensions(bindings: ExtensionBindings): Promise<void> {
		if (bindings.uiContext !== undefined) {
			this._extensionUIContext = bindings.uiContext;
		}
		if (bindings.mode !== undefined) {
			this._extensionMode = bindings.mode;
		}
		if (bindings.commandContextActions !== undefined) {
			this._extensionCommandContextActions = bindings.commandContextActions;
		}
		if (bindings.abortHandler !== undefined) {
			this._extensionAbortHandler = bindings.abortHandler;
		}
		if (bindings.shutdownHandler !== undefined) {
			this._extensionShutdownHandler = bindings.shutdownHandler;
		}
		if (bindings.onError !== undefined) {
			this._extensionErrorListener = bindings.onError;
		}

		this._applyExtensionBindings(this._extensionRunner);
		await this._extensionRunner.emit(this._sessionStartEvent);
		await this.extendResourcesFromExtensions(this._sessionStartEvent.reason === "reload" ? "reload" : "startup");
	}

	private async extendResourcesFromExtensions(reason: "startup" | "reload"): Promise<void> {
		if (!this._extensionRunner.hasHandlers("resources_discover")) {
			return;
		}

		const { skillPaths, promptPaths, themePaths } = await this._extensionRunner.emitResourcesDiscover(
			this._cwd,
			reason,
		);

		if (skillPaths.length === 0 && promptPaths.length === 0 && themePaths.length === 0) {
			return;
		}

		const extensionPaths: ResourceExtensionPaths = {
			skillPaths: this.buildExtensionResourcePaths(skillPaths),
			promptPaths: this.buildExtensionResourcePaths(promptPaths),
			themePaths: this.buildExtensionResourcePaths(themePaths),
		};

		this._resourceLoader.extendResources(extensionPaths);
		this._baseSystemPrompt = this._rebuildSystemPrompt(this.agent.state.tools.map((tool) => tool.name));
		this.agent.state.systemPrompt = this._baseSystemPrompt;
	}

	private buildExtensionResourcePaths(entries: Array<{ path: string; extensionPath: string }>): Array<{
		path: string;
		metadata: { source: string; scope: "temporary"; origin: "top-level"; baseDir?: string };
	}> {
		return entries.map((entry) => {
			const source = this.getExtensionSourceLabel(entry.extensionPath);
			const baseDir = entry.extensionPath.startsWith("<") ? undefined : dirname(entry.extensionPath);
			return {
				path: entry.path,
				metadata: {
					source,
					scope: "temporary",
					origin: "top-level",
					baseDir,
				},
			};
		});
	}

	private getExtensionSourceLabel(extensionPath: string): string {
		if (extensionPath.startsWith("<")) {
			return `extension:${extensionPath.replace(/[<>]/g, "")}`;
		}
		const base = basename(extensionPath);
		const name = base.replace(/\.(ts|js)$/, "");
		return `extension:${name}`;
	}

	private _applyExtensionBindings(runner: ExtensionRunner): void {
		runner.setUIContext(this._extensionUIContext, this._extensionMode);
		runner.bindCommandContext(this._extensionCommandContextActions);

		this._extensionErrorUnsubscriber?.();
		this._extensionErrorUnsubscriber = this._extensionErrorListener
			? runner.onError(this._extensionErrorListener)
			: undefined;
	}

	private _refreshCurrentModelFromRegistry(): void {
		const currentModel = this.model;
		if (!currentModel) {
			return;
		}

		const refreshedModel = this._modelRuntime.getModel(currentModel.provider, currentModel.id);
		if (!refreshedModel || refreshedModel === currentModel) {
			return;
		}

		this.agent.state.model = refreshedModel;
	}

	private _bindExtensionCore(runner: ExtensionRunner): void {
		const getCommands = (): SlashCommandInfo[] => {
			const extensionCommands: SlashCommandInfo[] = runner.getRegisteredCommands().map((command) => ({
				name: command.invocationName,
				description: command.description,
				source: "extension",
				sourceInfo: command.sourceInfo,
			}));

			const templates: SlashCommandInfo[] = this.promptTemplates.map((template) => ({
				name: template.name,
				description: template.description,
				source: "prompt",
				sourceInfo: template.sourceInfo,
			}));

			const skills: SlashCommandInfo[] = this._resourceLoader.getSkills().skills.map((skill) => ({
				name: `skill:${skill.name}`,
				description: skill.description,
				source: "skill",
				sourceInfo: skill.sourceInfo,
			}));

			return [...extensionCommands, ...templates, ...skills];
		};

		runner.bindCore(
			{
				sendMessage: (message, options) => {
					this.sendCustomMessage(message, options).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				sendSystemMessage: (content) => {
					this.sendSystemMessage(content).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_system_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				sendUserMessage: (content, options) => {
					this.sendUserMessage(content, options).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_user_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				appendEntry: (customType, data) => {
					const entryId = this.sessionManager.appendCustomEntry(customType, data);
					const entry = this.sessionManager.getEntry(entryId);
					if (entry) {
						this._emit({ type: "entry_appended", entry });
					}
				},
				setSessionName: (name) => {
					this.setSessionName(name);
				},
				getSessionName: () => {
					return this.sessionManager.getSessionName();
				},
				setLabel: (entryId, label) => {
					this.sessionManager.appendLabelChange(entryId, label);
				},
				getActiveTools: () => this.getActiveToolNames(),
				getAllTools: () => this.getAllTools(),
				setActiveTools: (toolNames) => this.setActiveToolsByName(toolNames),
				getSettings: () => {
					const settings = this.settingsManager.getSettings();
					// `LINGCODE_CODEMODE=on|only` is captured on the session at creation, so the
					// effective presentation cannot flip when the process env changes later. The merge
					// is here (the settings manager stays file-backed) and only touches codemode.mode.
					const mode = codemodeModeOverride(this._codemodeOverride);
					if (mode !== undefined) {
						settings.codemode = { ...settings.codemode, mode };
					}
					return settings;
				},
				refreshTools: () => this._refreshToolRegistry(),
				getCommands,
				setModel: async (model) => {
					if (!this._modelRuntime.hasConfiguredAuth(model.provider)) return false;
					await this.setModel(model);
					return true;
				},
				getThinkingLevel: () => this.thinkingLevel,
				setThinkingLevel: (level) => this.setThinkingLevel(level),
			},
			{
				// 扩展面 live cwd:与 Bash/`!` 的当前目录一致,自定义工具可用它对齐内置工具的
				// 相对路径解析基准;`ctx.cwd` 保持会话/项目目录语义不变。
				getShellCwd: () => this.shellCwd,
				getModel: () => this.model,
				getScopedModels: () => this._scopedModels,
				isIdle: () => this.isIdle,
				isProjectTrusted: () => this.settingsManager.isProjectTrusted(),
				getSignal: () => this.agent.signal,
				abort: () => {
					if (this._extensionAbortHandler) {
						this._extensionAbortHandler();
						return;
					}
					void this.abort();
				},
				hasPendingMessages: () => this.pendingMessageCount > 0,
				shutdown: () => {
					this._extensionShutdownHandler?.();
				},
				getContextUsage: () => this.getContextUsage(),
				compact: (options) => {
					void (async () => {
						try {
							const result = await this.compact(options?.customInstructions);
							options?.onComplete?.(result);
						} catch (error) {
							const err = error instanceof Error ? error : new Error(String(error));
							options?.onError?.(err);
						}
					})();
				},
				getSystemPrompt: () => this.systemPrompt,
				getSystemPromptOptions: () => this._baseSystemPromptOptions,
				executeTool: (name, args, options) => this._executeNestedTool(name, args, options),
				getCallableTools: () => this._getCallableTools(),
			},
			{
				registerProvider: (name, config) => {
					this._modelRuntime.registerProvider(name, config);
					this._refreshCurrentModelFromRegistry();
				},
				registerNativeProvider: (provider) => {
					this._modelRuntime.registerNativeProvider(provider);
					this._refreshCurrentModelFromRegistry();
				},
				unregisterProvider: (name) => {
					this._modelRuntime.unregisterProvider(name);
					this._refreshCurrentModelFromRegistry();
				},
			},
		);
	}

	private _refreshToolRegistry(options?: { activeToolNames?: string[]; includeAllExtensionTools?: boolean }): void {
		const previousRegistryNames = new Set(this._toolRegistry.keys());
		const previousActiveToolNames = this.getActiveToolNames();
		const allowedToolNames = this._allowedToolNames;
		const excludedToolNames = this._excludedToolNames;
		const isAllowedTool = (name: string): boolean =>
			(!allowedToolNames || allowedToolNames(name)) && !excludedToolNames?.(name);

		const registeredTools = this._extensionRunner.getAllRegisteredTools();
		const allCustomTools = [
			...registeredTools,
			...this._customTools.map((definition) => ({
				definition,
				sourceInfo: createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }),
			})),
		].filter((tool) => isAllowedTool(tool.definition.name));
		const definitionRegistry = new Map<string, ToolDefinitionEntry>(
			Array.from(this._baseToolDefinitions.entries())
				.filter(([name]) => isAllowedTool(name))
				.map(([name, definition]) => [
					name,
					{
						definition,
						sourceInfo: createSyntheticSourceInfo(`<builtin:${name}>`, { source: "builtin" }),
					},
				]),
		);
		for (const tool of allCustomTools) {
			definitionRegistry.set(tool.definition.name, {
				definition: tool.definition,
				sourceInfo: tool.sourceInfo,
			});
		}
		this._toolDefinitions = definitionRegistry;
		this._toolPromptSnippets = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const snippet = this._normalizePromptSnippet(definition.promptSnippet);
					return snippet ? ([definition.name, snippet] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string] => entry !== undefined),
		);
		this._toolPromptGuidelines = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const guidelines = this._normalizePromptGuidelines(definition.promptGuidelines);
					return guidelines.length > 0 ? ([definition.name, guidelines] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string[]] => entry !== undefined),
		);
		const runner = this._extensionRunner;
		const wrappedExtensionTools = wrapRegisteredTools(allCustomTools, runner);
		const wrappedBuiltInTools = wrapRegisteredTools(
			Array.from(this._baseToolDefinitions.values())
				.filter((definition) => isAllowedTool(definition.name))
				.map((definition) => ({
					definition,
					sourceInfo: createSyntheticSourceInfo(`<builtin:${definition.name}>`, { source: "builtin" }),
				})),
			runner,
		);

		const toolRegistry = new Map(wrappedBuiltInTools.map((tool) => [tool.name, tool]));
		for (const tool of wrappedExtensionTools as AgentTool[]) {
			toolRegistry.set(tool.name, tool);
		}
		this._toolRegistry = toolRegistry;
		// Extension tools that opt out of the default active set: `defaultActive: false`, or a
		// non-`direct`/`model-only` exposure (codemode/deferred/hidden tools stay callable or
		// registered without being declared). `--tools`, `defaultTools`, and `setActiveTools()` still
		// activate one by name.
		const defaultInactiveToolNames = new Set(
			allCustomTools
				.filter((tool) => {
					const { defaultActive, exposure } = tool.definition;
					if (defaultActive !== undefined) return defaultActive === false;
					return exposure !== undefined && exposure !== "direct" && exposure !== "model-only";
				})
				.map((tool) => tool.definition.name),
		);

		// Requested names are matched case-insensitively onto the registry's canonical names
		// (`--tools read` and `defaultTools: ["bash"]` must reach `Read`/`Bash`); nested
		// `ctx.executeTool()` calls use the same lookup.
		this._toolNameLookup = new Map(Array.from(this._toolRegistry.keys(), (name) => [name.toLowerCase(), name]));
		const resolveToolName = (name: string): string | undefined =>
			this._toolRegistry.has(name) ? name : this._toolNameLookup.get(name.toLowerCase());

		const resolvedToolNames = (options?.activeToolNames ? [...options.activeToolNames] : [...previousActiveToolNames])
			.map((name) => resolveToolName(name))
			.filter((name): name is string => name !== undefined);
		const nextActiveToolNames = resolvedToolNames.filter((name) => isAllowedTool(name));

		if (allowedToolNames) {
			// The explicit name already resolved to one tool (exact case wins); the registry scan
			// only adds pattern matches. Without the `claimed` guard, `--tools read` would also
			// activate a built-in `Read` when a case-variant tool exists.
			const claimed = new Set(resolvedToolNames.map((name) => name.toLowerCase()));
			for (const toolName of this._toolRegistry.keys()) {
				if (!allowedToolNames(toolName)) continue;
				if (claimed.has(toolName.toLowerCase())) continue;
				nextActiveToolNames.push(toolName);
			}
		} else if (options?.includeAllExtensionTools) {
			for (const tool of wrappedExtensionTools) {
				if (defaultInactiveToolNames.has(tool.name)) continue;
				nextActiveToolNames.push(tool.name);
			}
		} else if (!options?.activeToolNames) {
			for (const toolName of this._toolRegistry.keys()) {
				if (!previousRegistryNames.has(toolName) && !defaultInactiveToolNames.has(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		}

		this.setActiveToolsByName([...new Set(nextActiveToolNames)]);
	}

	private _buildRuntime(options: {
		activeToolNames?: string[];
		flagValues?: Map<string, boolean | string>;
		includeAllExtensionTools?: boolean;
	}): void {
		const autoResizeImages = this.settingsManager.getImageAutoResize();
		const shellCommandPrefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const baseToolDefinitions = this._baseToolsOverride
			? Object.fromEntries(
					Object.entries(this._baseToolsOverride).map(([name, tool]) => [
						name,
						createToolDefinitionFromAgentTool(tool),
					]),
				)
			: createAllToolDefinitions(this._cwd, {
					read: { autoResizeImages },
					bash: {
						commandPrefix: shellCommandPrefix,
						shellPath,
						// Persisted bash output (over the byte cap) goes to this session's
						// spill directory, so it is still readable after the process exits
						// and a resumed session does not follow a dead path.
						spillTarget: this._spillTarget(),
					},
					// 会话级 shell cwd 下发给所有按 cwd 解析相对路径的工具:
					// Bash 里 `cd` 之后 Read/Write/Edit/grep/find/ls 的相对路径落在同一个目录,不会出现
					// "shell 在 sub、文件工具却在会话根"的静默错位;reload 重建工具面后状态也不丢。
					cwdState: this._shellCwd,
				});

		this._baseToolDefinitions = new Map(
			Object.entries(baseToolDefinitions).map(([name, tool]) => [name, tool as ToolDefinition]),
		);

		const extensionsResult = this._resourceLoader.getExtensions();
		if (options.flagValues) {
			for (const [name, value] of options.flagValues) {
				extensionsResult.runtime.flagValues.set(name, value);
			}
		}

		this._extensionRunner = new ExtensionRunner(
			extensionsResult.extensions,
			extensionsResult.runtime,
			this._cwd,
			this.sessionManager,
			new ModelRegistry(this._modelRuntime),
		);
		if (this._extensionRunnerRef) {
			this._extensionRunnerRef.current = this._extensionRunner;
		}
		this._bindExtensionCore(this._extensionRunner);
		this._applyExtensionBindings(this._extensionRunner);
		this._installOutputAnomalyHook();

		const defaultActiveToolNames = this._baseToolsOverride
			? Object.keys(this._baseToolsOverride)
			: [...DEFAULT_ACTIVE_TOOL_NAMES];
		const baseActiveToolNames = options.activeToolNames ?? defaultActiveToolNames;
		this._refreshToolRegistry({
			activeToolNames: baseActiveToolNames,
			includeAllExtensionTools: options.includeAllExtensionTools,
		});
	}

	async reload(options?: { beforeSessionStart?: () => void | Promise<void> }): Promise<void> {
		const oldRunner = this._extensionRunner;
		const previousFlagValues = oldRunner.getFlagValues();
		await emitSessionShutdownEvent(oldRunner, { type: "session_shutdown", reason: "reload" });
		oldRunner.invalidate();
		const getDefaultTools = (): string[] =>
			this._usesDefaultTools
				? applyToolModifiers(
						this.settingsManager.getDefaultTools() ?? DEFAULT_ACTIVE_TOOL_NAMES,
						this._defaultToolModifiers,
					)
				: [];
		const previousDefaultTools = new Set(getDefaultTools());
		await this.settingsManager.reload();
		this.syncQueueModesFromSettings();
		resetApiProviders();
		await this._resourceLoader.reload();
		// Activate tools newly added to defaultTools. Removed ones stay active, and tools disabled
		// during the session stay disabled unless the setting newly adds them (上游 db6cc71dc,#10245)。
		const addedDefaultTools = getDefaultTools().filter((name) => !previousDefaultTools.has(name));
		this._buildRuntime({
			activeToolNames: [...this.getActiveToolNames(), ...addedDefaultTools],
			flagValues: previousFlagValues,
			includeAllExtensionTools: true,
		});

		const hasBindings =
			this._extensionUIContext ||
			this._extensionCommandContextActions ||
			this._extensionShutdownHandler ||
			this._extensionErrorListener;
		if (hasBindings) {
			await options?.beforeSessionStart?.();
			await this._extensionRunner.emit({ type: "session_start", reason: "reload" });
			await this.extendResourcesFromExtensions("reload");
		}
	}

	// =========================================================================
	// Auto-Retry
	// =========================================================================

	/**
	 * Check if an error is retryable (overloaded, rate limit, server errors).
	 * Context overflow errors are NOT retryable (handled by compaction instead).
	 */
	private _isRetryableError(message: AssistantMessage): boolean {
		// Context overflow is handled by compaction, not retry.
		if (isContextOverflow(message, this.model?.contextWindow ?? 0)) return false;
		return isRetryableAssistantError(message);
	}

	/**
	 * Retry policy + callbacks shared by compaction and branch-summary summarization calls.
	 * Uses the same `settings.retry` budget/backoff as agent-turn retries so a single transient
	 * stream drop no longer fails the whole operation. `source` carries the context
	 * the TUI needs to render the retry and recreate the underlying indicator.
	 */
	private _summarizationRetryCallbacks(
		source:
			| { source: "branchSummary" }
			| { source: "compaction"; reason: "manual" | "threshold" | "overflow" | "output-floor" },
	): RetryCallbacks {
		return {
			onRetryScheduled: (attempt, maxAttempts, delayMs, errorMessage) => {
				this._emit({
					type: "summarization_retry_scheduled",
					attempt,
					maxAttempts,
					delayMs,
					errorMessage,
				});
			},
			onRetryAttemptStart: () => {
				this._emit({
					type: "summarization_retry_attempt_start",
					...source,
				});
			},
			onRetryFinished: () => {
				this._emit({ type: "summarization_retry_finished" });
			},
		};
	}

	/** Close out a pending retry so the UI does not keep showing a retry that will not run. */
	private _finishCancelledRetry(): void {
		if (this._retryAttempt === 0) return;
		const attempt = this._retryAttempt;
		this._retryAttempt = 0;
		this._emit({
			type: "auto_retry_end",
			success: false,
			attempt,
			finalError: "Retry cancelled",
		});
	}

	/**
	 * Prepare a retryable error for continuation with exponential backoff.
	 * @returns true if the caller should continue the agent, false otherwise
	 */
	private async _prepareRetry(message: AssistantMessage): Promise<boolean> {
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled) {
			return false;
		}

		this._retryAttempt++;

		if (this._retryAttempt > settings.maxRetries) {
			// Preserve the completed attempt count so post-run handling can emit the final failure.
			this._retryAttempt--;
			return false;
		}

		const delayMs = settings.baseDelayMs * 2 ** (this._retryAttempt - 1);

		this._emit({
			type: "auto_retry_start",
			attempt: this._retryAttempt,
			maxAttempts: settings.maxRetries,
			delayMs,
			errorMessage: message.errorMessage || "Unknown error",
		});

		// Keep the failed attempt in raw history while durably omitting it from
		// the model projection (pi parity), so later compaction runs and rebuilds
		// cannot resurrect it into provider context.
		if (!this._omitRecoveryAttempt(message)) {
			// Defensive: unpersisted message — strip from state only (pre-projection
			// behavior), keeping agent.continue() continuable.
			const messages = this.agent.state.messages;
			if (messages.length > 0 && messages[messages.length - 1].role === "assistant") {
				this.agent.state.messages = messages.slice(0, -1);
			}
		}

		// Wait with exponential backoff (abortable)
		this._retryAbortController = new AbortController();
		try {
			await sleep(delayMs, this._retryAbortController.signal);
		} catch {
			// Aborted during sleep - emit end event so UI can clean up
			this._finishCancelledRetry();
			return false;
		} finally {
			this._retryAbortController = undefined;
		}

		return true;
	}

	/**
	 * Cancel in-progress retry.
	 */
	abortRetry(): void {
		this._retryAbortController?.abort();
	}

	/** Whether auto-retry is currently in progress */
	get isRetrying(): boolean {
		return this._retryAbortController !== undefined;
	}

	/** Whether auto-retry is enabled */
	get autoRetryEnabled(): boolean {
		return this.settingsManager.getRetryEnabled();
	}

	/**
	 * Toggle auto-retry setting.
	 */
	setAutoRetryEnabled(enabled: boolean): void {
		this.settingsManager.setRetryEnabled(enabled);
	}

	// =========================================================================
	// Bash Execution
	// =========================================================================

	/**
	 * Execute a bash command.
	 * Adds result to agent context and session.
	 * @param command The bash command to execute
	 * @param onChunk Optional streaming callback for output
	 * @param options.excludeFromContext If true, command output won't be sent to LLM (!! prefix)
	 * @param options.id Optional identifier included in bash execution update events
	 * @param options.operations Custom BashOperations for remote execution
	 */
	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: { excludeFromContext?: boolean; id?: string; operations?: BashOperations },
	): Promise<BashResult> {
		const abortController = new AbortController();
		this._bashAbortControllers.add(abortController);

		// Apply command prefix if configured (e.g., "shopt -s expand_aliases" for alias support)
		const prefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const resolvedCommand = prefix ? `${prefix}\n${command}` : command;

		// 共用会话级 shell cwd:`!` 在模型 Bash 的当前目录执行,`cd` 也写回同一份。
		this._shellCwd.ensureUsable();
		const baseOperations = options?.operations ?? createLocalBashOperations({ shellPath });
		let cwdAfter: string | undefined;
		const operations: BashOperations = {
			exec: async (execCommand, cwd, execOptions) => {
				const result = await baseOperations.exec(execCommand, cwd, execOptions);
				cwdAfter = result.cwdAfter;
				return result;
			},
		};

		try {
			const result = await executeBashWithOperations(resolvedCommand, this._shellCwd.get(), operations, {
				onChunk: (delta) => {
					onChunk?.(delta);
					this._emit({ type: "bash_execution_update", id: options?.id, delta });
				},
				signal: abortController.signal,
				// `!` commands spill like the Bash tool does, to the same place.
				spillTarget: this._spillTarget(),
			});

			// 越界时同样拉回并记录提示(与模型侧 Bash 同一规则,用户可见)。
			const resetNote = this._shellCwd.sync(cwdAfter);
			if (resetNote) {
				result.output = result.output ? `${result.output.trimEnd()}\n${resetNote}` : resetNote;
			}

			this.recordBashResult(command, result, options);
			return result;
		} finally {
			this._bashAbortControllers.delete(abortController);
		}
	}

	/**
	 * Record a bash execution result in session history.
	 * Used by executeBash and by extensions that handle bash execution themselves.
	 */
	recordBashResult(command: string, result: BashResult, options?: { excludeFromContext?: boolean }): void {
		const bashMessage: BashExecutionMessage = {
			role: "bashExecution",
			command,
			output: result.output,
			exitCode: result.exitCode,
			cancelled: result.cancelled,
			truncated: result.truncated,
			fullOutputPath: result.fullOutputPath,
			timestamp: Date.now(),
			excludeFromContext: options?.excludeFromContext,
		};

		// If agent is streaming, defer adding to avoid breaking tool_use/tool_result ordering
		if (this.isStreaming) {
			// Queue for later - will be flushed on agent_end
			this._pendingBashMessages.push(bashMessage);
		} else {
			// Add to agent state immediately
			this.agent.state.messages.push(bashMessage);

			// Save to session
			this.sessionManager.appendMessage(bashMessage);
		}
	}

	/**
	 * Cancel running bash command.
	 */
	abortBash(): void {
		for (const abortController of [...this._bashAbortControllers]) {
			abortController.abort();
		}
	}

	/** Whether a bash command is currently running */
	get isBashRunning(): boolean {
		return this._bashAbortControllers.size > 0;
	}

	/** Whether there are pending bash messages waiting to be flushed */
	get hasPendingBashMessages(): boolean {
		return this._pendingBashMessages.length > 0;
	}

	/**
	 * Flush pending bash messages to agent state and session.
	 * Called after agent turn completes to maintain proper message ordering.
	 */
	private _flushPendingBashMessages(): void {
		if (this._pendingBashMessages.length === 0) return;

		for (const bashMessage of this._pendingBashMessages) {
			// Add to agent state
			this.agent.state.messages.push(bashMessage);

			// Save to session
			this.sessionManager.appendMessage(bashMessage);
		}

		this._pendingBashMessages = [];
	}

	// =========================================================================
	// Session Management
	// =========================================================================

	/**
	 * Set a display name for the current session.
	 */
	setSessionName(name: string): void {
		this.sessionManager.appendSessionInfo(name);
		const event = { type: "session_info_changed", name: this.sessionManager.getSessionName() } as const;
		this._emit(event);
		void this._extensionRunner.emit(event);
	}

	// =========================================================================
	// Tree Navigation
	// =========================================================================

	/**
	 * Navigate to a different node in the session tree.
	 * Unlike fork() which creates a new session file, this stays in the same file.
	 *
	 * @param targetId The entry ID to navigate to
	 * @param options.summarize Whether user wants to summarize abandoned branch
	 * @param options.customInstructions Custom instructions for summarizer
	 * @param options.replaceInstructions If true, customInstructions replaces the default prompt
	 * @param options.label Label to attach to the branch summary entry
	 * @returns Result with editorText (if user message) and cancelled status
	 */
	async navigateTree(
		targetId: string,
		options: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string } = {},
	): Promise<{ editorText?: string; cancelled: boolean; aborted?: boolean; summaryEntry?: BranchSummaryEntry }> {
		if (this.isStreaming) {
			throw new Error("Wait for the current response to finish before navigating the session tree.");
		}
		if (this.isCompacting) {
			throw new Error(
				"Wait for the current compaction or tree navigation to finish before navigating the session tree.",
			);
		}

		const oldLeafId = this.sessionManager.getLeafId();

		// No-op if already at target
		if (targetId === oldLeafId) {
			return { cancelled: false };
		}

		// Model required for summarization
		if (options.summarize && !this.model) {
			throw new Error("No model available for summarization");
		}

		const targetEntry = this.sessionManager.getEntry(targetId);
		if (!targetEntry) {
			throw new Error(`Entry ${targetId} not found`);
		}

		// Collect entries to summarize (from old leaf to common ancestor)
		const { entries: entriesToSummarize, commonAncestorId } = collectEntriesForBranchSummary(
			this.sessionManager,
			oldLeafId,
			targetId,
		);

		// Prepare event data - mutable so extensions can override
		let customInstructions = options.customInstructions;
		let replaceInstructions = options.replaceInstructions;
		let label = options.label;

		const preparation: TreePreparation = {
			targetId,
			oldLeafId,
			commonAncestorId,
			entriesToSummarize,
			userWantsSummary: options.summarize ?? false,
			customInstructions,
			replaceInstructions,
			label,
		};

		// Set up abort controller for summarization
		this._branchSummaryAbortController = new AbortController();

		try {
			let extensionSummary: { summary: string; details?: unknown; usage?: Usage } | undefined;
			let fromExtension = false;

			// Emit session_before_tree event
			if (this._extensionRunner.hasHandlers("session_before_tree")) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_tree",
					preparation,
					signal: this._branchSummaryAbortController.signal,
				})) as SessionBeforeTreeResult | undefined;

				if (result?.cancel) {
					return { cancelled: true };
				}

				if (result?.summary && options.summarize) {
					extensionSummary = result.summary;
					fromExtension = true;
				}

				// Allow extensions to override instructions and label
				if (result?.customInstructions !== undefined) {
					customInstructions = result.customInstructions;
				}
				if (result?.replaceInstructions !== undefined) {
					replaceInstructions = result.replaceInstructions;
				}
				if (result?.label !== undefined) {
					label = result.label;
				}
			}

			// Run default summarizer if needed
			let summaryText: string | undefined;
			let summaryDetails: unknown;
			let summaryUsage: Usage | undefined;
			if (options.summarize && entriesToSummarize.length > 0 && !extensionSummary) {
				const model = this.model!;
				const { model: requestModel, apiKey, headers, env } = await this._getSummarizationRequestAuth(model);
				const branchSummarySettings = this.settingsManager.getBranchSummarySettings();
				const result = await generateBranchSummary(entriesToSummarize, {
					model: requestModel,
					apiKey,
					headers,
					env,
					signal: this._branchSummaryAbortController.signal,
					customInstructions,
					replaceInstructions,
					reserveTokens: branchSummarySettings.reserveTokens,
					streamFn: this.agent.streamFunction,
					retry: this.settingsManager.getRetrySettings(),
					callbacks: this._summarizationRetryCallbacks({ source: "branchSummary" }),
				});
				if (result.aborted) {
					return { cancelled: true, aborted: true };
				}
				if (result.error) {
					throw new Error(result.error);
				}
				summaryText = result.summary;
				summaryUsage = result.usage;
			} else if (extensionSummary) {
				summaryText = extensionSummary.summary;
				summaryDetails = extensionSummary.details;
				summaryUsage = extensionSummary.usage;
			}

			// Determine the new leaf position based on target type
			let newLeafId: string | null;
			let editorText: string | undefined;

			if (targetEntry.type === "message" && targetEntry.message.role === "user") {
				// User message: leaf = parent (null if root), text goes to editor
				newLeafId = targetEntry.parentId;
				editorText = contentText(targetEntry.message.content, "");
			} else if (targetEntry.type === "custom_message") {
				// Custom message: leaf = parent (null if root), text goes to editor
				newLeafId = targetEntry.parentId;
				editorText = contentText(targetEntry.content, "");
			} else {
				// Non-user message: leaf = selected node
				newLeafId = targetId;
			}

			// Switch leaf (with or without summary)
			// Summary is attached at the navigation target position (newLeafId), not the old branch
			let summaryEntry: BranchSummaryEntry | undefined;
			if (summaryText) {
				// Create summary at target position (can be null for root)
				const summaryId = this.sessionManager.branchWithSummary(
					newLeafId,
					summaryText,
					summaryDetails,
					fromExtension,
					summaryUsage,
				);
				summaryEntry = this.sessionManager.getEntry(summaryId) as BranchSummaryEntry;

				// Attach label to the summary entry
				if (label) {
					this.sessionManager.appendLabelChange(summaryId, label);
				}
			} else if (newLeafId === null) {
				// No summary, navigating to root - reset leaf
				this.sessionManager.resetLeaf();
			} else {
				// No summary, navigating to non-root
				this.sessionManager.branch(newLeafId);
			}

			// Attach label to target entry when not summarizing (no summary entry to label)
			if (label && !summaryText) {
				this.sessionManager.appendLabelChange(targetId, label);
			}

			// Update agent state
			const sessionContext = this.sessionManager.buildSessionContext();
			this.agent.state.messages = sessionContext.messages;

			// Emit session_tree event
			await this._extensionRunner.emit({
				type: "session_tree",
				newLeafId: this.sessionManager.getLeafId(),
				oldLeafId,
				summaryEntry,
				fromExtension: summaryText ? fromExtension : undefined,
			});

			// Emit to custom tools

			return { editorText, cancelled: false, summaryEntry };
		} finally {
			this._branchSummaryAbortController = undefined;
			this._resolveIdleWaitIfIdle();
		}
	}

	/**
	 * Get all user messages from session for fork selector.
	 */
	getUserMessagesForForking(): Array<{ entryId: string; text: string }> {
		const entries = this.sessionManager.getEntries();
		const result: Array<{ entryId: string; text: string }> = [];

		for (const entry of entries) {
			if (entry.type !== "message") continue;
			if (entry.message.role !== "user") continue;

			const text = contentText(entry.message.content, "");
			if (text) {
				result.push({ entryId: entry.id, text });
			}
		}

		return result;
	}

	/**
	 * Get session statistics. Aggregates over ALL session entries (including
	 * history that was compacted away), so token/cost totals reflect what was
	 * actually billed across the session.
	 */
	getSessionStats(): SessionStats {
		// Shared with the interactive footer (see `usage-totals.ts::scanSessionUsage`) so `/stats`
		// and the footer chips cannot drift apart.
		const scan = scanSessionUsage(this.sessionManager.getEntries());

		const totals = scan.usageTotals;
		return {
			sessionFile: this.sessionFile,
			sessionId: this.sessionId,
			userMessages: scan.userMessages,
			assistantMessages: scan.assistantMessages,
			toolCalls: scan.toolCalls,
			toolResults: scan.toolResults,
			totalMessages: scan.totalMessages,
			tokens: {
				input: totals.input,
				output: totals.output,
				cacheRead: totals.cacheRead,
				cacheWrite: totals.cacheWrite,
				total: totals.input + totals.output + totals.cacheRead + totals.cacheWrite,
			},
			cost: totals.cost,
			contextUsage: this.getContextUsage(),
		};
	}

	getContextUsage(): ContextUsage | undefined {
		const model = this.model;
		if (!model) return undefined;

		const contextWindow = model.contextWindow ?? 0;
		if (contextWindow <= 0) return undefined;

		// After compaction, the last assistant usage reflects pre-compaction context size.
		// We can only trust usage from an assistant that responded after the latest compaction.
		// If no such assistant exists, context token count is unknown until the next LLM response.
		const branchEntries = this.sessionManager.getBranch();
		const latestCompaction = getLatestCompactionEntry(branchEntries);
		let hasPostCompactionUsage = latestCompaction === null;
		if (latestCompaction) {
			// Check if there's a valid assistant usage after the compaction boundary
			const compactionIndex = branchEntries.lastIndexOf(latestCompaction);
			for (let i = branchEntries.length - 1; i > compactionIndex; i--) {
				const entry = branchEntries[i];
				if (entry.type === "message" && entry.message.role === "assistant") {
					const assistant = entry.message;
					if (assistant.stopReason !== "aborted" && assistant.stopReason !== "error") {
						if (calculateContextTokens(assistant.usage) > 0) {
							hasPostCompactionUsage = true;
							break;
						}
					}
				}
			}
		}
		const tokens = hasPostCompactionUsage ? estimateContextTokens(this.messages).tokens : null;

		// Compaction policy, so the pressure that explains a clamped answer is
		// visible without reading settings.json: `limitTokens` is the threshold the
		// context is measured against, and `outputBudget` goes through the same clamp
		// the request path uses (an estimate, which is how the clamp itself decides).
		const compaction = this._compactionSettings(model);
		const limitTokens = compaction.limitTokens;
		const outputBudget = tokens === null ? null : clampMaxTokensToWindow(contextWindow, tokens, model.maxTokens);

		return {
			tokens,
			contextWindow,
			percent: tokens === null ? null : (tokens / contextWindow) * 100,
			limitTokens,
			limitPercent: tokens === null || limitTokens <= 0 ? null : (tokens / limitTokens) * 100,
			reserveTokens: compaction.reserveTokens,
			reserveSource: compaction.reserveSource,
			reserveClamped: compaction.reserveClamped,
			outputBudget,
			outputClamped: outputBudget !== null && outputBudget < model.maxTokens,
		};
	}

	/**
	 * Export session to HTML.
	 * @param outputPath Optional output path (defaults to session directory)
	 * @param options Optional export presentation settings
	 * @returns Path to exported file
	 */
	async exportToHtml(outputPath?: string, options: { themeName?: string } = {}): Promise<string> {
		const themeName = [options.themeName, this.settingsManager.getTheme()].find(
			(candidate) => candidate !== undefined && getThemeByName(candidate) !== undefined,
		);

		// Create tool renderer if we have an extension runner (for custom tool HTML rendering)
		const toolRenderer: ToolHtmlRenderer = createToolHtmlRenderer({
			getToolDefinition: (name) => this.getToolDefinition(name),
			theme,
			cwd: this.sessionManager.getCwd(),
		});

		return await exportSessionToHtml(this.sessionManager, this.state, {
			outputPath,
			themeName,
			toolRenderer,
		});
	}

	/**
	 * Export the current session branch to a JSONL file.
	 * Writes the session header followed by all entries on the current branch path.
	 * @param outputPath Target file path. If omitted, generates a timestamped file in cwd.
	 * @returns The resolved output file path.
	 */
	exportToJsonl(outputPath?: string): string {
		const filePath = resolvePath(
			outputPath ?? `session-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`,
			process.cwd(),
		);
		const dir = dirname(filePath);
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}

		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: this.sessionManager.getSessionId(),
			timestamp: new Date().toISOString(),
			cwd: this.sessionManager.getCwd(),
		};

		const branchEntries = this.sessionManager.getBranch();
		const lines = [JSON.stringify(header)];

		// Re-chain parentIds to form a linear sequence
		let prevId: string | null = null;
		for (const entry of branchEntries) {
			const linear = { ...entry, parentId: prevId };
			lines.push(JSON.stringify(linear));
			prevId = entry.id;
		}

		writeFileSync(filePath, `${lines.join("\n")}\n`);
		return filePath;
	}

	// =========================================================================
	// Utilities
	// =========================================================================

	/**
	 * Get text content of last assistant message.
	 * Useful for /copy command.
	 * @returns Text content, or undefined if no assistant message exists
	 */
	getLastAssistantText(): string | undefined {
		const lastAssistant = this.messages
			.slice()
			.reverse()
			.find((m) => {
				if (m.role !== "assistant") return false;
				const msg = m as AssistantMessage;
				// Skip aborted messages with no content
				if (msg.stopReason === "aborted" && msg.content.length === 0) return false;
				return true;
			});

		if (!lastAssistant) return undefined;

		let text = "";
		for (const content of (lastAssistant as AssistantMessage).content) {
			if (content.type === "text") {
				text += content.text;
			}
		}

		return text.trim() || undefined;
	}

	// =========================================================================
	// Extension System
	// =========================================================================

	createReplacedSessionContext(): ReplacedSessionContext {
		const context = Object.defineProperties(
			{},
			Object.getOwnPropertyDescriptors(this._extensionRunner.createCommandContext()),
		) as ReplacedSessionContext;
		context.sendMessage = (message, options) => this.sendCustomMessage(message, options);
		context.sendUserMessage = (content, options) => this.sendUserMessage(content, options);
		return context;
	}

	/**
	 * Check if extensions have handlers for a specific event type.
	 */
	hasExtensionHandlers(eventType: string): boolean {
		return this._extensionRunner.hasHandlers(eventType);
	}

	/**
	 * Get the extension runner (for setting UI context and error handlers).
	 */
	get extensionRunner(): ExtensionRunner {
		return this._extensionRunner;
	}
}
