import { visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import type { ReadonlyFooterDataProvider } from "../src/core/footer-data-provider.ts";
import type { SessionEntry } from "../src/core/session-manager.ts";
import { scanSessionUsage } from "../src/core/usage-totals.ts";
import { FooterComponent, formatCwdForFooter, formatTokens } from "../src/modes/interactive/components/footer.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

type AssistantUsage = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: { total: number };
};

function createSession(options: {
	sessionName: string;
	modelId?: string;
	provider?: string;
	reasoning?: boolean;
	thinkingLevel?: string;
	usage?: AssistantUsage;
	branchUsage?: AssistantUsage;
	compactionUsage?: AssistantUsage;
	toolUsage?: AssistantUsage;
	usingSubscription?: boolean;
	/** 会话起始目录(header 里的 cwd)。 */
	sessionCwd?: string;
	/** 实时 shell cwd(footer 显示它)。 */
	shellCwd?: string;
}): AgentSession {
	const usage = options.usage;
	const entries: Array<Record<string, unknown>> = [];

	if (usage !== undefined) {
		entries.push({
			type: "message",
			message: {
				role: "assistant",
				usage,
			},
		});
	}

	if (options.branchUsage !== undefined) {
		entries.push({
			type: "branch_summary",
			usage: options.branchUsage,
		});
	}

	if (options.compactionUsage !== undefined) {
		entries.push({
			type: "compaction",
			usage: options.compactionUsage,
		});
	}

	if (options.toolUsage !== undefined) {
		entries.push({
			type: "message",
			message: {
				role: "toolResult",
				usage: options.toolUsage,
			},
		});
	}

	const session = {
		state: {
			model: {
				id: options.modelId ?? "test-model",
				provider: options.provider ?? "test",
				contextWindow: 200_000,
				reasoning: options.reasoning ?? false,
			},
			thinkingLevel: options.thinkingLevel ?? "off",
		},
		sessionManager: {
			getEntries: () => entries,
			getEntryCount: () => entries.length,
			getSessionId: () => "test-session",
			getLeafId: () => null,
			getSessionName: () => options.sessionName,
			getCwd: () => options.sessionCwd ?? "/tmp/project",
		},
		// footer 显示实时 shell cwd,不再读 sessionManager.getCwd()
		shellCwd: options.shellCwd ?? "/tmp/project",
		getContextUsage: () => ({ contextWindow: 200_000, percent: 12.3 }),
		modelRuntime: {
			isUsingSubscription: () => options.usingSubscription ?? false,
		},
	};

	return session as unknown as AgentSession;
}

function createFooterData(providerCount: number): ReadonlyFooterDataProvider {
	const provider = {
		getGitBranch: () => "main",
		getExtensionStatuses: () => new Map<string, string>(),
		getAvailableProviderCount: () => providerCount,
		onBranchChange: (callback: () => void) => {
			void callback;
			return () => {};
		},
	};

	return provider;
}

describe("formatCwdForFooter", () => {
	it("does not abbreviate sibling paths that share the home prefix", () => {
		expect(formatCwdForFooter("/home/user2", "/home/user")).toBe("/home/user2");
	});

	it("abbreviates the home directory and descendants", () => {
		expect(formatCwdForFooter("/home/user", "/home/user")).toBe("~");
		expect(formatCwdForFooter("/home/user/project", "/home/user")).toBe("~/project");
	});
});

describe("FooterComponent width handling", () => {
	beforeAll(() => {
		initTheme(undefined, false);
	});

	it("keeps all lines within width for wide session names", () => {
		const width = 93;
		const session = createSession({ sessionName: "한글".repeat(30) });
		const footer = new FooterComponent(session, createFooterData(1));

		const lines = footer.render(width);
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	});

	it("keeps stats line within width for wide model and provider names", () => {
		const width = 60;
		const session = createSession({
			sessionName: "",
			modelId: "模".repeat(30),
			provider: "공급자",
			reasoning: true,
			thinkingLevel: "high",
			usage: {
				input: 12_345,
				output: 6_789,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 1.234 },
			},
		});
		const footer = new FooterComponent(session, createFooterData(2));

		const lines = footer.render(width);
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	});

	it("includes summary and tool result usage in the total cost", () => {
		const session = createSession({
			sessionName: "",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 0.5 },
			},
			branchUsage: {
				input: 20,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 0.25 },
			},
			compactionUsage: {
				input: 5,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 0.125 },
			},
			toolUsage: {
				input: 15,
				output: 3,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 0.375 },
			},
		});
		const footer = new FooterComponent(session, createFooterData(1));

		const statsLine = stripAnsi(footer.render(120)[1]);
		expect(statsLine).toContain("$1.250");
	});

	it("shows the latest cache hit rate when cache usage is present", () => {
		const session = createSession({
			sessionName: "",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 50,
				cacheWrite: 50,
				cost: { total: 0.001 },
			},
		});
		const footer = new FooterComponent(session, createFooterData(1));

		const statsLine = stripAnsi(footer.render(120)[1]);
		expect(statsLine).toContain("CH25.0%");
	});

	it("marks Kimi Coding costs as subscription estimates", () => {
		const session = createSession({
			sessionName: "",
			provider: "kimi-coding",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 1.234 },
			},
		});
		const footer = new FooterComponent(session, createFooterData(1));

		expect(stripAnsi(footer.render(120)[1])).toContain("$1.234 (sub)");
	});

	it("marks explicitly identified subscription auth", () => {
		const session = createSession({ sessionName: "", provider: "anthropic", usingSubscription: true });
		const footer = new FooterComponent(session, createFooterData(1));

		expect(stripAnsi(footer.render(120)[1])).toContain("$0.000 (sub)");
	});

	it("shows the live shell cwd instead of the session directory", () => {
		const session = createSession({
			sessionName: "",
			sessionCwd: "/tmp/session-root",
			shellCwd: "/tmp/session-root/sub",
		});
		const footer = new FooterComponent(session, createFooterData(1));
		const pwdLine = stripAnsi(footer.render(120)[0]);

		expect(pwdLine).toContain("/tmp/session-root/sub");
	});

	it("does not mark generic OAuth sign-in as a subscription", () => {
		const session = createSession({
			sessionName: "",
			provider: "openrouter",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 1.234 },
			},
		});
		const footer = new FooterComponent(session, createFooterData(1));
		const stats = stripAnsi(footer.render(120)[1]);

		expect(stats).toContain("$1.234");
		expect(stats).not.toContain("(sub)");
	});

	it("reads the session name once per session state, not once per frame", () => {
		const session = createSession({ sessionName: "named session" });
		const getSessionName = vi.spyOn(session.sessionManager, "getSessionName");
		const footer = new FooterComponent(session, createFooterData(1));

		const first = stripAnsi(footer.render(120)[0]);
		footer.render(120);
		footer.render(100);
		expect(getSessionName).toHaveBeenCalledTimes(1);
		expect(first).toContain("named session");

		// 追加一条 entry(缓存键里的 entryCount 变化)后重新读取。
		session.sessionManager.getEntries().push({
			type: "message",
			id: "usage-3",
			parentId: null,
			timestamp: "",
			message: {
				role: "assistant",
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		} as unknown as SessionEntry);
		footer.render(120);

		expect(getSessionName).toHaveBeenCalledTimes(2);
	});

	it("renders the totals of the shared session scan that /stats uses", () => {
		const session = createSession({
			sessionName: "",
			usage: { input: 12_345, output: 6_789, cacheRead: 4_000, cacheWrite: 0, cost: { total: 1.234 } },
			toolUsage: { input: 1_000, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0.1 } },
		});
		const footer = new FooterComponent(session, createFooterData(1));
		const scan = scanSessionUsage(session.sessionManager.getEntries());
		const stats = stripAnsi(footer.render(120)[1]);

		expect(stats).toContain(`↑${formatTokens(scan.usageTotals.input)}`);
		expect(stats).toContain(`↓${formatTokens(scan.usageTotals.output)}`);
		expect(stats).toContain(`CH${scan.latestCacheHitRate!.toFixed(1)}%`);
		expect(stats).toContain(`$${scan.usageTotals.cost.toFixed(3)}`);
	});

	it("scans session entries once per session state, not once per frame", () => {
		const session = createSession({
			sessionName: "",
			usage: {
				input: 1_000,
				output: 100,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 0.5 },
			},
		});
		const entries = session.sessionManager.getEntries();
		const getEntries = vi.spyOn(session.sessionManager, "getEntries");
		const footer = new FooterComponent(session, createFooterData(1));

		const first = footer.render(120);
		footer.render(120);
		footer.render(100);
		expect(getEntries).toHaveBeenCalledTimes(1);

		// 会话追加一条 entry:entryCount 变化,必须重算,而不是继续用旧统计。
		entries.push({
			type: "message",
			id: "usage-2",
			parentId: null,
			timestamp: "",
			message: {
				role: "assistant",
				usage: {
					input: 4_000,
					output: 200,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 4_200,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
				},
			},
		} as unknown as SessionEntry);
		const second = footer.render(120);

		expect(getEntries).toHaveBeenCalledTimes(2);
		expect(stripAnsi(second[1])).not.toBe(stripAnsi(first[1]));
	});
});
