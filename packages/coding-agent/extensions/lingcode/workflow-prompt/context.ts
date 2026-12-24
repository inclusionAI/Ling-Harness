/**
 * workflow-prompt 上下文构造:# Environment / gitStatus+Recent commits /
 * # Context management 三段动态上下文。
 *
 * 范围:仅注入环境上下文(setShell/cwd/model id/OS)与 git 状态;
 * 保留 model id 行 + worktree + Additional working dirs。
 *
 * 依赖自带(node:child_process/node:os),不引 coding-agent 内部 exec;纯函数 + 注入 deps 便于单测。
 */
import { execFile as execFileCb } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { version as osVersion, platform, release } from "node:os";
import { promisify } from "node:util";

const pExecFile = promisify(execFileCb);

// ---- 常量 ----
export const MAX_STATUS_CHARS = 2000;
export const MAX_RECENT_COMMITS = 5; // `git log --oneline -n 5`

export const CONTEXT_MANAGEMENT = `# Context management
When the conversation grows long, some or all of the current context is summarized; the summary, along with any remaining unsummarized context, is provided in the next context window so work can continue — you don't need to wrap up early or hand off mid-task.`;

// ---- 通用 ----
function isEnvTruthy(v: string | undefined): boolean {
	if (!v) return false;
	return /^(1|true|yes|on)$/i.test(v.trim());
}

function gitExe(): string {
	return process.env.GIT_EXECUTABLE ?? "git";
}

// 出错也返回 { stdout: "" }(preserveOutputOnError: false)
async function execFileNoThrow(file: string, args: string[], opts: { cwd?: string } = {}): Promise<{ stdout: string }> {
	try {
		const { stdout } = await pExecFile(file, args, { cwd: opts.cwd, maxBuffer: 10 * 1024 * 1024 });
		return { stdout };
	} catch {
		return { stdout: "" };
	}
}

// ---- git 采集 ----
async function getIsGit(cwd: string): Promise<boolean> {
	const { stdout } = await execFileNoThrow(gitExe(), ["rev-parse", "--is-inside-work-tree"], { cwd });
	return stdout.trim() === "true";
}

async function getBranch(cwd: string): Promise<string> {
	const { stdout } = await execFileNoThrow(gitExe(), ["rev-parse", "--abbrev-ref", "HEAD"], { cwd });
	return stdout.trim();
}

async function getDefaultBranch(cwd: string): Promise<string> {
	const { stdout } = await execFileNoThrow(gitExe(), ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], {
		cwd,
	});
	const parsed = stdout.trim().replace(/^origin\//, "");
	if (parsed && parsed !== "HEAD" && parsed !== "origin/HEAD") return parsed;
	for (const c of ["main", "master", "trunk", "develop"]) {
		const { stdout: r } = await execFileNoThrow(gitExe(), ["rev-parse", "--verify", `refs/heads/${c}`], { cwd });
		if (r.trim() !== "") return c;
	}
	return "main";
}

async function getGitUser(cwd: string): Promise<string> {
	const { stdout } = await execFileNoThrow(gitExe(), ["config", "user.name"], { cwd });
	return stdout.trim();
}

async function collectGitInfo(cwd: string): Promise<GitInfo> {
	const [branch, mainBranch, status, log, userName] = await Promise.all([
		getBranch(cwd),
		getDefaultBranch(cwd),
		execFileNoThrow(gitExe(), ["--no-optional-locks", "status", "--short"], { cwd }).then((r) => r.stdout.trim()),
		execFileNoThrow(gitExe(), ["--no-optional-locks", "log", "--oneline", "-n", String(MAX_RECENT_COMMITS)], {
			cwd,
		}).then((r) => r.stdout.trim()),
		getGitUser(cwd),
	]);
	return { branch, mainBranch, status, log, userName };
}

// ---- env helpers ----
async function getUnameSR(): Promise<string> {
	if (platform() === "win32") {
		return osVersion() || release() || "Windows";
	}
	try {
		const { stdout } = await pExecFile("uname", ["-s", "-r", "-m"]);
		return stdout.trim();
	} catch {
		return release() || platform();
	}
}

// Windows 提示用 Unix 语法
function getShellInfoLine(): string {
	if (platform() === "win32") {
		const pwsh = (process.env.SHELL ?? "").includes("pwsh") || Boolean(process.env.PSModulePath);
		return `Shell: ${pwsh ? "powershell" : "cmd"} (use Unix shell syntax, not Windows — e.g., /dev/null not NUL, forward slashes in paths)`;
	}
	const name = (process.env.SHELL ?? "").split("/").pop() || "bash";
	return `Shell: ${name}`;
}

// .git 是文件(指向 worktree)→ true;是目录(普通仓库)→ false
function isInWorktree(cwd: string): boolean {
	try {
		const dotGit = `${cwd}/.git`;
		if (!existsSync(dotGit)) return false;
		if (statSync(dotGit).isDirectory()) return false;
		const content = readFileSync(dotGit, "utf8");
		return content.startsWith("gitdir: ");
	} catch {
		return false;
	}
}

// ---- 类型 ----
export interface GitInfo {
	branch: string;
	mainBranch: string;
	status: string;
	log: string;
	userName: string;
}

export interface ContextDeps {
	cwd: string;
	modelId?: string;
	isGit: boolean;
	isWorktree: boolean;
	platform: string;
	unameSR: string;
	shellLine: string;
	additionalDirs: string[];
	git: GitInfo | null;
}

export interface CollectContextLike {
	cwd?: string;
	model?: { id?: string; modelId?: string; name?: string };
}

export interface CollectEventLike {
	systemPromptOptions?: { cwd?: string };
}

// ---- deps 采集(唯一带 I/O 的入口;可注入以便单测) ----
// 会话级缓存:同一个 cwd 只采集一次,快照不更新
const gitCache = new Map<string, Promise<GitInfo | null>>();

export async function collectContextDeps(ctx?: CollectContextLike, event?: CollectEventLike): Promise<ContextDeps> {
	// `cwd` 用会话/项目目录而非 `ctx.shellCwd`(live shell cwd):提示词 section 在会话内被缓存复用,
	// "Primary working directory" 的 live 读取只在会话首次装配时生效,
	// 之后直接取缓存 —— 只在 worktree 进出/resume/压缩时重建。env 块 =
	// 会话起始快照(提示词稳定优先,避免每次 Bash `cd` 就废掉整段提示词前缀缓存)。
	const cwd = ctx?.cwd ?? event?.systemPromptOptions?.cwd ?? process.cwd();
	const modelId = ctx?.model?.id ?? ctx?.model?.modelId ?? ctx?.model?.name ?? undefined;
	const disableGit = isEnvTruthy(process.env.LINGCODE_DISABLE_GIT_INSTRUCTIONS);
	const [isGit, unameSR] = await Promise.all([getIsGit(cwd), getUnameSR()]);

	let git: GitInfo | null = null;
	if (isGit && !disableGit) {
		let p = gitCache.get(cwd);
		if (!p) {
			p = collectGitInfo(cwd).catch(() => null);
			gitCache.set(cwd, p);
		}
		git = await p;
	}

	return {
		cwd,
		modelId,
		isGit,
		isWorktree: isInWorktree(cwd),
		platform: platform(),
		unameSR,
		shellLine: getShellInfoLine(),
		additionalDirs: [],
		git,
	};
}

// ---- 纯构造器 ----
// 数组项加 `  - `、字符串项加 ` - ` 前缀
function prependBullets(items: Array<string | string[]>): string[] {
	return items.flatMap((item) => (Array.isArray(item) ? item.map((sub) => `  - ${sub}`) : [` - ${item}`]));
}

/** 环境信息段构造 */
export function buildEnvironmentSection(d: ContextDeps): string {
	const envItems = [
		`Primary working directory: ${d.cwd}`,
		d.isWorktree
			? "This is a git worktree — an isolated copy of the repository. Run all commands from this directory. Do NOT `cd` to the original repository root."
			: null,
		[`Is a git repository: ${d.isGit}`],
		d.additionalDirs.length > 0 ? "Additional working directories:" : null,
		d.additionalDirs.length > 0 ? d.additionalDirs : null,
		`Platform: ${d.platform}`,
		d.shellLine,
		`OS Version: ${d.unameSR}`,
		d.modelId ? `You are powered by the model ${d.modelId}.` : null,
	].filter((x) => x !== null) as Array<string | string[]>;

	return ["# Environment", "You have been invoked in the following environment: ", ...prependBullets(envItems)].join(
		"\n",
	);
}

/** git 状态段构造 */
export function buildGitStatusSection(g: GitInfo): string {
	const truncatedStatus =
		g.status.length > MAX_STATUS_CHARS
			? `${g.status.substring(0, MAX_STATUS_CHARS)}\n... (truncated because it exceeds 2k characters. If you need more information, run "git status" using BashTool)`
			: g.status;
	return [
		"This is the git status at the start of the conversation. Note that this status is a snapshot in time, and will not update during the conversation.",
		`Current branch: ${g.branch}`,
		`Main branch (you will usually use this for PRs): ${g.mainBranch}`,
		...(g.userName ? [`Git user: ${g.userName}`] : []),
		`Status:\n${truncatedStatus || "(clean)"}`,
		`Recent commits:\n${g.log}`,
	].join("\n\n");
}

export interface AssembleParts {
	gitStatusBlock: string | null;
	environmentBlock: string | null;
	recommendedWorkflow: string;
}

/** 组装:base → # Environment → # Context management → gitStatus(底部)→ Recommended Workflow(末尾)。
 *  gitStatus 放在底部(Recommended Workflow 之前),让 Recommended Workflow 仍占
 *  最末位(模型最后看到工作流指引)。 */
export function assembleSystemPrompt(base: string, parts: AssembleParts): string {
	return [base, parts.environmentBlock, CONTEXT_MANAGEMENT, parts.gitStatusBlock, parts.recommendedWorkflow]
		.filter((x) => x !== null && x !== "")
		.join("\n\n");
}
