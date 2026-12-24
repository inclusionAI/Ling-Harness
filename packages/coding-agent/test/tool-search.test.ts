import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { createCodemodeDescription } from "../src/extensions/codemode/tool.ts";
import {
	Bm25Ranker,
	createToolSearchDocument,
	createToolSearchToolDefinition,
	type ToolSearchToolSession,
	tokenize,
} from "../src/extensions/tool-search/tool.ts";

function tool(name: string, description: string, properties: Record<string, unknown> = {}): AgentTool {
	return {
		name,
		label: name,
		description,
		parameters: Type.Unsafe({ type: "object", properties }),
		execute: async () => ({ content: [], details: undefined }),
	};
}

describe("tokenize", () => {
	it("splits camelCase and snake_case, drops stop words, and folds plurals", () => {
		expect(tokenize("listIssues for the GitHub_repo")).toEqual(["list", "issue", "git", "hub", "repo"]);
		expect(tokenize("searches queries HTTPServer")).toEqual(["search", "query", "http", "server"]);
	});

	it("indexes CJK runs as overlapping bigrams", () => {
		expect(tokenize("批量查询线上工单")).toEqual(["批量", "量查", "查询", "询线", "线上", "上工", "工单"]);
		expect(tokenize("工单")).toEqual(["工单"]);
		expect(tokenize("查")).toEqual(["查"]);
	});
});

describe("Bm25Ranker", () => {
	const tools = [
		tool("docs__list_issues", "List issues in a repository.", {
			state: { type: "string", description: "open or closed" },
		}),
		tool("docs__create_pull_request", "Open a pull request."),
		tool("linear__search_issues", "Search Linear issues by text."),
		tool("docs__search", "Search the documentation."),
	];
	const documents = tools.map((entry) => createToolSearchDocument(entry));

	it("ranks by term relevance and respects the limit", () => {
		const ranker = new Bm25Ranker();
		expect(ranker.rank("issue", documents, 8).map((match) => match.name)).toEqual([
			"linear__search_issues",
			"docs__list_issues",
		]);
		expect(ranker.rank("pull requests", documents, 8)[0]!.name).toBe("docs__create_pull_request");
		expect(ranker.rank("search", documents, 1)).toHaveLength(1);
		// Property names and descriptions are searchable.
		expect(ranker.rank("closed", documents, 8).map((match) => match.name)).toEqual(["docs__list_issues"]);
	});

	it("returns nothing for unknown or empty queries", () => {
		const ranker = new Bm25Ranker();
		expect(ranker.rank("kubernetes", documents, 8)).toEqual([]);
		expect(ranker.rank("the", documents, 8)).toEqual([]);
	});

	it("ranks tools by Chinese metadata (no spaces to split on)", () => {
		const chinese = [tool("tickets__query", "批量查询线上工单"), tool("deploy", "发布服务")].map(
			createToolSearchDocument,
		);
		const ranker = new Bm25Ranker();
		expect(ranker.rank("工单", chinese, 8).map((match) => match.name)).toEqual(["tickets__query"]);
		expect(ranker.rank("发布", chinese, 8).map((match) => match.name)).toEqual(["deploy"]);
	});
});

describe("tool_search", () => {
	it("loads the matching codemode/deferred tools and leaves direct tools alone", async () => {
		const setActiveTools = vi.fn();
		const api: ToolSearchToolSession = {
			getActiveTools: () => ["Read"],
			getAllTools: () => [
				{ name: "Read", description: "Read a file.", parameters: {}, exposure: "direct" },
				{
					name: "docs_search",
					description: "Search the internal documentation.",
					parameters: {},
					exposure: "deferred",
				},
				{ name: "deploy", description: "Deploy the service.", parameters: {}, exposure: "codemode" },
			],
			setActiveTools,
		};
		const definition = createToolSearchToolDefinition({ tools: api });
		const result = await definition.execute(
			"search-1",
			{ query: "documentation search" },
			undefined,
			undefined,
			undefined as never,
		);
		expect(result.content[0]).toMatchObject({ type: "text" });
		const text = (result.content[0] as { text: string }).text;
		expect(text).toContain("docs_search");
		expect(result.details.loaded).toEqual(["docs_search"]);
		expect(setActiveTools).toHaveBeenCalledWith(["Read", "docs_search"]);
	});

	it("rejects an empty query the same way as searchTools()", async () => {
		const definition = createToolSearchToolDefinition();
		await expect(
			definition.execute("search-empty", { query: "   " }, undefined, undefined, undefined as never),
		).rejects.toThrow("query must not be empty");
	});

	it("reports when nothing matches", async () => {
		const api: ToolSearchToolSession = {
			getActiveTools: () => [],
			getAllTools: () => [{ name: "deploy", description: "Deploy.", parameters: {}, exposure: "codemode" }],
			setActiveTools: vi.fn(),
		};
		const definition = createToolSearchToolDefinition({ tools: api });
		const result = await definition.execute(
			"search-2",
			{ query: "kubernetes" },
			undefined,
			undefined,
			undefined as never,
		);
		expect((result.content[0] as { text: string }).text).toBe("No matching tools found.");
		expect(result.details.loaded).toEqual([]);
		expect(api.setActiveTools).not.toHaveBeenCalled();
	});
});

describe("codemode description catalog", () => {
	const plain = tool("read_notes", "Read notes.");
	const extra = ["a", "b", "c"].map((suffix) => tool(`server__${suffix}`, `Server tool ${suffix}.`));
	const all = [plain, ...extra];

	it("lists every non-deferred tool without a budget", () => {
		const description = createCodemodeDescription(all);
		expect(description).toContain("Nested tools:");
		expect(description).toContain("### `read_notes`");
		expect(description).toContain("### `server__a`");
		expect(description).toContain("`await searchTools(query, { limit? })`");
		expect(description).toContain("`await describeTool(name)`");
	});

	it("drops sections that do not fit the budget and stays deterministic", () => {
		const description = createCodemodeDescription(all, { inlineBudget: 40 });
		expect(description).toContain("### `read_notes`");
		expect(description).not.toContain("### `server__c`");
		expect(createCodemodeDescription(all, { inlineBudget: 40 })).toBe(description);
	});

	it("leaves deferred tools out entirely", () => {
		const deferred = new Set(extra.map((entry) => entry.name));
		const description = createCodemodeDescription(all, { deferred });
		expect(description).not.toContain("server__");
		expect(description).toBe(createCodemodeDescription([plain]));
	});
});
