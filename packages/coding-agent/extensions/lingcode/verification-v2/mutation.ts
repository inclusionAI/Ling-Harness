/** mutation 检查:worktree + HEAD sha 双轨 + 产物噪声名单。
 *
 * 用途只有一个:审计员自己改了工作区或提交了东西 → 记 VERIFIER_MUTATION 并 blocked。
 * 不做 delta restore(那属于旧版判决语义,已移除)。
 *
 * 两个必须守住的点来自此前的 verify-snapshot 实现(路径锚仓根 / 噪声名单):
 * - **路径基准锚仓根**:cwd 可能是仓子目录,`status --porcelain` 恒仓根相对,而
 *   `ls-files --others` 是 cwd 相对且只覆盖当前子树 —— 不锚根会漏掉子树外的 untracked;
 *   引号路径必须解码(见 QUOTE_PATH_OFF / unquotePath),否则噪声名单与消息都会拿到转义形式。
 * - **产物噪声名单**:验证员跑一次项目测试/构建就会产生 coverage/ 之类副产物,名单外一律
 *   当 mutation 会把无辜复核判死。名单本体已迁 workspace.ts 共享(git/snapshot 两模式同用,
 *   避免两份名单各自漂移),边界两侧都有测试。
 *
 * 双模式:git 工作区走 porcelain/HEAD 双轨(**行为不变**);非 git 工作区走 workspace.ts 的
 * manifest 前后差集(分辨率 = path+size+mtime,内容同而元数据变了的 known-miss 在 workspace.ts
 * 注释里)。快照模式下 MutationResult 的字段语义:addedUntracked=新建、removedUntracked=删除、
 * changedTracked=修改(沿用 git 词汇,消费方 index 只做三列表拼接与展示)。
 */

import { execFileSync } from "node:child_process";
import { captureWorkspaceManifest, diffManifests, isNoisePath, type WorkspaceManifest } from "./workspace.ts";

export interface GitMutationSnapshot {
	mode: "git";
	/** 工作树根(`rev-parse --show-toplevel`);porcelain 与 ls-files 的路径基准都锚在这里。 */
	root: string;
	headSha: string;
	statusLines: string[];
	untracked: string[];
}

/** 非 git 工作区:审计前拍的 manifest(相对 cwd)。 */
export interface ManifestMutationSnapshot {
	mode: "snapshot";
	cwd: string;
	manifest: WorkspaceManifest;
}

export type MutationSnapshot = GitMutationSnapshot | ManifestMutationSnapshot;

export interface MutationResult {
	mutated: boolean;
	headChanged: boolean;
	changedTracked: string[];
	addedUntracked: string[];
	removedUntracked: string[];
}

function git(cwd: string, args: readonly string[]): string {
	return execFileSync("git", [...args], {
		cwd,
		encoding: "utf-8",
		stdio: ["ignore", "pipe", "ignore"],
	}).toString();
}

function tryGit(cwd: string, args: readonly string[]): string | undefined {
	try {
		return git(cwd, args);
	} catch {
		return undefined;
	}
}

/** 抖动目录与产物文件名单见 workspace.ts(两模式共享的单一来源)。 */

/** 路径列表命令统一关掉 core.quotePath:非 ASCII 路径原样输出,剩下的引号/反斜杠是 JSON 形式。
 *  否则 git 会写成 `"w\303\251ird.txt"` 的八进制转义,不是 JSON,解码与噪声匹配都会拿到转义串。 */
const QUOTE_PATH_OFF = ["-c", "core.quotePath=false"] as const;

/** git 的引号路径是 JSON 兼容形式(`\"` / `\\` / 空格整体加引号);解析失败按字面去首尾引号兜底。 */
function unquotePath(raw: string): string {
	const p = raw.trim();
	if (!p.startsWith('"') || !p.endsWith('"')) return p;
	try {
		return JSON.parse(p) as string;
	} catch {
		return p.slice(1, -1);
	}
}

/** 解析 `git status --porcelain` → Map<path, {xy, untracked}>。处理 rename(`orig -> path`)与引号路径。 */
function parsePorcelain(text: string): Map<string, { xy: string; untracked: boolean }> {
	const m = new Map<string, { xy: string; untracked: boolean }>();
	for (const line of text.split("\n")) {
		if (line.length < 3) continue;
		const xy = line.slice(0, 2);
		const field = line.slice(3);
		const arrow = field.indexOf(" -> ");
		const raw = arrow >= 0 ? field.slice(arrow + 4) : field;
		const p = unquotePath(raw);
		if (!p) continue;
		m.set(p, { xy, untracked: xy === "??" });
	}
	return m;
}

/** 快照:git 工作区走 porcelain/HEAD 双轨(根不可解析才 undefined;**非 git 不再是 undefined**
 *  —— 返回 manifest 快照,交由 detectMutation 的 snapshot 分支前后比对)。 */
export function captureMutationSnapshot(cwd: string): MutationSnapshot | undefined {
	if (tryGit(cwd, ["rev-parse", "--is-inside-work-tree"])?.trim() !== "true") {
		return { mode: "snapshot", cwd, manifest: captureWorkspaceManifest(cwd).manifest };
	}
	const root = tryGit(cwd, ["rev-parse", "--show-toplevel"])?.trim();
	if (!root) return undefined;
	const headSha = tryGit(root, ["rev-parse", "HEAD"])?.trim() ?? "";
	const statusLines = (tryGit(root, [...QUOTE_PATH_OFF, "status", "--porcelain"]) ?? "")
		.split("\n")
		.map((line) => line.trimEnd())
		.filter(Boolean);
	const untracked = (tryGit(root, [...QUOTE_PATH_OFF, "ls-files", "--others", "--exclude-standard"]) ?? "")
		.split("\n")
		.map((line) => unquotePath(line))
		.filter(Boolean);
	return { mode: "git", root, headSha, statusLines, untracked };
}

/** 对比 pre 快照与当前情况(git 分支 post 快照锚在 pre.root,不再收调用方 cwd;
 *  snapshot 分支在 pre.cwd 重拍 manifest 做差集)。 */
export function detectMutation(pre: MutationSnapshot | undefined): MutationResult {
	const empty: MutationResult = {
		mutated: false,
		headChanged: false,
		changedTracked: [],
		addedUntracked: [],
		removedUntracked: [],
	};
	if (!pre) return empty;
	if (pre.mode === "snapshot") {
		// 差集复用 workspace.diffManifests(此处曾逐字段重实现同一谓词,
		// 任何一侧收紧都会让 VERIFIER_MUTATED 与 scoping 材料静默分叉);git 词汇的
		// 字段名(snapshot 模式沿用 addedUntracked 等)留在映射层。
		const post = captureWorkspaceManifest(pre.cwd).manifest;
		const diff = diffManifests(pre.manifest, post);
		return {
			mutated: diff.changed.length > 0 || diff.added.length > 0 || diff.removed.length > 0,
			headChanged: false,
			changedTracked: diff.changed,
			addedUntracked: diff.added,
			removedUntracked: diff.removed,
		};
	}
	const post = captureMutationSnapshot(pre.root);
	if (!post || post.mode !== "git") return { ...empty, mutated: true };
	const headChanged = pre.headSha !== post.headSha;

	const preTracked = new Map<string, string>();
	for (const [file, entry] of parsePorcelain(pre.statusLines.join("\n"))) {
		if (entry.untracked || isNoisePath(file)) continue;
		preTracked.set(file, entry.xy);
	}
	const postTracked = new Map<string, string>();
	for (const [file, entry] of parsePorcelain(post.statusLines.join("\n"))) {
		if (entry.untracked || isNoisePath(file)) continue;
		postTracked.set(file, entry.xy);
	}
	const preUntracked = new Set(pre.untracked.filter((file) => !isNoisePath(file)));
	const postUntracked = new Set(post.untracked.filter((file) => !isNoisePath(file)));

	const changedTracked: string[] = [];
	for (const [file, code] of postTracked) {
		if (preTracked.get(file) !== code) changedTracked.push(file);
	}
	for (const file of preTracked.keys()) {
		if (!postTracked.has(file)) changedTracked.push(file);
	}
	const addedUntracked = [...postUntracked].filter((file) => !preUntracked.has(file));
	const removedUntracked = [...preUntracked].filter((file) => !postUntracked.has(file));

	return {
		mutated: headChanged || changedTracked.length > 0 || addedUntracked.length > 0 || removedUntracked.length > 0,
		headChanged,
		changedTracked,
		addedUntracked,
		removedUntracked,
	};
}
