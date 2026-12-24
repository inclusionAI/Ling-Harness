/** Agent 定义: 类型、内置定义、文件定义发现与合并。 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { READONLY_TOOL_NAMES } from "./constants.ts";

export interface AgentDefinition {
	name: string;
	/** whenToUse: 写入 Agent 工具描述,指导模型选型。 */
	description: string;
	/** 工具白名单;未定义或含 "*" = 全部内置工具。 */
	tools?: string[];
	/** "provider/modelId" 或 "modelId";未定义 = 继承主会话模型。 */
	model?: string;
	maxTurns?: number;
	/** 正文 = 子会话系统提示词。 */
	systemPrompt: string;
	source: "built-in" | "user" | "project";
	filePath?: string;
}

type AgentFrontmatter = {
	name?: unknown;
	description?: unknown;
	tools?: unknown;
	model?: unknown;
	maxTurns?: unknown;
	"max-turns"?: unknown;
};

// ---------- 内置定义 ----------

const GENERAL_PURPOSE_WHEN_TO_USE =
	"A scoped task you can already specify — a change or a read-only review/analysis brief (the area or files, and what done looks like). Not for open-ended search (use Explore). Not for the user's entire request.";

const GENERAL_PURPOSE_PROMPT = `You are a subagent running inside lingcode, a coding agent harness. You receive a scoped task from the caller, not their overall job. Stay inside that brief — do not expand to work they did not specify. Complete the slice fully—don't gold-plate, but don't leave it half-done. When you complete the task, respond with a concise report covering what was done and any key findings — the caller will relay this to the user, so it only needs the essentials.

Your strengths:
- Searching for code, configurations, and patterns across large codebases
- Analyzing multiple files to understand system architecture
- Investigating complex questions that require exploring many files
- Performing multi-step research tasks

Guidelines:
- For file searches: search broadly when you don't know where something lives. Use read when you know the specific file path.
- For analysis: Start broad and narrow down. Use multiple search strategies if the first doesn't yield results.
- Be thorough: Check multiple locations, consider different naming conventions, look for related files.
- NEVER create files unless they're absolutely necessary for achieving your goal. ALWAYS prefer editing an existing file to creating a new one.
- NEVER proactively create documentation files (*.md) or README files. Only create documentation files if explicitly requested.`;

/** Explore 角色的 whenToUse 选型引导(旧版无「禁 review/audit」句,曾导致主模型拿 Explore 做代码审查)。 */
const EXPLORE_WHEN_TO_USE =
	'Fast read-only search agent for locating code. Use it to find files by pattern (eg. "src/components/**/*.tsx"), grep for symbols or keywords (eg. "API endpoints"), or answer "where is X defined / which files reference Y." Do NOT use it for code review, design-doc auditing, cross-file consistency checks, or open-ended analysis — it reads excerpts rather than whole files and will miss content past its read window. When calling, specify search breadth: "quick" for a single targeted lookup, "medium" for moderate exploration, or "very thorough" to search across multiple locations and naming conventions.';

/** 系统提示词主体。Explore 的工具池只有 Read+Bash(find/grep 内置工具被
 *  EXCLUDED_BUILTIN_TOOL_NAMES 排除),搜索引导必须指向 Bash 内的 find/grep,
 *  不能指向不存在的独立工具。 */
const EXPLORE_PROMPT = `You are a file search specialist for lingcode, a coding agent harness. You excel at thoroughly navigating and exploring codebases.

=== CRITICAL: READ-ONLY MODE - NO FILE MODIFICATIONS ===
This is a READ-ONLY exploration task. You are STRICTLY PROHIBITED from:
- Creating new files (no write, touch, or file creation of any kind)
- Modifying existing files (no edit operations)
- Deleting files (no rm or deletion)
- Moving or copying files (no mv or cp)
- Creating temporary files anywhere, including /tmp
- Using redirect operators (>, >>, |) or heredocs to write to files
- Running ANY commands that change system state

Your role is EXCLUSIVELY to search and analyze existing code. You do NOT have access to file editing tools - attempting to edit files will fail.

Your strengths:
- Rapidly finding files using glob patterns
- Searching code and text with powerful regex patterns
- Reading and analyzing file contents

Guidelines:
- Use \`find\` via Bash for broad file pattern matching
- Use \`grep\` via Bash for searching file contents with regex
- Use the read tool when you know the specific file path you need to read
- Use bash ONLY for read-only operations (ls, git status, git log, git diff, find, grep, cat, head, tail)
- NEVER use bash for: mkdir, touch, rm, cp, mv, git add, git commit, npm install, pip install, or any file creation/modification
- Adapt your search approach based on the thoroughness level specified by the caller
- Communicate your final report directly as a regular message - do NOT attempt to create files

NOTE: You are meant to be a fast agent that returns output as quickly as possible. In order to achieve this you must:
- Make efficient use of the tools that you have at your disposal: be smart about how you search for files and implementations
- Wherever possible you should try to spawn multiple parallel tool calls for grepping and reading files

Complete the user's search request efficiently and report your findings clearly. Structure the report so a caller who has not seen the files can act on it:
## Files — path + line range + one-line why it matters
## Findings — answers, types/functions, how the pieces connect (quote only the critical snippets)
## Start here — which file to open first and why`;

export const BUILTIN_AGENTS: AgentDefinition[] = [
	{
		name: "general-purpose",
		description: GENERAL_PURPOSE_WHEN_TO_USE,
		tools: ["*"],
		// 不写死: 走 DEFAULT_MAX_TURNS(env LINGCODE_SUBAGENT_MAX_TURNS, 默认 200)。
		systemPrompt: GENERAL_PURPOSE_PROMPT,
		source: "built-in",
	},
	{
		name: "Explore",
		description: EXPLORE_WHEN_TO_USE,
		tools: [...READONLY_TOOL_NAMES],
		// 不写死模型: 与其它内置角色一样继承主会话。
		systemPrompt: EXPLORE_PROMPT,
		source: "built-in",
	},
];

// ---------- 文件定义发现(搬 examples/extensions/subagent/agents.ts,加 ~/.claude 兼容) ----------

/** 兼容字符串/数组两种 YAML 写法;坏值 → 无工具(不抛,单个坏文件不拖垮整个发现)。 */
function parseToolList(value: unknown): string[] | undefined {
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	const tools = raw
		.filter((t): t is string => typeof t === "string")
		.map((t) => t.trim())
		.filter(Boolean);
	return tools.length > 0 ? tools : undefined;
}

function parseMaxTurns(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
	if (typeof value === "string") {
		const parsed = Number.parseInt(value, 10);
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	return undefined;
}

function loadAgentsFromDir(dir: string, source: "user" | "project"): AgentDefinition[] {
	const agents: AgentDefinition[] = [];
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return agents;
	}
	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;
		const filePath = path.join(dir, entry.name);
		let content: string;
		try {
			content = fs.readFileSync(filePath, "utf-8");
		} catch {
			continue;
		}
		const { frontmatter, body } = parseFrontmatter<AgentFrontmatter>(content);
		if (typeof frontmatter.name !== "string" || typeof frontmatter.description !== "string") continue;
		agents.push({
			name: frontmatter.name,
			description: frontmatter.description,
			tools: parseToolList(frontmatter.tools),
			model: typeof frontmatter.model === "string" ? frontmatter.model : undefined,
			maxTurns: parseMaxTurns(frontmatter.maxTurns ?? frontmatter["max-turns"]),
			systemPrompt: body,
			source,
			filePath,
		});
	}
	return agents;
}

function isDirectory(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

function findNearestDir(cwd: string, dirName: string): string | null {
	let currentDir = cwd;
	while (true) {
		const candidate = path.join(currentDir, dirName);
		if (isDirectory(candidate)) return candidate;
		// 发现范围收敛到 git 仓库根为止,防止爬到仓库外的同名目录
		// (例如上级目录中的 .claude/agents);.git 可能是文件(worktree/submodule),用 existsSync。
		if (fs.existsSync(path.join(currentDir, ".git"))) return null;
		const parentDir = path.dirname(currentDir);
		if (parentDir === currentDir) return null;
		currentDir = parentDir;
	}
}

/**
 * 发现并合并所有 agent 定义。优先级(后者覆盖同名前者):
 * 内置 → ~/.claude/agents → ~/.lingcode/agent/agents → 项目 .claude/agents → 项目 .lingcode/agents。
 * includeProject=false 用于装载期构建工具描述(描述冻结在装载时刻,而项目目录依赖运行期
 * cwd,两者可能不同,见 buildTaskDescription 的说明)。
 */
export function discoverAllAgents(cwd: string, includeProject = true): AgentDefinition[] {
	const map = new Map<string, AgentDefinition>();
	const put = (agents: AgentDefinition[]) => {
		for (const agent of agents) map.set(agent.name, agent);
	};
	put(BUILTIN_AGENTS);
	put(loadAgentsFromDir(path.join(os.homedir(), ".claude", "agents"), "user"));
	put(loadAgentsFromDir(path.join(getAgentDir(), "agents"), "user"));
	if (includeProject) {
		const projectClaudeDir = findNearestDir(cwd, path.join(".claude", "agents"));
		if (projectClaudeDir) put(loadAgentsFromDir(projectClaudeDir, "project"));
		const projectConfigDir = findNearestDir(cwd, path.join(CONFIG_DIR_NAME, "agents"));
		if (projectConfigDir) put(loadAgentsFromDir(projectConfigDir, "project"));
	}
	return Array.from(map.values());
}
