/** 仅白名单可开; `--lingcode-extensions` 全开与默认集都不带。
 *  verification-v2 是唯一验证策略插件,只能显式点名。 */
export const LINGCODE_OPT_IN_ONLY_EXTENSIONS = new Set(["verification-v2"]);

/** 已移除的内置插件名 → 迁移指引(startup 校验把"硬报错终止"降级为 warning 诊断)。
 *  背景: 移除 pi-subagents 薄入口后未留 shim,已配置旧名(旧版
 *  docs/lingcode.md 明确文档过)的机器升级即 `did not match any built-in extension
 *  file` → process.exit(1),每次调用全面启动失败。识别为"已知移除名"后只警告不终止;
 *  不做名字自动映射(pi-subagents 的社区编排实现与本仓 subagent 语义不同,静默换实现
 *  比启动失败更糟)。新增移除插件时在此追加一行。 */
export const LINGCODE_REMOVED_EXTENSION_ALIASES: ReadonlyMap<string, string> = new Map([
	[
		"pi-subagents",
		'the community pi-subagents thin entry was removed; delegation now has a single implementation, "subagent" (remove the entry to silence this warning)',
	],
	[
		"verification-gate",
		'the v1 "verification-gate" plugin was removed; verification now has a single opt-in implementation, "verification-v2" (remove the entry or use --enable-extensions verification-v2)',
	],
]);

/** 命中移除别名表 → 迁移指引文案;未命中返回 undefined。 */
export function lingcodeRemovedExtensionHint(name: string): string | undefined {
	return LINGCODE_REMOVED_EXTENSION_ALIASES.get(name);
}

/**
 * 默认装载集:不加任何开关(--lingcode-extensions / --no-lingcode-extensions /
 * --enable-extensions)时生效。基线三档里 default 档从这里取名单,再由
 * selectLingcodeExtensions 扣 disable。
 *
 * 入选理由:输出守卫 / 任务系统 / 工作流提示 / compaction 定制都是"输出质量与
 * 流程纪律"层能力,必须全局生效;且 compact-guard 的默认关曾是插件化遗留的行为回退
 * (折叠门、文件记录段、length 摘要抢救)。
 * subagent 默认启用:它是纯通用委派基础设施
 * (verification 角色已移除,装它不再隐含引入验证栈),与默认开 Agent tool
 * 的口径对齐;与默认集的 task nudge(条件式验证指引)天然配合。
 * 验证策略(verification-v2)不属于基础设施 —— 仅显式 enable(opt-in-only)。
 * 关停：--disable-extensions subagent。
 * 委派唯一实现是 subagent(社区 pi-subagents 薄入口已移除),opt-in-only 只剩
 * verification-v2 一个验证策略档。
 * bg-shell(Bash 后台执行+完成通知)是基础设施层工具能力:
 * sleep 轮询是常见纯开销形态(纯开销可达数百万 tokens;sleep 也能由模型挪进展期做其他事),
 * 与其他工具同级、非策略选择, 入默认集。core 触点仅 bash.ts 的 run_in_background
 * 字段 + bg-shell-bridge 启动管道; 未装载 → 字段静默无效, bash 行为零漂移(见
 * bg-shell-bridge.ts 头注)。关停: --disable-extensions bg-shell。
 */
export const LINGCODE_DEFAULT_EXTENSIONS: ReadonlySet<string> = new Set<string>([
	"bg-shell",
	"compact-guard",
	"output-anomaly-guard",
	"subagent",
	"task",
	"workflow-prompt",
]);

/** 内置插件基线:all=--lingcode-extensions 全开; none=--no-lingcode-extensions 全关; default=默认集。 */
export type LingcodeExtensionBase = "all" | "none" | "default";

export function isLingcodeOptInOnlyExtension(name: string): boolean {
	return LINGCODE_OPT_IN_ONLY_EXTENSIONS.has(name);
}

/** 生效集计算输入:基线三档 + 显式点名(--enable-extensions) + 禁用名单。 */
export interface LingcodeExtensionSelectionInput {
	/** 目录里实际存在的内置插件(规范化名, 顺序即装载顺序)。 */
	available: readonly string[];
	/** 基线:全开 / 全关 / 默认集。 */
	base: LingcodeExtensionBase;
	/** 显式点名的插件(--enable-extensions / LINGCODE_ENABLE_EXTENSIONS)。 */
	enabled: readonly string[];
	/** 单独禁用的插件(--disable-extensions / LINGCODE_DISABLE_EXTENSIONS)。 */
	disabled: ReadonlySet<string>;
}

/** 生效集 + 基线档, 供启动日志与诊断使用。 */
export interface LingcodeExtensionStatus extends LingcodeExtensionSelection {
	base: LingcodeExtensionBase;
}

/** 生效集与推导过程, 供装载与启动日志共用一份计算。 */
export interface LingcodeExtensionSelection {
	/** 生效插件(已扣 disable), 保持 available 的顺序。 */
	names: string[];
	/** 生效项里由显式点名带入的插件。 */
	explicit: string[];
}

/** 内置插件生效集:base ∪ enabled − disabled。 */
export function selectLingcodeExtensions(input: LingcodeExtensionSelectionInput): LingcodeExtensionSelection {
	const availableOrder = [...new Set(input.available)];
	const availableSet = new Set(availableOrder);
	const explicitSet = new Set(input.enabled.filter((name) => availableSet.has(name) && !input.disabled.has(name)));

	let baseSet: Set<string>;
	if (input.base === "all") {
		baseSet = new Set(availableOrder.filter((name) => !isLingcodeOptInOnlyExtension(name)));
	} else if (input.base === "none") {
		baseSet = new Set();
	} else {
		baseSet = new Set(availableOrder.filter((name) => LINGCODE_DEFAULT_EXTENSIONS.has(name)));
	}

	const effective = new Set<string>();
	for (const name of availableOrder) {
		if (baseSet.has(name) || explicitSet.has(name)) effective.add(name);
	}
	for (const name of input.disabled) effective.delete(name);

	return {
		names: availableOrder.filter((name) => effective.has(name)),
		explicit: availableOrder.filter((name) => explicitSet.has(name)),
	};
}
