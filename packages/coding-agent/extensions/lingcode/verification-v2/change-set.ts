/** 改动集与 base ref(自带,只做两件事:给模型材料、给校验提供"改动边界")。
 *
 * 这里**不做任何提取**:不扫 diff 找决策点、不搜惯例、不算 digest 之外的派生结论。
 * 模型自己能跑 `git diff <base>`,这里给出的只是它未必知道的两件事:
 * - 哪一个 base 才是这次任务开始时的基线(会话锚点优先,避免多会话/amend 漂移);
 * - 改动集的路径清单(it 用来判断"这个引用是不是在 diff 里")。
 *
 * 非 git 工作区的等价物在 workspace.ts:WorkspaceSnapshot
 * 与 ChangeSet 一起构成 AuditMaterials 联合;git 路径的行为逐字节不变。
 */

import { execFileSync } from "node:child_process";
import { fnv1aHex, type WorkspaceSnapshot } from "./workspace.ts";

/** 审计材料的两种形态:git 改动集 / 非 git 工作区快照(判别式见 isWorkspaceSnapshot)。 */
export type AuditMaterials = ChangeSet | WorkspaceSnapshot;

/** snapshot 模式下顶替 base ref 的身份 token(回显语义与 git 模式一致:材料给了什么就回显什么)。 */
export const WORKSPACE_SNAPSHOT_BASE_REF = "workspace-snapshot";

/** 形态判别:"mode" 字段为 WorkspaceSnapshot 独有(ChangeSet 无该字段)。 */
export function isWorkspaceSnapshot(materials: AuditMaterials): materials is WorkspaceSnapshot {
	return (materials as WorkspaceSnapshot).mode === "snapshot";
}

export interface ChangeSet {
	baseRef: string;
	headSha: string;
	/** 改动集路径(已提交 + 未提交 + untracked);相对 cwd。 */
	files: string[];
	/** `git diff --stat` 的前若干行,给模型一个廉价概览。 */
	diffStat: string;
}

export interface BaseRefResolution {
	baseRef?: string;
	source?: "explicit" | "session" | "merge-base";
	error?: string;
}

function git(cwd: string, args: readonly string[]): string {
	return execFileSync("git", [...args], {
		cwd,
		encoding: "utf-8",
		stdio: ["ignore", "pipe", "ignore"],
		maxBuffer: 64 * 1024 * 1024,
	}).toString();
}

function tryGit(cwd: string, args: readonly string[]): string | undefined {
	try {
		return git(cwd, args);
	} catch {
		return undefined;
	}
}

export function isGitRepo(cwd: string): boolean {
	return tryGit(cwd, ["rev-parse", "--is-inside-work-tree"])?.trim() === "true";
}

export function headSha(cwd: string): string | undefined {
	return tryGit(cwd, ["rev-parse", "HEAD"])?.trim();
}

/** resolveBaseRef 在非 git 目录返回的 error 值(调用方据此切 snapshot 降级分支)。 */
export const NOT_A_GIT_REPO_ERROR = "not a git repository";

/** base ref:显式入参/env > 会话锚点 > merge-base。任一失败都返回 error(不猜)。 */
export function resolveBaseRef(
	cwd: string,
	options: { explicit?: string; sessionAnchor?: string } = {},
): BaseRefResolution {
	if (!isGitRepo(cwd)) return { error: NOT_A_GIT_REPO_ERROR };
	const candidates: Array<{ ref: string; source: "explicit" | "session" }> = [];
	const explicit = options.explicit ?? process.env.LINGCODE_VERIFY2_BASE;
	if (explicit?.trim()) candidates.push({ ref: explicit.trim(), source: "explicit" });
	if (options.sessionAnchor) candidates.push({ ref: options.sessionAnchor, source: "session" });
	for (const candidate of candidates) {
		if (tryGit(cwd, ["rev-parse", "--verify", `${candidate.ref}^{commit}`]) !== undefined) {
			return { baseRef: candidate.ref, source: candidate.source };
		}
	}
	// 无 upstream 时**不得**退化用 HEAD 当 base:`git merge-base HEAD HEAD` 恒成功且等于 HEAD,
	// 会把"启动后已提交的全部工作"从 diff 里抹掉,让审计在空改动集上跑。宁可不猜报错。
	const upstream = tryGit(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"])?.trim();
	if (!upstream) {
		return { error: "cannot resolve a base ref (no explicit ref, no session anchor, no upstream)" };
	}
	const mergeBase = tryGit(cwd, ["merge-base", "HEAD", upstream]);
	const resolved = mergeBase?.trim();
	if (resolved && resolved.length > 0) return { baseRef: resolved, source: "merge-base" };
	return { error: `cannot resolve a base ref (git merge-base HEAD ${upstream} produced nothing)` };
}

const MAX_DIFFSTAT_LINES = 40;

/** 材料摘要:报告回显它,证明对的是这一次请求原文 + 这一次改动。
 *  snapshot 模式的 payload 换成 token + workspace 指纹(workspaceDigest 本身就是
 *  "这一次产物"的指纹,files 是它的差集投影)。 */
export function packDigest(taskText: string, materials: AuditMaterials): string {
	const payload = isWorkspaceSnapshot(materials)
		? `${WORKSPACE_SNAPSHOT_BASE_REF}\n${materials.workspaceDigest}\n${materials.files.join("\n")}\n${taskText}`
		: `${materials.baseRef}\n${materials.headSha}\n${materials.files.join("\n")}\n${taskText}`;
	return fnv1aHex(payload);
}

/** 改动集 = `git diff <base>`(覆盖 committed + uncommitted)+ untracked。`git status` 在 commit 后是空的,不能用。 */
export function collectChangeSet(cwd: string, baseRef: string): ChangeSet {
	const resolved = git(cwd, ["rev-parse", "--verify", `${baseRef}^{commit}`]).trim();
	const nameOnly = git(cwd, ["diff", "--name-only", resolved]);
	const untracked = (tryGit(cwd, ["ls-files", "--others", "--exclude-standard"]) ?? "")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	const stat = (tryGit(cwd, ["diff", "--stat", resolved]) ?? "")
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.slice(0, MAX_DIFFSTAT_LINES)
		.join("\n");
	return {
		baseRef: resolved,
		headSha: headSha(cwd) ?? "",
		files: [
			...new Set([
				...nameOnly
					.split("\n")
					.map((line) => line.trim())
					.filter(Boolean),
				...untracked,
			]),
		],
		diffStat: stat,
	};
}
