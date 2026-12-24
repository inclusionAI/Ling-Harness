/**
 * Agent loop that works with AgentMessage throughout.
 * Transforms to Message[] only at the LLM call boundary.
 */

import {
	type AssistantMessage,
	type AssistantMessageEvent,
	type Context,
	EventStream,
	estimateCharsTokens,
	type ToolResultMessage,
	validateToolArguments,
} from "@earendil-works/pi-ai";
import { getDefaultStreamFn } from "./stream-fn.ts";
import type {
	AfterToolCallResult,
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	AgentToolCall,
	AgentToolResult,
	PrepareNextTurnContext,
	StreamFn,
} from "./types.ts";

export type AgentEventSink = (event: AgentEvent) => Promise<void> | void;

/**
 * Apply `afterToolCall` overrides to an executed result, field by field.
 *
 * This is the single definition of the merge contract: a provided field replaces the executed one,
 * omitted fields keep it, and replacing `content` without `structuredContent` drops the structured
 * content (a rewritten result may no longer match its schema). The agent loop and the session's
 * nested `ctx.executeTool()` path both merge here, so adding a result field cannot make the two
 * call paths disagree.
 */
export function mergeAfterToolCallResult<T>(
	result: AgentToolResult<T>,
	overrides: AfterToolCallResult,
): AgentToolResult<T> {
	return {
		...result,
		content: overrides.content ?? result.content,
		details: (overrides.details ?? result.details) as T,
		structuredContent:
			overrides.content !== undefined && overrides.structuredContent === undefined
				? undefined
				: (overrides.structuredContent ?? result.structuredContent),
		usage: overrides.usage ?? result.usage,
		terminate: overrides.terminate ?? result.terminate,
	};
}

/**
 * Start an agent loop with a new prompt message.
 * The prompt is added to the context and events are emitted for it.
 */
export function agentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	const stream = createAgentStream();

	void runAgentLoop(
		prompts,
		context,
		config,
		async (event) => {
			stream.push(event);
		},
		signal,
		streamFn,
	).then((messages) => {
		stream.end(messages);
	});

	return stream;
}

/**
 * Continue an agent loop from the current context without adding a new message.
 * Used for retries - context already has user message or tool results.
 *
 * **Important:** The last message in context must convert to a `user` or `toolResult` message
 * via `convertToLlm`. If it doesn't, the LLM provider will reject the request.
 * This cannot be validated here since `convertToLlm` is only called once per turn.
 */
export function agentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages[context.messages.length - 1].role === "assistant") {
		throw new Error("Cannot continue from message role: assistant");
	}

	const stream = createAgentStream();

	void runAgentLoopContinue(
		context,
		config,
		async (event) => {
			stream.push(event);
		},
		signal,
		streamFn,
	).then((messages) => {
		stream.end(messages);
	});

	return stream;
}

export async function runAgentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): Promise<AgentMessage[]> {
	const newMessages: AgentMessage[] = [...prompts];
	const currentContext: AgentContext = {
		...context,
		messages: [...context.messages, ...prompts],
	};

	// 携带本次 run 实际生效的 systemPrompt(context 快照即终值,extension 覆盖已在
	// AgentSession 层应用),让 --mode json 事件流可还原系统提示词(供轨迹重建类消费方使用)。
	await emit({ type: "agent_start", systemPrompt: context.systemPrompt });
	await emit({ type: "turn_start" });
	for (const prompt of prompts) {
		await emit({ type: "message_start", message: prompt });
		await emit({ type: "message_end", message: prompt });
	}

	await runLoop(currentContext, newMessages, config, signal, emit, streamFn ?? getDefaultStreamFn());
	return newMessages;
}

export async function runAgentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): Promise<AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages[context.messages.length - 1].role === "assistant") {
		throw new Error("Cannot continue from message role: assistant");
	}

	const newMessages: AgentMessage[] = [];
	const currentContext: AgentContext = { ...context };

	// 同 runAgentLoop:携带生效中的 systemPrompt。
	await emit({ type: "agent_start", systemPrompt: context.systemPrompt });
	await emit({ type: "turn_start" });

	await runLoop(currentContext, newMessages, config, signal, emit, streamFn ?? getDefaultStreamFn());
	return newMessages;
}

function createAgentStream(): EventStream<AgentEvent, AgentMessage[]> {
	return new EventStream<AgentEvent, AgentMessage[]>(
		(event: AgentEvent) => event.type === "agent_end",
		(event: AgentEvent) => (event.type === "agent_end" ? event.messages : []),
	);
}

/**
 * Main loop logic shared by agentLoop and agentLoopContinue.
 */
async function runLoop(
	initialContext: AgentContext,
	newMessages: AgentMessage[],
	initialConfig: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFunction: StreamFn,
): Promise<void> {
	let currentContext = initialContext;
	let config = initialConfig;
	let lastCompletedTurn: PrepareNextTurnContext | undefined;
	// Check for steering messages at start (user may have typed while waiting)
	let pendingMessages: AgentMessage[] = (await config.getSteeringMessages?.()) || [];

	// Outer loop: continues when queued follow-up messages arrive after agent would stop
	while (true) {
		let hasMoreToolCalls = true;

		// Inner loop: process tool calls and steering messages
		while (hasMoreToolCalls || pendingMessages.length > 0) {
			if (lastCompletedTurn) {
				const nextTurnSnapshot = await config.prepareNextTurn?.(lastCompletedTurn);
				if (nextTurnSnapshot) {
					currentContext = nextTurnSnapshot.context ?? currentContext;
					config = {
						...config,
						model: nextTurnSnapshot.model ?? config.model,
						reasoning:
							nextTurnSnapshot.thinkingLevel === undefined
								? config.reasoning
								: nextTurnSnapshot.thinkingLevel === "off"
									? undefined
									: nextTurnSnapshot.thinkingLevel,
					};
				}
				// Preparation can be long-running (for example, compaction). Pick up steering
				// queued while it ran. Only poll again if the earlier poll returned nothing;
				// otherwise one-at-a-time mode would deliver two messages in this turn.
				if (pendingMessages.length === 0) {
					pendingMessages = (await config.getSteeringMessages?.()) || [];
				}
				await emit({ type: "turn_start" });
			}

			// Process pending messages (inject before next assistant response)
			if (pendingMessages.length > 0) {
				for (const message of pendingMessages) {
					await emit({ type: "message_start", message });
					await emit({ type: "message_end", message });
					currentContext.messages.push(message);
					newMessages.push(message);
				}
				pendingMessages = [];
			}

			// Stream assistant response
			const message = await streamAssistantResponse(currentContext, config, signal, emit, streamFunction);
			newMessages.push(message);

			if (message.stopReason === "error" || message.stopReason === "aborted") {
				await emit({ type: "turn_end", message, toolResults: [] });
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}

			// Check for tool calls
			const toolCalls = message.content.filter((c) => c.type === "toolCall");

			const toolResults: ToolResultMessage[] = [];
			hasMoreToolCalls = false;
			if (toolCalls.length > 0) {
				// A "length" stop means the output was cut off by the token limit, so
				// every tool call in the message may carry truncated arguments. Fail
				// them all instead of executing potentially borked calls.
				const executedToolBatch =
					message.stopReason === "length"
						? await failToolCallsFromTruncatedMessage(toolCalls, emit)
						: await executeToolCalls(currentContext, message, config, signal, emit);
				toolResults.push(...executedToolBatch.messages);
				hasMoreToolCalls = !executedToolBatch.terminate;

				for (const result of toolResults) {
					currentContext.messages.push(result);
					newMessages.push(result);
				}
			}

			await emit({ type: "turn_end", message, toolResults });

			lastCompletedTurn = {
				message,
				toolResults,
				context: currentContext,
				newMessages,
			};

			if (await config.shouldStopAfterTurn?.(lastCompletedTurn)) {
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}

			pendingMessages = (await config.getSteeringMessages?.()) || [];
		}

		// Agent would stop here. Check for follow-up messages.
		const followUpMessages = (await config.getFollowUpMessages?.()) || [];
		if (followUpMessages.length > 0) {
			// Set as pending so inner loop processes them
			pendingMessages = followUpMessages;
			continue;
		}

		// No more messages, exit
		break;
	}

	await emit({ type: "agent_end", messages: newMessages });
}

/**
 * LingCode: entry point. When an output-anomaly guard is loaded, `config.onAssistantResponse` is set
 * and we run in buffer mode (streamAssistantResponseBuffered) so a discarded/retried response never
 * enters context/state/history. Otherwise the original streaming path is used unchanged.
 */
async function streamAssistantResponse(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFunction: StreamFn,
): Promise<AssistantMessage> {
	if (config.onAssistantResponse) {
		return streamAssistantResponseBuffered(context, config, signal, emit, streamFunction);
	}
	return streamAssistantResponseClassic(context, config, signal, emit, streamFunction);
}

/**
 * Stream an assistant response from the LLM.
 * This is where AgentMessage[] gets transformed to Message[] for the LLM.
 */
async function streamAssistantResponseClassic(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFunction: StreamFn,
): Promise<AssistantMessage> {
	// Apply context transform if configured (AgentMessage[] → AgentMessage[])
	let messages = context.messages;
	if (config.transformContext) {
		messages = await config.transformContext(messages, signal);
	}

	// Convert to LLM-compatible messages (AgentMessage[] → Message[])
	const llmMessages = await config.convertToLlm(messages);

	// Build LLM context
	const llmContext: Context = {
		systemPrompt: context.systemPrompt,
		messages: llmMessages,
		tools: context.tools,
	};

	// Resolve API key (important for expiring tokens)
	const resolvedApiKey =
		(config.getApiKey ? await config.getApiKey(config.model.provider) : undefined) || config.apiKey;

	const response = await streamFunction(config.model, llmContext, {
		...config,
		apiKey: resolvedApiKey,
		signal,
	});

	let partialMessage: AssistantMessage | null = null;
	let addedPartial = false;

	for await (const event of response) {
		switch (event.type) {
			case "start":
				partialMessage = event.partial;
				context.messages.push(partialMessage);
				addedPartial = true;
				await emit({ type: "message_start", message: { ...partialMessage } });
				break;

			case "text_start":
			case "text_delta":
			case "text_end":
			case "thinking_start":
			case "thinking_delta":
			case "thinking_end":
			case "toolcall_start":
			case "toolcall_delta":
			case "toolcall_end":
				if (partialMessage) {
					partialMessage = event.partial;
					context.messages[context.messages.length - 1] = partialMessage;
					await emit({
						type: "message_update",
						assistantMessageEvent: event,
						message: { ...partialMessage },
					});
				}
				break;

			case "done":
			case "error": {
				const finalMessage = await response.result();
				if (addedPartial) {
					context.messages[context.messages.length - 1] = finalMessage;
				} else {
					context.messages.push(finalMessage);
				}
				if (!addedPartial) {
					await emit({ type: "message_start", message: { ...finalMessage } });
				}
				await emit({ type: "message_end", message: finalMessage });
				return finalMessage;
			}
		}
	}

	const finalMessage = await response.result();
	if (addedPartial) {
		context.messages[context.messages.length - 1] = finalMessage;
	} else {
		context.messages.push(finalMessage);
		await emit({ type: "message_start", message: { ...finalMessage } });
	}
	await emit({ type: "message_end", message: finalMessage });
	return finalMessage;
}

/**
 * LingCode: drop `thinking` blocks from an assistant message, keeping `text` AND `toolCall` blocks
 * (non-mutating). Providers (notably Anthropic) reject `thinking` blocks that are not the most-recent
 * assistant turn, and this path's echoed assistant is followed by a `user` reminder, so thinking must
 * be stripped before it is sent back as history. `toolCall` blocks are preserved so a guided re-sample
 * for "has toolCall but massive repetition" still shows the model its prior (valid) tool calls alongside
 * the repetition-removal hint.
 */
function assistantTextOnly(msg: AssistantMessage): AssistantMessage {
	return { ...msg, content: msg.content.filter((b) => b.type !== "thinking") };
}

/**
 * LingCode: length-resume variant — KEEP the truncated assistant attempt IN FULL (incl. thinking),
 * so a re-sample forwards the truncated thinking and the model can "pick up mid-thought" instead of
 * re-deriving. Unlike
 * assistantTextOnly this never strips thinking. Falls back to a one-line text placeholder only when
 * the message has no non-empty content block at all (e.g. max_tokens hit before any block emitted),
 * keeping the assistant role non-empty (an apiError placeholder) — avoiding
 * a provider rejecting a null/empty assistant message. (See output-anomaly-guard keepThinking.)
 */
function keepThinkingAssistant(msg: AssistantMessage): AssistantMessage {
	// 仅"非空 text 块" 或 "非空 thinking 块" 或 任意 toolCall 算作有效 content; 空/空白 thinking 块不算
	// (Anthropic content_block_start 即建空 thinking 块, max_tokens 截在首 delta 前即得此形)——否则占位兜底不可达。
	const hasContent =
		Array.isArray(msg.content) &&
		msg.content.some(
			(b) =>
				b &&
				(b.type === "toolCall" ||
					(b.type === "text" && typeof b.text === "string" && b.text.trim().length > 0) ||
					(b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim().length > 0)),
		);
	return hasContent
		? msg
		: { ...msg, content: [{ type: "text", text: "[response truncated at the output token limit]" }] };
}

/**
 * LingCode: length-resume 成功 accept 时, committed 须含截断前半段可见文本——否则续写只留 tail
 * (提示明确 "no recap", 续写段不复述前半), 用户见半截话且后续 turn 缺前文。把各被弃截断 attempt 的
 * *text 块* 拼到 base 前: 只并可见文本, 不并 ~40k thinking, 免 bloat history/compaction(思考已由最末轮续写覆盖)。
 */
function mergeResumedAssistant(discarded: AssistantMessage[], base: AssistantMessage): AssistantMessage {
	if (discarded.length === 0) return base;
	const heads: AssistantMessage["content"] = [];
	for (const p of discarded) {
		if (!Array.isArray(p.content)) continue;
		for (const b of p.content) {
			if (b && b.type === "text" && typeof b.text === "string" && b.text.trim().length > 0) heads.push(b);
		}
	}
	return heads.length > 0 ? { ...base, content: [...heads, ...base.content] } : base;
}

/**
 * LingCode: resume 会把截断 assistant(含 ~40k thinking)加进下轮 INPUT; 近满窗超窗 → provider 400
 * → error 收场, 反而绕过 guard 的 lengthMax-耗尽 → _checkCompaction 接力。append 前估算 projected
 * (base + 本被弃段 + 续写提示), 与 model.contextWindow 比, 余量不足则放弃本次 resume、accept 当前的截断
 * 消息交 _checkCompaction(压力型 compact-retry)。
 *
 * 本地简化估算(pi-ai 的 chars→token 口径 + per-msg 开销), 与请求侧 clamp 同源(estimateCharsTokens),
 * 不再各自镜像一个 chars/4 —— pi-ai 改成 3.5 后, /4 侧会低估约 14%, 长会话里 SAFETY 兜不住。
 * 不整体改用 estimateContextTokens: 那条要重建 ai 包 dist 才到 agent 包, 且这里只需输入侧字节数。
 */
function estimateResumeInputTokens(messages: AgentMessage[], extraText: string): number {
	let chars = extraText.length;
	let n = 0;
	for (const m of messages) {
		n++;
		// AgentMessage 含可扩展的 custom 成员(未必有 content), 按 content 存在性保守取值。
		const c = (m as { content?: unknown }).content;
		if (typeof c === "string") {
			chars += c.length;
		} else if (Array.isArray(c)) {
			for (const b of c) {
				if (!b) continue;
				if (b.type === "text") chars += typeof b.text === "string" ? b.text.length : 0;
				else if (b.type === "thinking") chars += typeof b.thinking === "string" ? b.thinking.length : 0;
				else if (b.type === "toolCall")
					chars += (typeof b.name === "string" ? b.name.length : 0) + JSON.stringify(b.arguments ?? {}).length;
			}
		}
	}
	return estimateCharsTokens(chars) + n * 4;
}

/** LingCode: 续写追加前输入余量守卫; 未知/0 窗口不阻断。 */
function hasInputHeadroomForResume(
	contextWindow: number,
	baseMessages: AgentMessage[],
	discarded: AssistantMessage,
	hint: string,
): boolean {
	if (!contextWindow || contextWindow <= 0) return true;
	const projected = estimateResumeInputTokens([...baseMessages, discarded], hint);
	// 吸收未纳入 baseMessages 的 system prompt/tools, 以及 CJK 等非英文文本的 chars→token 低估。
	const RESUME_HEADROOM_SAFETY = 8192;
	return projected + RESUME_HEADROOM_SAFETY <= contextWindow;
}

/**
 * LingCode: buffer-mode streaming. Used when `config.onAssistantResponse` is set (output-anomaly guard
 * loaded). Two channels share one event stream:
 *   - preview channel: while streaming, `message_start`/`message_update` are emitted with
 *     `provisional: true` and are NEVER pushed to `context.messages`; a rejected attempt is retracted
 *     with `message_discard`. Renderers (the TUI) use it for live output; JSON/RPC filter it by default.
 *   - committed channel: on accept, the attempt is committed with the exact pre-preview sequence
 *     (non-provisional near-empty `message_start` + the buffered delta events replayed + `message_end`
 *     carrying the authoritative final message), so consumers that ignore provisional events see the
 *     unchanged session event stream, and the full message body is written only once (in `message_end`).
 *     Wire protocols may additionally filter deltas (the JSON protocol does, as before; RPC does not).
 * Nothing provisional ever reaches state, history or persistence while the user still sees tokens.
 * After the stream completes we call
 * `onAssistantResponse` with the finalized message. The guard is the strategy brain: it keeps its own
 * per-turn retry counters (keyed off `messageLength` = context.messages.length) and decides whether to
 * retry, which path, and whether to attach a `retryHint`. This loop is just the execution engine:
 *   - `{retry:true}` with no `retryHint` → silent re-sample (SAME context.messages, buffer discarded);
 *   - `{retry:true}` with a `retryHint` → guided re-sample: the discarded assistant (text/toolCall,
 *     thinking stripped) plus a `user` reminder is APPENDED LOCALLY for the next sample. The append
 *     rebinds loop-local `messages` only; it never touches context.messages, so the bad assistant and
 *     hint cannot leak into state/history/compaction. The inserted assistant also acts as a role break
 *     so the trailing user reminder does not collide with a preceding user/toolResult.
 * All retry budgets (silent / toollike / repetition) live in the guard, not here, so the only way this
 * loop re-samples is when the guard returns `{retry:true}`; when the guard's budgets are spent it
 * returns no retry and the message is accepted.
 * Every re-sample carries an `x-resample: <n>` header (fingerprint salt): a re-sample whose request
 * body ends up byte-identical to the previous attempt (silent, or guided whose replayed assistant is
 * dropped on the wire) could otherwise be neutralised by an upstream request-replay cache.
 * On accept, `finalMessage` is pushed to `context.messages` and the committed channel above is
 * emitted. On error/aborted stop reasons the response is accepted as-is.
 */
async function streamAssistantResponseBuffered(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFunction: StreamFn,
): Promise<AssistantMessage> {
	// LingCode: messageLength = context.messages.length. Constant across silent/guided re-samples within
	// one turn (re-samples don't push to context.messages until accept), strictly increasing across
	// turns (runLoop pushes the prior assistant + toolResults). The guard keys its per-turn retry
	// counters off this to detect turn boundaries without agent-loop passing any retry budget/phase.
	const messageLength = context.messages.length;
	let pendingCorrection: { badAssistant: AssistantMessage; hint: string; thinkingOff?: boolean } | undefined;
	// LingCode: 重采计数(本函数按 turn 调用,天然 per-turn)。silent 重采用同一 messages 再请求,body
	// 逐字节相同——某些网关会缓存/去重完全相同的请求并直接返回上次结果,使重采被完全中和(无 toolCall →
	// silent 重采 → 命中同一响应 → 预算耗尽 → 空转收尾)。因此每次重采都给请求注入 x-resample: <n>
	// 头,使第 n 次重采成为独立请求,而带同盐值的传输层 retry 仍正常复用。
	// guided 重采同样要盐: 被回放的 badAssistant 在 openai-completions 上可能被整条丢弃(thinking-only
	// 无 text/toolCall → convertMessages 跳过),此时 body 与上一次逐字节相同(第 2 次重采 prompt 增量 0),
	// 该次 guided 重采退化为重复请求。
	let resampleCount = 0;
	// LingCode: length-resume(keepThinking)逐轮被弃的截断 attempt 累积; accept 时由 mergeResumedAssistant
	// 把这些截断前半段的可见文本拼回 committed(否则续写成功只留 tail, 用户失前半段、后续 turn 缺前文)。
	// 仅 keepThinking 续写路径累积; 其余 guided(toollike/premature/thinking-only length, 均纠正式重采)不并入。
	const discardedParts: AssistantMessage[] = [];
	while (true) {
		let messages = context.messages;
		if (config.transformContext) {
			messages = await config.transformContext(messages, signal);
		}
		// LingCode: guided retry — transiently append the discarded assistant attempt plus a user reminder.
		// Strips thinking via assistantTextOnly unless the guard set keepThinking (only the text-bearing
		// length-resume sets it, so the model can "pick up mid-thought"; toollike/premature and the
		// thinking-only length variant all drop reasoning so it cannot reseed the runaway).
		// A guided decision may also set thinkingOff: that one re-sample request is sent with reasoning
		// disabled (spread override below), scoped to this request only — later turns are unaffected.
		// Rebinds `messages` only (never mutates context.messages), so it cannot leak into history/compaction;
		// the inserted assistant also acts as a role break for user/assistant alternation.
		if (pendingCorrection) {
			messages = [
				...messages,
				pendingCorrection.badAssistant,
				{ role: "user", content: [{ type: "text", text: pendingCorrection.hint }], timestamp: Date.now() },
			];
			// LingCode thinkingOff: 历史轮的 thinking 块随 disabled 请求一起下发时, 第三方
			// anthropic 兼容网关按"thinking 块须与 thinking 开关一致"校验会 400 —— 兜底轮是最后一条
			// 真实杠杆, 被 400 烧掉是净损失。请求级副本剥历史 thinking(不动 adapter/convertMessages/
			// 会话状态;badAssistant 已 assistantTextOnly 去 think, 此处只处理更早的历史轮):一等方
			// Anthropic 语义上 disabled 时 thinking 块被忽略, 剥除两头稳妥; 空壳 assistant(若有)
			// 在各 adapter 的 convertMessages 按既有空内容语义处理。
			if (pendingCorrection.thinkingOff) {
				messages = messages.map((m) => (m.role === "assistant" ? assistantTextOnly(m) : m));
			}
		}
		const llmMessages = await config.convertToLlm(messages);
		const llmContext: Context = {
			systemPrompt: context.systemPrompt,
			messages: llmMessages,
			tools: context.tools,
		};
		const resolvedApiKey =
			(config.getApiKey ? await config.getApiKey(config.model.provider) : undefined) || config.apiKey;
		const response = await streamFunction(config.model, llmContext, {
			...config,
			apiKey: resolvedApiKey,
			signal,
			...(resampleCount > 0 ? { headers: { ...config.headers, "x-resample": String(resampleCount) } } : {}),
			// LingCode thinkingOff: guard 关思考直出兜底轮(length 无可视输出耗尽后)的请求级覆盖。必须 spread
			// 在 config 之后才生效; 仅本请求 — 兜底决策一次性, pendingCorrection 消费即净, config/history 均未动,
			// 后续 turn 的 reasoning 恢复 session 设置。
			...(pendingCorrection?.thinkingOff ? { reasoning: undefined } : {}),
		});

		let partialMessage: AssistantMessage | null = null;
		// LingCode: 提交通道回放缓冲 —— 只存 provider 的 delta 事件对象(每个都很小; 其 partial 是
		// 共享可变引用, 不做逐事件快照, 故不会累积 O(n²) 内存)。accept 时按守卫前 buffer 模式的
		// 序列重放(近空 start + delta + end), 使 JSON/RPC 的 committed 线流逐事件不变。
		const replayEvents: AssistantMessageEvent[] = [];

		// LingCode: 实时预览通道 —— 不提交(不 push context.messages), 但立刻 emit 给渲染方;
		// 被守卫判退的 attempt 由 message_discard 撤回, 只有 accept 的 attempt 收到非 provisional
		// 的提交序列。渲染方(TUI)据此实时显示, JSON/RPC 轨迹默认过滤。
		for await (const event of response) {
			switch (event.type) {
				case "start":
					partialMessage = event.partial;
					await emit({ type: "message_start", message: { ...partialMessage }, provisional: true });
					break;
				case "text_start":
				case "text_delta":
				case "text_end":
				case "thinking_start":
				case "thinking_delta":
				case "thinking_end":
				case "toolcall_start":
				case "toolcall_delta":
				case "toolcall_end":
					if (partialMessage) {
						partialMessage = event.partial;
						replayEvents.push(event);
						await emit({
							type: "message_update",
							assistantMessageEvent: event,
							message: { ...partialMessage },
							provisional: true,
						});
					}
					break;
				case "done":
				case "error":
					break;
			}
		}

		const finalMessage = await response.result();

		// Only retry on a normal completion; error/aborted are accepted as-is (no re-sample).
		const isErrorStop = finalMessage.stopReason === "error" || finalMessage.stopReason === "aborted";
		// LingCode: guard 是策略大脑 —— 内部按 messageLength 判断 turn 边界、自管各情况(silent / toollike /
		// 巨量重复)的次数限制, 决定能否重试、用哪种、是否带 hint。agent-loop 只据返回执行:
		//   retry+retryHint(+keepThinking/+thinkingOff) → guided(下轮 append badAssistant:keepThinking 保留含思考 / 否则 assistantTextOnly 去 think)+hint; thinkingOff 时该次请求 reasoning=undefined(仅本次);
		//   retry 无 hint → silent(相同 messages); 无 retry → accept。message 净化(check.message)总应用(即使不再重试)。
		//   keepThinking(length-resume)续写: accept 前由 mergeResumedAssistant 把累积的截断前半段可见文本并回 committed;
		//   余量不足(hasInputHeadroomForResume)则放弃本次 resume、accept 当前的截断消息交 _checkCompaction。
		const check = !isErrorStop
			? await config.onAssistantResponse?.(finalMessage, { signal, messageLength })
			: undefined;
		let resample = false;
		if (check?.retry && !signal?.aborted) {
			if (check.retryHint) {
				// guided: 下轮本地追加 [坏assistant + user 提醒], 不进 context.messages/history。
				// keepThinking(length-resume)保留整条截断 assistant(含 thinking)而非 assistantTextOnly 去thinking,
				// 使下轮把截断思考环带回(openai-completions via requiresThinkingAsText/reasoning 字段), 模型 "pick up
				// mid-thought" 接续而非重抽。
				const discarded = (check.message ?? finalMessage) as AssistantMessage;
				const keepThinking = check.keepThinking === true;
				if (
					keepThinking &&
					!hasInputHeadroomForResume(
						(config.model as { contextWindow?: number }).contextWindow ?? 0,
						messages,
						discarded,
						check.retryHint,
					)
				) {
					// 续写会把截断 assistant(含思考)加进下轮 INPUT; 近满窗余量不足 → 撑爆 provider 400/error 收场,
					// 反绕 guard 的 lengthMax-耗尽→_checkCompaction 接力。故放弃本次 resume、清瞬态、accept 当前截断消息
					// 让 _checkCompaction(压力型 compact-retry)兜底; discardedParts 不累积(未续写, 无需 merge)。
					pendingCorrection = undefined;
				} else {
					// 续写成功时由 mergeResumedAssistant 把截断前半段可见文本并回 committed; 累积仅 keepThinking 路径。
					if (keepThinking) {
						discardedParts.push(discarded);
					} else {
						// 非 keepThinking guided(toollike / premature / thinking-only length): 下轮只回放本条
						// assistantTextOnly + 本轮 hint, 不再含前轮的截断段 → 续写链断。清掉累积的截断前段,
						// 否则 accept 时 merge 会把孤儿前段并到一个不接续它的完整回答上(内容错搭/重复)。
						discardedParts.length = 0;
					}
					pendingCorrection = {
						badAssistant: keepThinking ? keepThinkingAssistant(discarded) : assistantTextOnly(discarded),
						hint: check.retryHint,
						thinkingOff: check.thinkingOff === true,
					};
					// guided 也递增盐计数: 回放的 badAssistant 若在 wire 上被丢(thinking-only 无 text/toolCall),
					// body 与上一次逐字节相同, 不加盐可能被网关的相同请求缓存原样中和(见上方 resampleCount 注释)。
					resampleCount++;
					resample = true;
				}
			} else {
				// silent: 相同 messages 重采, 清掉之前的 guided 追加(若有)。
				pendingCorrection = undefined;
				// 续写链断: silent 不回放截断段(下轮从 context 全新重采), 累积的截断前段不再接续 → 清空。
				discardedParts.length = 0;
				// 递增重采盐计数,下一次请求注入 x-resample 头避免命中网关的相同请求缓存。
				resampleCount++;
				resample = true;
			}
		}
		if (resample) {
			// LingCode: 撤回本轮 attempt 的 provisional 预览(渲染方移除气泡/工具组件)。预览从未进
			// context/state/history, 撤回只是显示层动作; 下一轮重新以 provisional 事件流出。
			await emit({
				type: "message_discard",
				reason: check?.keepThinking ? "resume" : "retry",
				attempt: resampleCount,
			});
			continue; // re-sample
		}

		// Accept: 用守卫净化后的 message(若有)替换; length-resume 续写时把截断前半段可见文本并回,
		// 再 commit。提交通道 = 非 provisional 的近空 start + delta 重放 + message_end(权威正文) ——
		// 与守卫前 buffer 模式逐事件一致, 故忽略 provisional/message_discard 的消费方行为完全不变;
		// 正文只在 message_end 落一次(start 不带 content), 避免 JSON 轨迹里同一份大正文写两遍。
		const baseMsg = (check?.message ?? finalMessage) as AssistantMessage;
		const finalMsg = discardedParts.length > 0 ? mergeResumedAssistant(discardedParts, baseMsg) : baseMsg;
		context.messages.push(finalMsg);
		await emit({ type: "message_start", message: { ...finalMsg, content: [] } });
		for (const deltaEvent of replayEvents) {
			await emit({ type: "message_update", message: { ...finalMsg }, assistantMessageEvent: deltaEvent });
		}
		await emit({ type: "message_end", message: finalMsg });
		return finalMsg;
	}
}

/**
 * Fail all tool calls from an assistant message that was truncated by the
 * output token limit. Streamed tool-call arguments are finalized with a
 * best-effort JSON salvage parser, so a truncated message can yield tool calls
 * whose arguments parse and validate but are silently incomplete. None of them
 * are safe to execute; report each as an error so the model can re-issue them.
 */
async function failToolCallsFromTruncatedMessage(
	toolCalls: AgentToolCall[],
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const messages: ToolResultMessage[] = [];
	for (const toolCall of toolCalls) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});
		const finalized: FinalizedToolCallOutcome = {
			toolCall,
			result: createErrorToolResult(
				`Tool call "${toolCall.name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`,
			),
			isError: true,
		};
		await emitToolExecutionEnd(finalized, emit);
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		messages.push(toolResultMessage);
	}
	return { messages, terminate: false };
}

/**
 * Execute tool calls from an assistant message.
 */
async function executeToolCalls(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const toolCalls = assistantMessage.content.filter((c) => c.type === "toolCall");
	const hasSequentialToolCall = toolCalls.some(
		(tc) => currentContext.tools?.find((t) => t.name === tc.name)?.executionMode === "sequential",
	);
	if (config.toolExecution === "sequential" || hasSequentialToolCall) {
		return executeToolCallsSequential(currentContext, assistantMessage, toolCalls, config, signal, emit);
	}
	return executeToolCallsParallel(currentContext, assistantMessage, toolCalls, config, signal, emit);
}

type ExecutedToolCallBatch = {
	messages: ToolResultMessage[];
	terminate: boolean;
};

async function executeToolCallsSequential(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCalls: AgentToolCall[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const finalizedCalls: FinalizedToolCallOutcome[] = [];
	const messages: ToolResultMessage[] = [];

	for (const toolCall of toolCalls) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});

		const preparation = await prepareToolCall(currentContext, assistantMessage, toolCall, config, signal);
		let finalized: FinalizedToolCallOutcome;
		if (preparation.kind === "immediate") {
			finalized = {
				toolCall,
				result: preparation.result,
				isError: preparation.isError,
			};
		} else {
			const executed = await executePreparedToolCall(preparation, signal, emit);
			finalized = await finalizeExecutedToolCall(
				currentContext,
				assistantMessage,
				preparation,
				executed,
				config,
				signal,
			);
		}

		await emitToolExecutionEnd(finalized, emit);
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		finalizedCalls.push(finalized);
		messages.push(toolResultMessage);

		if (signal?.aborted) {
			break;
		}
	}

	return {
		messages,
		terminate: shouldTerminateToolBatch(finalizedCalls),
	};
}

async function executeToolCallsParallel(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCalls: AgentToolCall[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const finalizedCalls: FinalizedToolCallEntry[] = [];

	for (const toolCall of toolCalls) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});

		const preparation = await prepareToolCall(currentContext, assistantMessage, toolCall, config, signal);
		if (preparation.kind === "immediate") {
			const finalized = {
				toolCall,
				result: preparation.result,
				isError: preparation.isError,
			} satisfies FinalizedToolCallOutcome;
			await emitToolExecutionEnd(finalized, emit);
			finalizedCalls.push(finalized);
			if (signal?.aborted) {
				break;
			}
			continue;
		}

		finalizedCalls.push(async () => {
			const executed = await executePreparedToolCall(preparation, signal, emit);
			const finalized = await finalizeExecutedToolCall(
				currentContext,
				assistantMessage,
				preparation,
				executed,
				config,
				signal,
			);
			await emitToolExecutionEnd(finalized, emit);
			return finalized;
		});
		if (signal?.aborted) {
			break;
		}
	}

	const orderedFinalizedCalls = await Promise.all(
		finalizedCalls.map((entry) => (typeof entry === "function" ? entry() : Promise.resolve(entry))),
	);
	const messages: ToolResultMessage[] = [];
	for (const finalized of orderedFinalizedCalls) {
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		messages.push(toolResultMessage);
	}

	return {
		messages,
		terminate: shouldTerminateToolBatch(orderedFinalizedCalls),
	};
}

type PreparedToolCall = {
	kind: "prepared";
	toolCall: AgentToolCall;
	tool: AgentTool<any>;
	args: unknown;
};

type ImmediateToolCallOutcome = {
	kind: "immediate";
	result: AgentToolResult<any>;
	isError: boolean;
};

type ExecutedToolCallOutcome = {
	result: AgentToolResult<any>;
	isError: boolean;
	durationMs: number;
};

type FinalizedToolCallOutcome = {
	toolCall: AgentToolCall;
	result: AgentToolResult<any>;
	isError: boolean;
	/** Milliseconds `execute()` took, measured with a monotonic clock; absent when the tool did not run. */
	durationMs?: number;
};

type FinalizedToolCallEntry = FinalizedToolCallOutcome | (() => Promise<FinalizedToolCallOutcome>);

function shouldTerminateToolBatch(finalizedCalls: FinalizedToolCallOutcome[]): boolean {
	return finalizedCalls.length > 0 && finalizedCalls.every((finalized) => finalized.result.terminate === true);
}

function prepareToolCallArguments(tool: AgentTool<any>, toolCall: AgentToolCall): AgentToolCall {
	if (!tool.prepareArguments) {
		return toolCall;
	}
	const preparedArguments = tool.prepareArguments(toolCall.arguments);
	if (preparedArguments === toolCall.arguments) {
		return toolCall;
	}
	return {
		...toolCall,
		arguments: preparedArguments as Record<string, any>,
	};
}

async function prepareToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCall: AgentToolCall,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
): Promise<PreparedToolCall | ImmediateToolCallOutcome> {
	const tool = currentContext.tools?.find((t) => t.name === toolCall.name);
	if (!tool) {
		return {
			kind: "immediate",
			result: createErrorToolResult(`Tool ${toolCall.name} not found`),
			isError: true,
		};
	}

	try {
		const preparedToolCall = prepareToolCallArguments(tool, toolCall);
		const validatedArgs = validateToolArguments(tool, preparedToolCall);
		if (config.beforeToolCall) {
			const beforeResult = await config.beforeToolCall(
				{
					assistantMessage,
					toolCall,
					args: validatedArgs,
					context: currentContext,
				},
				signal,
			);
			if (signal?.aborted) {
				return {
					kind: "immediate",
					result: createErrorToolResult("Operation aborted"),
					isError: true,
				};
			}
			if (beforeResult?.block) {
				const result = createErrorToolResult(beforeResult.reason || "Tool execution was blocked");
				if (beforeResult.terminate === true) {
					result.terminate = true;
				}
				return {
					kind: "immediate",
					result,
					isError: true,
				};
			}
		}
		if (signal?.aborted) {
			return {
				kind: "immediate",
				result: createErrorToolResult("Operation aborted"),
				isError: true,
			};
		}
		return {
			kind: "prepared",
			toolCall,
			tool,
			args: validatedArgs,
		};
	} catch (error) {
		return {
			kind: "immediate",
			result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
			isError: true,
		};
	}
}

async function executePreparedToolCall(
	prepared: PreparedToolCall,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallOutcome> {
	const updateEvents: Promise<void>[] = [];
	let acceptingUpdates = true;
	// Monotonic clock: wall-clock time can jump mid-execution. Hooks (before/afterToolCall) are not
	// included, so this is the tool's own execution time.
	const startedAt = performance.now();
	const elapsed = () => Math.round(performance.now() - startedAt);

	try {
		const result = await prepared.tool.execute(
			prepared.toolCall.id,
			prepared.args as never,
			signal,
			(partialResult) => {
				if (!acceptingUpdates) return;
				updateEvents.push(
					Promise.resolve(
						emit({
							type: "tool_execution_update",
							toolCallId: prepared.toolCall.id,
							toolName: prepared.toolCall.name,
							args: prepared.toolCall.arguments,
							partialResult,
						}),
					),
				);
			},
		);
		const durationMs = elapsed();
		acceptingUpdates = false;
		await Promise.all(updateEvents);
		// A tool may report a failure without throwing (`AgentToolResult.isError`); the model then
		// sees its content as an error result, like a thrown error.
		return { result, isError: result.isError === true, durationMs };
	} catch (error) {
		const durationMs = elapsed();
		acceptingUpdates = false;
		await Promise.all(updateEvents);
		return {
			result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
			isError: true,
			durationMs,
		};
	} finally {
		acceptingUpdates = false;
	}
}

async function finalizeExecutedToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	prepared: PreparedToolCall,
	executed: ExecutedToolCallOutcome,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
): Promise<FinalizedToolCallOutcome> {
	let result = executed.result;
	let isError = executed.isError;

	if (config.afterToolCall) {
		try {
			const afterResult = await config.afterToolCall(
				{
					assistantMessage,
					toolCall: prepared.toolCall,
					args: prepared.args,
					result,
					isError,
					context: currentContext,
				},
				signal,
			);
			if (afterResult) {
				result = mergeAfterToolCallResult(result, afterResult);
				isError = afterResult.isError ?? isError;
			}
		} catch (error) {
			result = createErrorToolResult(error instanceof Error ? error.message : String(error));
			isError = true;
		}
	}

	return {
		toolCall: prepared.toolCall,
		result,
		isError,
		durationMs: executed.durationMs,
	};
}

/** 错误 tool_result 超 10000 字符时保留头 5000 + 尾 5000(全工具生效)。 */
const MAX_TOOL_ERROR_CHARS = 10_000;
const TOOL_ERROR_HALF_CHARS = 5_000;

export function formatToolErrorMessage(message: string): string {
	if (message.length <= MAX_TOOL_ERROR_CHARS) {
		return message;
	}
	const start = message.slice(0, TOOL_ERROR_HALF_CHARS);
	const end = message.slice(-TOOL_ERROR_HALF_CHARS);
	return `${start}\n\n... [${message.length - MAX_TOOL_ERROR_CHARS} characters truncated] ...\n\n${end}`;
}

function createErrorToolResult(message: string): AgentToolResult<any> {
	return {
		content: [{ type: "text", text: formatToolErrorMessage(message) }],
		details: {},
	};
}

async function emitToolExecutionEnd(finalized: FinalizedToolCallOutcome, emit: AgentEventSink): Promise<void> {
	await emit({
		type: "tool_execution_end",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		result: finalized.result,
		isError: finalized.isError,
		...(finalized.durationMs === undefined ? {} : { durationMs: finalized.durationMs }),
	});
}

function createToolResultMessage(finalized: FinalizedToolCallOutcome): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		// Untyped tools (JS extensions) can return results without content; normalize
		// so the null never enters session history or provider payloads.
		content: finalized.result.content ?? [],
		details: finalized.result.details,
		usage: finalized.result.usage,
		...(finalized.result.addedToolNames?.length ? { addedToolNames: finalized.result.addedToolNames } : {}),
		isError: finalized.isError,
		...(finalized.durationMs === undefined ? {} : { durationMs: finalized.durationMs }),
		timestamp: Date.now(),
	};
}

async function emitToolResultMessage(toolResultMessage: ToolResultMessage, emit: AgentEventSink): Promise<void> {
	await emit({ type: "message_start", message: toolResultMessage });
	await emit({ type: "message_end", message: toolResultMessage });
}
