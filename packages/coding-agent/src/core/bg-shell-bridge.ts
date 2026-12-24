import type { TextContent } from "@earendil-works/pi-ai";
import { createSessionBridgeRegistry } from "./bridge-registry.ts";

/**
 * LingCode: bg-shell 桥接注册表(模型无关管道)。
 *
 * 后台执行的全部行为(detached spawn、registry、完成通知合批、BashBgStatus 拉取工具、
 * 收尾 nudge)都在 extensions/lingcode/bg-shell 内; core 的 bash.ts 只在
 * `run_in_background: true` 且未注入自定义 operations(远端后端本地后台无意义)时持有
 * 一个"启动后台任务"的回调引用:
 *   - bridge 已注册 → spawn/watch/通知全部走扩展, 工具立即返回 taskId;
 *   - bridge 未注册/已注销(扩展未装载、被禁用、被 reload 失效)或 handler 拒收
 *     (子会话 sessionId 不匹配) → 前台照常执行,
 *     即后台任务被禁用时的降级语义。
 *
 * 拒收机制(勿再依赖"ctx 缺席"判断):主循环与嵌套 executeTool 的工具 ctx 都由
 * runner 的 ctxFactory 补齐(tool-definition-wrapper.ts `ctx ?? ctxFactory?.()`),从不为
 * undefined;子代理会话的实际判据是 sessionId 归属守卫(见 bg-shell 扩展),ctx===undefined
 * 仅是 SDK 接线的防御性兜底。同进程多主 AgentSession(SDK 宿主形态)按会话槽路由:
 * 扩展在 session_start 认领 sessionId 槽, bash.ts 按调用方会话取桥;
 * 未见 session_start 的会话走匿名槽(两个这类会话并存时後写覆盖先写, 先者由 sessionId
 * 守卫拒收退前台 —— 窄缝已知限制, 见 bridge-registry.ts)。
 *
 * 注册发生在扩展实例化时(经 ExtensionAPI.registerBgShellBridge), 是"bg-shell 已装载"
 * 的事实信号。之所以不走 `registerTool` 同名覆盖: 覆盖是整体替换, 扩展拿不到原 Bash
 * definition 的引用, 自建前台路径会丢会话注入的 shellPath/commandPrefix/共享
 * cwdState/spillTarget(shell `cd` 后内置文件工具相对路径分叉)——这些都是零影响纪律
 * 不能碰的触点。
 *
 * globalThis[Symbol.for] 存储与 output-guard-bridge 同法(现由 bridge-registry.ts 工厂承载):
 * core 与扩展模块可能经不同模块实例求值, Symbol.for 保证跨实例可达。core 本文件不含任何
 * 后台执行逻辑, 行为漂移只改 bg-shell 扩展。
 */

/** bash 工具调起后台分支时的启动上下文(对齐前台路径已解析的值, 扩展不再自行推断)。 */
export interface BgShellStartContext {
	toolCallId: string;
	/** 前台同一形状的已解析命令(commandPrefix 已应用)。 */
	command: string;
	/** 启动时点号(主会话实时 shell cwd, 与前台一致)。 */
	cwd: string;
	/** 前台同一形状的环境(含扩展面注入的 PI_* 会话变量)。 */
	env: NodeJS.ProcessEnv;
	/**
	 * 显式传入的 timeout(毫秒)。省略 = 不限期: 前台 timeout 只作用于前台等待,
	 * 后台任务永不被默认 timeout 杀,显式 timeout 才生效(超时 kill 后通知 exit code)。
	 */
	timeout: number | undefined;
	/**
	 * 会话 settings 的显式 shellPath(后台与前台同壳 —— 前台 `getShellConfig(options?.shellPath)`
	 * 生效的值随桥下发, 扩展不再静默退默认壳;undefined = 未配置, getShellConfig 自行解析)。
	 */
	shellPath: string | undefined;
	/**
	 * 工具面的扩展 ctx(产线主/嵌套路径都由 runner ctxFactory 补齐, 用于会话归属判定;
	 * undefined 仅出现在非 runner 接线的路径, handler 应拒收让其前台降级)。
	 */
	ctx: ExtensionContextLike | undefined;
}

/** ExtensionContext 的最小结构面(避免与 extensions/types.ts 循环 import)。 */
export interface ExtensionContextLike {
	sessionManager: { getSessionId(): string };
}

/** handler 返回的 bash result 形状; 返回 undefined = 拒收 → 前台降级。 */
export interface BgShellStartResult {
	content: TextContent[];
	details?: unknown;
}

export type BgShellStartHandler = (start: BgShellStartContext) => Promise<BgShellStartResult | undefined>;

export interface BgShellBridge {
	startBackground: BgShellStartHandler;
}

/** 脚手架收编共享工厂;同批修复"单槽 last-wins 下同进程多主
 *  AgentSession 旧会话静默退前台"—— 改会话槽 Map(sessionId 键)+ 匿名槽兜底, bash.ts 按
 *  ctx.sessionManager.getSessionId() 取桥, 见 bridge-registry.ts 头注(含匿名槽窄缝已知限制)。 */
const registry = createSessionBridgeRegistry<BgShellBridge>("lingcode.bg_shell_bridge");

/** bg-shell 扩展实例化时注册到匿名槽(会话归属未定;幂等覆盖)。sessionId 化的会话槽注册见下。 */
export function registerBgShellBridge(bridge: BgShellBridge): void {
	registry.register(bridge);
}

/** 扩展观察到 session_start 后认领会话槽:多会话(SDK 宿主)下各归各桥, 不再互相覆盖。 */
export function registerBgShellBridgeForSession(sessionId: string, bridge: BgShellBridge): void {
	registry.registerForSession(sessionId, bridge);
}

/** 扩展失效(disable/reload/session 替换)时注销; 该 bridge 的匿名槽与全部会话槽一并清。 */
export function unregisterBgShellBridge(bridge: BgShellBridge): void {
	registry.unregister(bridge);
}

/** 取桥:会话槽优先, 匿名槽兜底(sessionId 为 undefined 时只查匿名槽)。 */
export function getBgShellBridge(sessionId?: string): BgShellBridge | undefined {
	return registry.get(sessionId);
}

/** 仅测试用: 清空注册, 避免 bg-shell 测试污染同 worker 内的其他用例。不导出至包公开面。 */
export function _resetBgShellBridgeForTest(): void {
	registry._resetForTest();
}
