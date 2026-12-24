/** 审计员会话工厂(自带实现,不 import subagent/*)。
 *
 * 与 subagent 同款形态:noExtensions 的 loader(不递归加载插件,杜绝套娃)+ 隔离消息数组 +
 * 工具白名单 + 轮数上限。差别是 v2 通过 customTools 注入 SubmitReport(schema 唯一出口),
 * 子会话没有 Write/Edit。
 */

import * as path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	getAgentDir,
	logExtensionTelemetry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { CHILD_BUILTIN_TOOL_NAMES, LOG_PREFIX, SUBMIT_TOOL_NAME } from "./constants.ts";

const DEPTH_KEY = Symbol.for("lingcode.verification-v2.depth");

function currentDepth(): number {
	const value: unknown = (globalThis as Record<symbol, unknown>)[DEPTH_KEY];
	return typeof value === "number" ? value : 0;
}

function setDepth(depth: number): void {
	(globalThis as Record<symbol, unknown>)[DEPTH_KEY] = depth;
}

/** 增减式引用计数:只在 createAuditSession 窗口持有,并行任务交错也不会楔死。 */
export function enterChildCreation(): void {
	setDepth(currentDepth() + 1);
}

export function exitChildCreation(): void {
	setDepth(Math.max(0, currentDepth() - 1));
}

/** 进程级复用:避免每次审计重建 ModelRuntime(重读 auth/models)。 */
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

export interface CreateAuditSessionOptions {
	cwd: string;
	systemPrompt: string;
	model: Model<any> | undefined;
	thinkingLevel: ThinkingLevel | undefined;
	/** SubmitReport 定义(必须同时列进 tools 白名单才会启用)。 */
	customTools: ToolDefinition[];
	maxTurns: number;
	/** 父会话文件:有则落盘并写 parentSession 头,便于下钻浏览;省略则 inMemory。 */
	parentSessionFile?: string;
	childSessionId?: string;
}

export async function createAuditSession(options: CreateAuditSessionOptions): Promise<AgentSession> {
	const agentDir = getAgentDir();
	const settingsManager = SettingsManager.create(options.cwd, agentDir);
	const loader = new DefaultResourceLoader({
		cwd: options.cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		systemPrompt: options.systemPrompt,
	});
	await loader.reload();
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
		tools: [...CHILD_BUILTIN_TOOL_NAMES, SUBMIT_TOOL_NAME],
		customTools: options.customTools,
		resourceLoader: loader,
		sessionManager,
		settingsManager,
		modelRuntime: await getModelRuntime(agentDir),
		useOutputGuardBridge: true,
	});
	const limit = options.maxTurns;
	session.agent.shouldStopAfterTurn = ({ newMessages }) =>
		newMessages.filter((message) => message.role === "assistant").length >= limit;
	logExtensionTelemetry(
		`${LOG_PREFIX} child session created (tools=${[...CHILD_BUILTIN_TOOL_NAMES, SUBMIT_TOOL_NAME].join(",")}, maxTurns=${limit})`,
	);
	return session;
}
