import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentMessage, ThinkingLevel } from "../../types.ts";

/**
 * LingCode: compact-guard 桥接注册表(模型无关管道)。
 *
 * compaction 的全部 lingcode 定制行为(length 截断抢救、短前缀折叠门、摘要
 * thinking 降级、pinned verbatim 锚点、transcript 恢复指针、结构化摘要 prompt
 * 变体)都在 extensions/lingcode/compact-guard 内;core 只持有少量触点,未装载
 * 该插件时每个触点退化为 pi 原生行为,与不装完全一致。
 *
 * 注册发生在插件工厂被调用时(经 ExtensionAPI.registerCompactGuardBridge),
 * 是"插件已装载"的事实信号。未启用 → 桥未注册 → 触点 no-op。
 *
 * globalThis[Symbol.for] 存储与 output-guard 桥同法:core 与扩展模块可能经
 * 不同模块实例求值,Symbol.for 保证跨实例可达;也因此子代理会话(noExtensions,
 * 无 extension runner)内的 compaction 直调路径也能拿到同一套行为。
 */

/** compact-guard 对一次摘要响应的裁决。 */
export interface CompactGuardSummarizationResolution {
	/** 拒绝该响应的失败原因(报错/失败返回)。 */
	failure?: string;
	/** 接受该响应时用于落盘的摘要文本(如length 截断抢救后的文本)。 */
	text?: string;
}

/** 触点参数:是否把 split-turn 前缀折回历史摘要输入(省一次往返)。 */
export interface CompactGuardTurnPrefixFoldArgs {
	/** 前缀按 estimateTokens 的估算 token 数。 */
	turnPrefixTokens: number;
	/** 折叠前 history 输入已有的消息数(0 表示前缀就是全部可压缩范围)。 */
	historyMessageCount: number;
}

/** 触点参数:对新落盘摘要做增强(如 pinned verbatim 锚点)。 */
export interface CompactGuardEnhanceSummaryArgs {
	/** 刚生成、尚未落盘的摘要文本。 */
	summary: string;
	/** 本段被压缩的消息(历史 + 可选前缀)。 */
	messages: AgentMessage[];
	/** 上一次 compaction 的摘要(pinned 锚点跨代续传的来源)。 */
	previousSummary?: string;
}

export interface CompactGuardBridge {
	/**
	 * 裁决一次 compaction/branch 摘要响应:
	 *   - toolCall / 不可抢救的 length 截断 → {failure};
	 *   - 可用的 length 截断 → {text: 抢救文本};
	 *   - 其他(error/aborted/正常)返回 undefined,由 core 按 pi 语义处理。
	 */
	resolveSummarization?(response: AssistantMessage, label: string): CompactGuardSummarizationResolution | undefined;
	/** 返回 true 时 core 把 split-turn 前缀折回历史摘要输入,压缩保持单次往返。 */
	shouldFoldTurnPrefix?(args: CompactGuardTurnPrefixFoldArgs): boolean;
	/** 增强新落盘摘要;返回值直接作为最终 summary。 */
	enhanceSummary?(args: CompactGuardEnhanceSummaryArgs): string;
	/** 覆盖摘要调用的 thinking level(如默认 off,仅保留 env 恢复口)。 */
	summarizationThinkingLevel?(sessionLevel: ThinkingLevel | undefined): ThinkingLevel | undefined;
	/**
	 * 提供 prompt 变体文本;返回 undefined 时 core 用 pi 原生 prompt。
	 */
	getSummarizationPrompt?(kind: "summarization" | "update" | "turn-prefix"): string | undefined;
	/**
	 * 序列化单条 tool result 用于摘要输入(content=未截断全文);返回 undefined 时 core
	 * 用 pi 原生的 head 截断(头 2000 字符)。compact-guard 用它做头尾两头保留:bash
	 * 的 <persisted-output> 闭合、超时/中断状态行,以及 pytest 摘要、编译器报错等
	 * 可行动信息在尾部,head 截断会把它们丢掉。
	 */
	serializeToolResult?(content: string): string | undefined;
	/** 在上下文装配期给渲染出来的摘要附加 transcript 恢复指针。 */
	appendTranscriptPointer?(summary: string, transcriptPath: string | undefined): string;
}

const COMPACT_GUARD_BRIDGE_KEY = Symbol.for("lingcode.compact_guard_bridge");

interface BridgeHost {
	bridge?: CompactGuardBridge;
}

function bridgeHost(): BridgeHost {
	const g = globalThis as typeof globalThis & { [COMPACT_GUARD_BRIDGE_KEY]?: BridgeHost };
	let host = g[COMPACT_GUARD_BRIDGE_KEY];
	if (!host) {
		host = {};
		g[COMPACT_GUARD_BRIDGE_KEY] = host;
	}
	return host;
}

/** compact-guard 插件实例化时注册(幂等覆盖)。 */
export function registerCompactGuardBridge(bridge: CompactGuardBridge): void {
	bridgeHost().bridge = bridge;
}

/**
 * 注销桥(loader 在 extension runtime invalidate 时调用)。仅当当前注册仍是
 * 该桥本身才清空,避免误伤已被后续注册覆盖的新桥。
 */
export function unregisterCompactGuardBridge(bridge: CompactGuardBridge): void {
	if (bridgeHost().bridge === bridge) {
		bridgeHost().bridge = undefined;
	}
}

export function getCompactGuardBridge(): CompactGuardBridge | undefined {
	return bridgeHost().bridge;
}

/**
 * 仅测试用:清空注册,避免插件测试污染同 worker 内的其他用例。
 * 经包公开面导出(先例:coding-agent 的 _resetTelemetrySinkForTest);测试代码
 * 无法深路径进入 pi-agent-core 源码模块,只能走包名导出。
 */
export function _resetCompactGuardBridgeForTest(): void {
	bridgeHost().bridge = undefined;
}
