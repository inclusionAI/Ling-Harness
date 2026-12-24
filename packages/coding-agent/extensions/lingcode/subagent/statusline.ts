/**
 * statusline.ts — subagent footer 状态行(终态设计,零 core)。
 *
 * 位置:footer 状态带(setStatus 现成通道,不触碰 core);
 * 展示:行式单行 —— 主运行行 `⏺ <描述> · <live 时长>`(5s tick 刷新)
 * + `+N`(其余运行中,折进计数)+ `unread N`(终态未投未消费);无任务清行。
 *
 * 行首符号(macos ⏺/其他 ●)。headless:noOpUIContext 的 setStatus 是 no-op,
 * 无需 mode 守卫。
 */

import type { SubTask } from "./tasks.ts";

/** footer 状态 key(footer.ts 据此排序拼接)。 */
export const SUBAGENT_STATUS_KEY = "subagents";

/** 状态行刷新 tick。 */
export const SUBAGENT_STATUS_TICK_MS = 5000;

/** 描述截断上限(单行预算)。 */
const DESCRIPTION_CAP = 48;

/** 行首圆点(darwin ⏺ / 其他 ●)。导出供测试按平台断言,不要写死符号。 */
export const SUBAGENT_STATUS_BULLET = process.platform === "darwin" ? "⏺" : "●";

/** `42s` / `1m 12s` / `1h 02m`(人类化口径,秒级截断)。 */
export function formatElapsed(ms: number): string {
	const total = Math.max(0, Math.round(ms / 1000));
	if (total < 60) return `${total}s`;
	if (total < 3600) {
		const m = Math.floor(total / 60);
		const s = total % 60;
		return s > 0 ? `${m}m ${s}s` : `${m}m`;
	}
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	return m > 0 ? `${h}h ${String(m).padStart(2, "0")}m` : `${h}h`;
}

/** 欠送判定:终态未投未消费(通知欠送)。 */
function isFreshTerminal(task: SubTask): boolean {
	return task.status !== "running" && task.deliveredAt === undefined && task.consumedAt === undefined;
}

/**
 * 注册表 → 单行状态文本:
 * - 有运行中:主行 = newest 运行任务 `⏺ <描述≤48> · <elapsed>`,其余运行
 *   折进 `+N`;未投终态追加 `unread N`
 * - 无运行中但有未投终态:仅 `unread N`
 * - 两者皆空 → undefined(setStatus(key, undefined) 清行)
 */
export function subagentStatusLine(tasks: Iterable<SubTask>, now: number): string | undefined {
	const list = Array.from(tasks).sort((a, b) => b.startedAt - a.startedAt);
	const running = list.filter((t) => t.status === "running");
	const unread = list.filter((t) => isFreshTerminal(t)).length;
	if (running.length === 0 && unread === 0) return undefined;

	const parts: string[] = [];
	if (running.length > 0) {
		const primary = running[0]!;
		const description =
			primary.description.length > DESCRIPTION_CAP
				? `${primary.description.slice(0, DESCRIPTION_CAP)}…`
				: primary.description;
		parts.push(`${SUBAGENT_STATUS_BULLET} ${description} · ${formatElapsed(Math.max(0, now - primary.startedAt))}`);
		if (running.length > 1) parts.push(`+${running.length - 1}`);
	}
	if (unread > 0) parts.push(`unread ${unread}`);
	return parts.join(" · ");
}
