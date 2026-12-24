/**
 * repeat-guard 测试共享 env 脚手架:
 * 单测(test/output-anomaly-guard-repeat.test.ts)与 suite(test/suite/repeat-guard-steer-delivery.test.ts)
 * 共用同一份 env 键列表 —— 守卫新增 env 时只改这里, 不再两处 lockstep(漏一处就跨测试漏 env)。
 */

/** 守卫读取的全部 LINGCODE_REPEAT_GUARD* 开关/阈值。 */
export const REPEAT_GUARD_ENV_KEYS = [
	"LINGCODE_REPEAT_GUARD",
	"LINGCODE_REPEAT_GUARD_OBSERVE",
	"LINGCODE_REPEAT_GUARD_CONSEC",
	"LINGCODE_REPEAT_GUARD_COUNT",
	"LINGCODE_REPEAT_GUARD_MAX",
	"LINGCODE_REPEAT_GUARD_TIMEOUT_AT",
	"LINGCODE_REPEAT_GUARD_ESCALATE_AT",
	"LINGCODE_REPEAT_GUARD_MAX_ESCALATIONS",
	"LINGCODE_REPEAT_GUARD_BLOCK_AT",
	"LINGCODE_REPEAT_GUARD_BLOCK_MAX",
	// 模板折叠 / 只读计数 / 阻断后二次提醒预算
	"LINGCODE_REPEAT_GUARD_TEMPLATE",
	"LINGCODE_REPEAT_GUARD_READONLY",
	"LINGCODE_REPEAT_GUARD_MAX_REFLECTS",
] as const;

/** 备份并清空全部 repeat-guard env; 返回还原函数(测试 afterEach 调用)。 */
export function stashRepeatGuardEnv(): () => void {
	const saved = REPEAT_GUARD_ENV_KEYS.map((k) => [k, process.env[k]] as const);
	for (const k of REPEAT_GUARD_ENV_KEYS) delete process.env[k];
	return () => {
		for (const [k, v] of saved) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	};
}
