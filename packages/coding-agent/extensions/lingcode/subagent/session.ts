/** 子会话工厂与解析: 深度计数、ModelRuntime 缓存、工具白名单/模型解析、createSubagentSession。 */

import * as path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionContext,
	getAgentDir,
	logExtensionTelemetry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { AgentDefinition } from "./agents.ts";
import { BUILTIN_TOOL_NAMES, DEFAULT_MAX_TURNS, LOG_PREFIX } from "./constants.ts";

const DEPTH_KEY = Symbol.for("lingcode.subagent.depth");

export function currentDepth(): number {
	return (globalThis as any)[DEPTH_KEY] ?? 0;
}

function setDepth(depth: number): void {
	(globalThis as any)[DEPTH_KEY] = depth;
}

/** 深度引用计数(仅在 createSubagentSession 窗口持有):增减式而非存/恢复式,
 * 并行任务交错进出也不会把计数楔死在错误值上。 */
export function enterChildCreation(): void {
	setDepth(currentDepth() + 1);
}

export function exitChildCreation(): void {
	setDepth(Math.max(0, currentDepth() - 1));
}

/** 进程级复用: 避免每次 Agent 启动重建 ModelRuntime(重读 auth/models/models-store)。
 * agentDir 由进程环境决定、运行期不变,首次缓存全程有效。 */
let cachedModelRuntime: ModelRuntime | undefined;

async function getModelRuntime(agentDir: string): Promise<ModelRuntime> {
	if (!cachedModelRuntime) {
		cachedModelRuntime = await ModelRuntime.create({
			authPath: path.join(agentDir, "auth.json"),
			modelsPath: path.join(agentDir, "models.json"),
		});
	}
	return cachedModelRuntime;
}

/** agent 定义 tools 白名单 → createAgentSession 的 tools 入参。单层保证来自子会话
 * noExtensions(插件工具根本不存在于子会话),白名单只在内置工具集内挑选。
 * 未知工具名不静默吞掉: 记日志,便于定义作者排查"给了能力却没生效"。 */
function resolveToolAllowlist(tools: string[] | undefined, agentName: string): string[] {
	if (!tools || tools.includes("*")) return [...BUILTIN_TOOL_NAMES];
	const allow = new Set(tools);
	const unknown = tools.filter((t) => t !== "*" && !BUILTIN_TOOL_NAMES.includes(t));
	if (unknown.length > 0) {
		logExtensionTelemetry(
			`${LOG_PREFIX} agent "${agentName}" tools whitelist contains unknown tools (ignored): ${unknown.join(", ")}`,
		);
	}
	return BUILTIN_TOOL_NAMES.filter((name) => allow.has(name));
}

/** "provider/modelId" 或裸 "modelId" → Model;未指定 → 继承主会话;解析失败 → undefined。 */
export function resolveModel(requested: string | undefined, ctx: ExtensionContext): Model<any> | undefined {
	if (!requested) return ctx.model;
	const slash = requested.indexOf("/");
	if (slash > 0) {
		return ctx.modelRegistry.find(requested.slice(0, slash), requested.slice(slash + 1));
	}
	return ctx.modelRegistry.getAvailable().find((m) => m.id === requested);
}

export async function createSubagentSession(options: {
	agent: AgentDefinition;
	model: Model<any> | undefined;
	thinkingLevel: ThinkingLevel | undefined;
	cwd: string;
	/** 父会话文件路径;给定则子会话落盘(<父cwd目录>/<ts>_<id>.jsonl)并写 parentSession
	 * 头字段,让 pi-web 把它当普通会话列出/下钻浏览(深seek 式"切进子 agent 看完整对话")。
	 * 省略(无父文件等)则保持原有 inMemory 不落盘行为。 */
	parentSessionFile?: string;
	/** 期望的子会话 id(=Task 的 taskId);落盘后 pi-web 据此把 run→child session 配对下钻。 */
	childSessionId?: string;
}): Promise<AgentSession> {
	const agentDir = getAgentDir();
	const settingsManager = SettingsManager.create(options.cwd, agentDir);
	// ★ noExtensions: 不递归加载插件(含 Agent 自己),杜绝套娃。
	// systemPrompt: agent 正文走 customPrompt 路径整体替换默认系统提示词。
	// 保留项目上下文文件(AGENTS.md)附加。
	const loader = new DefaultResourceLoader({
		cwd: options.cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		systemPrompt: options.agent.systemPrompt,
	});
	await loader.reload();
	// 子会话存储: 有父会话文件 → 落盘并写 parentSession 头(供 pi-web 列出/下钻);
	// 否则保持原 inMemory 不落盘语义。id=taskId 让 pi-web 能把 subagent run 与 child
	// session 配对。SessionManager.create 与 inMemory 的 in-process 行为(subscribe/prompt)
	// 完全一致,差异仅是 persist=true 会 appendSync 写盘(每个 message_end 一行)。
	const sessionManager = options.parentSessionFile
		? SessionManager.create(options.cwd, undefined, {
				parentSession: options.parentSessionFile,
				id: options.childSessionId,
			})
		: SessionManager.inMemory(options.cwd);
	const { session } = await createAgentSession({
		cwd: options.cwd,
		agentDir,
		model: options.model,
		thinkingLevel: options.thinkingLevel,
		tools: resolveToolAllowlist(options.agent.tools, options.agent.name),
		resourceLoader: loader,
		sessionManager, // 落盘或 inMemory,见上
		settingsManager, // 复用,避免 createAgentSession 内部二次构造重读配置
		modelRuntime: await getModelRuntime(agentDir), // 进程级复用,避免每次 Agent 重建
		// LingCode: noExtensions 已杜绝插件套娃, 子会话 runner 无 output_check handler —— output-anomaly-guard 的
		// 覆盖经 useOutputGuardBridge 在 AgentSession._installOutputAnomalyHook 的回退分支装载(guard 未启用 →
		// bridge 未注册 → 零行为), 对齐 main 会话的退化防护。
		useOutputGuardBridge: true,
	});
	// 轮数硬上限: turn = 一条 assistant 消息。定义未写 maxTurns 时用 DEFAULT_MAX_TURNS 兜底
	// (headless 无 ESC,死循环的子代理必须有上限,否则主会话工具调用无限期阻塞)。
	const limit = options.agent.maxTurns ?? DEFAULT_MAX_TURNS;
	session.agent.shouldStopAfterTurn = ({ newMessages }) =>
		newMessages.filter((m) => m.role === "assistant").length >= limit;
	return session;
}
