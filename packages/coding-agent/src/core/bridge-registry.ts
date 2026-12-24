/**
 * LingCode: extension→core 桥的进程级注册表共享工厂。
 *
 * 此前三份脚手架(bg-shell-bridge / output-guard-bridge / compaction/tool-result-gc)各自
 * verbatim 手抄 Symbol.for host + register(last-wins)+ unregister(条件清)+ get + _resetForTest,
 * 且已经漂移(output-guard 无 unregister、unregister 守卫各有写法)。第 4 份(compact-guard 桥)
 * 在 pi-agent-core 上游包内,不动它 —— 下次 adapter 同步时再顺势收编。
 *
 * 两种形态:
 * - createProcessBridgeRegistry: 单槽 last-wins(原三桥的语义原样, 只去重);
 * - createSessionBridgeRegistry: bg-shell 专用 —— 会话槽 Map + 匿名槽兜底, 修"同进程多主
 *   AgentSession(SDK 宿主)下旧会话注册被新会话覆盖、其 run_in_background 静默退前台"的 deficits
 *   (bash.ts 按 ctx sessionId 取桥)。匿名槽保留"扩展实例化期注册"的既有事实信号: 未见
 *   session_start 的会话(中途装载/宿主不发 session_start)经匿名槽仍可达 —— 若两个这样的会话
 *   并存, 匿名槽后写覆盖先写, 先者退前台(sessionId 守卫拒收, 非静默错路由), 与现状一致的
 *   窄缝已知限制。
 *
 * globalThis[Symbol.for] 存储: core 与扩展模块可能经不同模块实例求值(载入器/编译形态),
 * Symbol.for 保证跨实例可达 —— 与各桥原实现同法。
 */

export interface ProcessBridgeRegistry<T> {
	/** 注册到默认(匿名)槽;幂等覆盖。 */
	register(bridge: T): void;
	/** 只在默认槽当前就是入参时清, 不误伤后注册者(对齐各桥原有 unregister 守卫)。 */
	unregister(bridge: T): void;
	get(): T | undefined;
	/** 仅测试用。 */
	_resetForTest(): void;
}

export interface SessionBridgeRegistry<T> extends Omit<ProcessBridgeRegistry<T>, "get"> {
	/** 会话槽注册: 先清同一 bridge 的其它会话槽(一桥一会话), 再落键。 */
	registerForSession(sessionId: string, bridge: T): void;
	/** 会话槽优先, 匿名槽兜底(sessionId 为 undefined 时只查匿名槽)。 */
	get(sessionId: string | undefined): T | undefined;
}

interface BridgeHost<T> {
	bridge?: T;
	sessionBridges?: Map<string, T>;
}

function bridgeHost<T>(key: symbol): BridgeHost<T> {
	const g = globalThis as typeof globalThis & { [k: symbol]: BridgeHost<T> | undefined };
	let host = g[key];
	if (!host) {
		host = {};
		g[key] = host;
	}
	return host;
}

/** 单槽 last-wins 注册表(三桥原语义)。 */
export function createProcessBridgeRegistry<T>(symbolKey: string): ProcessBridgeRegistry<T> {
	const key = Symbol.for(symbolKey);
	return {
		register(bridge: T): void {
			bridgeHost<T>(key).bridge = bridge;
		},
		unregister(bridge: T): void {
			const host = bridgeHost<T>(key);
			if (host.bridge === bridge) host.bridge = undefined;
		},
		get(): T | undefined {
			return bridgeHost<T>(key).bridge;
		},
		_resetForTest(): void {
			bridgeHost<T>(key).bridge = undefined;
		},
	};
}

/** 会话槽 + 匿名槽注册表(bg-shell 桥)。 */
export function createSessionBridgeRegistry<T>(symbolKey: string): SessionBridgeRegistry<T> {
	const key = Symbol.for(symbolKey);
	return {
		register(bridge: T): void {
			bridgeHost<T>(key).bridge = bridge;
		},
		registerForSession(sessionId: string, bridge: T): void {
			const host = bridgeHost<T>(key);
			for (const [sid, current] of host.sessionBridges ?? []) {
				if (current === bridge && sid !== sessionId) host.sessionBridges?.delete(sid);
			}
			if (!host.sessionBridges) host.sessionBridges = new Map();
			host.sessionBridges.set(sessionId, bridge);
		},
		unregister(bridge: T): void {
			const host = bridgeHost<T>(key);
			if (host.bridge === bridge) host.bridge = undefined;
			for (const [sid, current] of host.sessionBridges ?? []) {
				if (current === bridge) host.sessionBridges?.delete(sid);
			}
		},
		get(sessionId: string | undefined): T | undefined {
			const host = bridgeHost<T>(key);
			if (sessionId !== undefined) return host.sessionBridges?.get(sessionId) ?? host.bridge;
			return host.bridge;
		},
		_resetForTest(): void {
			const host = bridgeHost<T>(key);
			host.bridge = undefined;
			host.sessionBridges?.clear();
		},
	};
}
