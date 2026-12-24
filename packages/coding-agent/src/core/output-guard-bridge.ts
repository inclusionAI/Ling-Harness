import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createProcessBridgeRegistry } from "./bridge-registry.ts";

/**
 * LingCode: output-anomaly-guard 桥接注册表(模型无关管道)。
 *
 * guard 的全部行为(检测/净化/重建/重试策略)都在 extensions/lingcode/output-anomaly-guard 内;
 * core 只持有一个"为会话/单发调用装处理逻辑"的工厂引用, 供两类 extension-runner 覆盖不到的路径复用:
 *   1) 子代理 AgentSession(noExtensions, _installOutputAnomalyHook 回退);
 *   2) 不经过 agent-loop 的单发 LLM 调用(compaction summarization 的 sanitizeAssistant 钩子)。
 *
 * 注册发生在 guard 扩展实例化时(工厂函数被调用, 经 ExtensionAPI.registerOutputGuardBridge),
 * 是"guard 已装载"的事实信号; guard 未启用 → 桥未注册 → 上述两处退化为 no-op, 行为与不装完全一致。
 *
 * globalThis[Symbol.for] 存储与 subagent 深度计数同法: core 与扩展模块可能经不同模块实例求值,
 * Symbol.for 保证跨实例可达。core 本文件不含任何异常特征, 异常形态漂移只改 guard 扩展。
 */

/** 单次检查上下文(与 agent-loop 传给 onAssistantResponse 的 ctx 对齐, 附 sessionId 供 guard 打日志)。 */
export interface OutputGuardCheckContext {
	signal?: AbortSignal;
	/** context.messages.length(同 turn 内不增, guard 据此判 turn 边界)。 */
	messageLength: number;
	/** 所属会话 id, guard 用于日志 session 维度。 */
	sessionId: string;
}

/**
 * guard 决策动作的 canonical 五字段形状(此前的四份 lockstep 手抄 —— 本桥、extensions
 * types 的 OutputCheckEventResult(AgentMessage 形态)、guard 扩展的 OutputGuardDecision、以及
 * packages/agent onAssistantResponse(pi 上游同步面, 不在此收敛)—— 字段全 optional, 任何一份
 * 单方面增改都无类型错误可拦(runner 白名单测试就是为此 pin 的)。本接口按消息类型参数化共存两形态:
 *   undefined = 放行(净化有改动时返回 {message} 替换);
 *   {retry:true} = 重采(无 retryHint 为 silent, 有为 guided);
 *   {message} = 原地替换提交(agent-loop accept 路径使用, 重建的 toolCall 由 runLoop 执行)。
 */
export interface OutputGuardAction<TMessage> {
	retry?: boolean;
	message?: TMessage;
	/** guided-retry reminder text; the guided re-sample happens only alongside {retry:true}; silent re-sample
	 *  otherwise. Last-writer-wins across handlers(runner emitOutputCheck)。 */
	retryHint?: string;
	/** alongside {retry:true, retryHint}: that guided re-sample keeps the discarded assistant attempt IN FULL
	 *  (incl. thinking blocks) instead of stripping thinking(length-resume 的中继形态); 默认剥。 */
	keepThinking?: boolean;
	/** alongside {retry:true, retryHint}: 那一次 guided re-sample 请求以 request 级 reasoning disabled 发出
	 *  (reasoning → undefined, 如 qwen 链 enable_thinking=false);仅该请求生效, 后续 turn 恢复会话设置。 */
	thinkingOff?: boolean;
}

/** 桥面(pi-ai AssistantMessage)形态;guard 扩展的 OutputGuardDecision 与本类型同源 alias。 */
export type OutputGuardCheckResult = OutputGuardAction<AssistantMessage>;

/** guard 处理函数: 对最终 assistant 消息做检查, 同步返回结果。 */
export type OutputGuardCheckHandler = (
	message: AssistantMessage,
	ctx: OutputGuardCheckContext,
) => OutputGuardCheckResult | undefined;

export interface OutputGuardBridge {
	/** 每个 AgentSession 装钩子时调用一次; per-session(含 per-turn 重试计数)状态由 guard 自管。 */
	createHandler(meta: { sessionId: string }): OutputGuardCheckHandler;
	/** 单发调用(如 compaction summarization)的净化钩子; 返回 undefined = 无改动。 */
	sanitizeAssistant?: (message: AssistantMessage) => AssistantMessage | undefined;
}

/** 脚手架经 bridge-registry.ts 共享工厂(三份 verbatim 拷贝已漂移 —— output-guard
 *  本无 unregister, 形态收编后由工厂统一提供)。 */
const registry = createProcessBridgeRegistry<OutputGuardBridge>("lingcode.output_guard_bridge");

/** guard 扩展实例化时注册(幂等覆盖)。token 参数仅供测试隔离使用。 */
export function registerOutputGuardBridge(bridge: OutputGuardBridge): void {
	registry.register(bridge);
}

export function getOutputGuardBridge(): OutputGuardBridge | undefined {
	return registry.get();
}

/** 扩展失效时注销;只在当前 bridge 就是入参时清。 */
export function unregisterOutputGuardBridge(bridge: OutputGuardBridge): void {
	registry.unregister(bridge);
}

/** 仅测试用: 清空注册, 避免 guard 测试污染同 worker 内的其他用例。不导出至包公开面。 */
export function _resetOutputGuardBridgeForTest(): void {
	registry._resetForTest();
}
