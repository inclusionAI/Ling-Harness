import type { Usage } from "@earendil-works/pi-ai/compat";
import type { SessionEntry } from "./session-manager.ts";

export interface UsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

export function createUsageTotals(): UsageTotals {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
	};
}

export function addUsageToTotals(totals: UsageTotals, usage: Usage): void {
	totals.input += usage.input;
	totals.output += usage.output;
	totals.cacheRead += usage.cacheRead;
	totals.cacheWrite += usage.cacheWrite;
	totals.cost += usage.cost.total;
}

/**
 * One pass over a session's entries: usage totals, the latest prompt cache hit rate, and the
 * message counters `/stats` reports. `AgentSession.getSessionStats()` (the `/stats` and RPC source)
 * and the interactive footer both read this, so the aggregation rules exist once instead of twice.
 */
export interface SessionUsageScan {
	usageTotals: UsageTotals;
	/** Cache read share of the newest assistant prompt, or undefined before the first one. */
	latestCacheHitRate: number | undefined;
	userMessages: number;
	assistantMessages: number;
	toolResults: number;
	totalMessages: number;
	toolCalls: number;
}

const TOOL_CALL_TYPE = "toolCall";

export function scanSessionUsage(entries: readonly SessionEntry[]): SessionUsageScan {
	const scan: SessionUsageScan = {
		usageTotals: createUsageTotals(),
		latestCacheHitRate: undefined,
		userMessages: 0,
		assistantMessages: 0,
		toolResults: 0,
		totalMessages: 0,
		toolCalls: 0,
	};

	for (const entry of entries) {
		if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
			addUsageToTotals(scan.usageTotals, entry.usage);
		}
		if (entry.type !== "message") continue;
		scan.totalMessages++;
		const message = entry.message;
		if (message.role === "user") {
			scan.userMessages++;
		} else if (message.role === "toolResult") {
			scan.toolResults++;
			if (message.usage) addUsageToTotals(scan.usageTotals, message.usage);
		} else if (message.role === "assistant") {
			scan.assistantMessages++;
			if (Array.isArray(message.content)) {
				scan.toolCalls += message.content.filter((content) => content.type === TOOL_CALL_TYPE).length;
			}
			const promptTokens = message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;
			scan.latestCacheHitRate = promptTokens > 0 ? (message.usage.cacheRead / promptTokens) * 100 : undefined;
			addUsageToTotals(scan.usageTotals, message.usage);
		}
	}

	return scan;
}

export interface UsageCostBreakdownEntry {
	key: string;
	cost: number;
	tokens: number;
}

/** Group attributable assistant usage by model and all other usage into a separate bucket. */
export function getUsageCostBreakdown(entries: SessionEntry[]): UsageCostBreakdownEntry[] {
	const totalsByKey = new Map<string, UsageTotals>();

	for (const entry of entries) {
		let key: string | undefined;
		let usage: Usage | undefined;
		if (entry.type === "message" && entry.message.role === "assistant") {
			key = `${entry.message.provider}/${entry.message.responseModel ?? entry.message.model}`;
			usage = entry.message.usage;
		} else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage) {
			key = "Tools/summaries";
			usage = entry.message.usage;
		} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
			key = "Tools/summaries";
			usage = entry.usage;
		}
		if (!key || !usage) continue;

		let totals = totalsByKey.get(key);
		if (!totals) {
			totals = createUsageTotals();
			totalsByKey.set(key, totals);
		}
		addUsageToTotals(totals, usage);
	}

	return Array.from(totalsByKey, ([key, totals]) => ({
		key,
		cost: totals.cost,
		tokens: totals.input + totals.output + totals.cacheRead + totals.cacheWrite,
	}))
		.filter((entry) => entry.cost > 0 || entry.tokens > 0)
		.sort((a, b) => b.cost - a.cost);
}
