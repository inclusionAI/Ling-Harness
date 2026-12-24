/**
 * 会话级持久 shell cwd。
 *
 * 模型侧 Bash 工具与用户 `!` 命令共用同一份状态,两者看到同一个"当前目录"(`cd` 双向可见);
 * 状态挂 AgentSession,工具面 reload 重建后不丢;新会话/resume/fork 各自起步,子代理各建会话天然隔离。
 *
 * 机制:`eval <cmd> && pwd -P > <tmpfile>` + 执行后读回、
 * 回读校验、越界拉回 + 提示、维护项目目录开关、cwd 消失恢复。
 */

import { realpathSync, statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import {
	BASH_CWD_READ_LIMIT,
	hasDotSegment,
	isAbsoluteLike,
	isWithinPath,
	shellCwdRecoveredNote,
	shellCwdResetNote,
} from "@earendil-works/pi-agent-core";

/** 布尔型 env 开关(空串/"0"/"false" 视为关)。 */
function isTruthyEnv(value: string | undefined): boolean {
	if (value === undefined) return false;
	const normalized = value.trim().toLowerCase();
	return normalized !== "" && normalized !== "0" && normalized !== "false";
}

/** realpath 化(展开 symlink,失败回退原值),与 `pwd -P` 的物理路径域对齐。 */
function realpathSyncQuiet(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/** 目录存在性(`stat().isDirectory()` 检查):读回值必须能进去,否则丢弃。 */
async function isDirectory(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isDirectory();
	} catch {
		return false;
	}
}

/** 同步版目录检查(每次命令前的 cwd 可用性判定:不进微任务队列,保持调用方的同步起点)。 */
function isDirectorySync(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/** 第一个存在的目录下标(cwd 恢复序:会话初值 → HOME → 系统临时目录)。 */
function firstSyncDirectoryIndex(candidates: string[]): number {
	for (let index = 0; index < candidates.length; index++) {
		if (isDirectorySync(candidates[index] as string)) return index;
	}
	return -1;
}

/**
 * 读回 `pwd -P` 落盘的 cwd(读取上限 64KB,再做目录校验)。
 * 读失败/超限/非绝对路径/含 `.`/`..` 段/非目录 → 返回 undefined(调用方不更新 cwd)。
 */
export async function readBackCwdFile(cwdFile: string): Promise<string | undefined> {
	let raw: string;
	try {
		raw = await readFile(cwdFile, "utf-8");
	} catch {
		// 文件不存在或读失败 → cwd 不更新
		return undefined;
	}
	if (raw.length > BASH_CWD_READ_LIMIT) return undefined;
	const nextCwd = raw.trim();
	if (!nextCwd || !isAbsoluteLike(nextCwd) || hasDotSegment(nextCwd)) return undefined;
	return (await isDirectory(nextCwd)) ? nextCwd : undefined;
}

/**
 * 持久 shell cwd 的状态与规则。注入到 Bash 工具(`BashToolOptions.cwdState`)或由 AgentSession 持有。
 *
 * 域规则:起步/展示用逻辑拼写(自定义 ops 的路径 replace 依赖逻辑域);`pwd -P` 回读的是物理路径,
 * 拉回判定在 realpath 域比较(`/private/var` 这类别名同效),拉回目标/提示用逻辑初值。
 */
export class ShellCwdTracker {
	/** 会话初值(逻辑域):拉回目标与 `Shell cwd was reset to X` 都用这个拼写。 */
	readonly originalCwd: string;
	private readonly originalCwdPhysical: string;
	private currentCwd: string;

	constructor(cwd: string) {
		this.originalCwd = cwd;
		this.originalCwdPhysical = realpathSyncQuiet(cwd);
		this.currentCwd = cwd;
	}

	get(): string {
		return this.currentCwd;
	}

	set(cwd: string): void {
		this.currentCwd = cwd;
	}

	/**
	 * 执行后回读 + 越界拉回:回读值(物理域)合法则更新当前值;偏离会话根子树则拉回
	 * 初值并返回提示行(空串=无提示)。`PI_BASH_MAINTAIN_PROJECT_WORKING_DIR`
	 * 打开时永远钉回初值且不提示。
	 */
	sync(cwdAfter: string | undefined): string {
		if (cwdAfter !== undefined && isAbsoluteLike(cwdAfter)) this.currentCwd = cwdAfter;
		if (isTruthyEnv(process.env.PI_BASH_MAINTAIN_PROJECT_WORKING_DIR)) {
			this.currentCwd = this.originalCwd;
			return "";
		}
		if (
			this.currentCwd !== this.originalCwd &&
			!isWithinPath(realpathSyncQuiet(this.currentCwd), this.originalCwdPhysical)
		) {
			this.currentCwd = this.originalCwd;
			return shellCwdResetNote(this.originalCwd);
		}
		return "";
	}

	/**
	 * cwd 消失恢复:目录被删后拉回可用的恢复目录,否则每条命令都撞
	 * "Working directory does not exist"。恢复序 = 会话初值 → HOME → 系统临时目录;落到会话初值时
	 * 直接返回执行,落到后两者或全不可用时抛文案,由调用方(模型/用户)重发命令。
	 *
	 * 同步实现:`executeBash` 的调用方与既有测试依赖"命令在同一个 tick 内交给 ops",这里不能插入微任务
	 * 跳变;代价是一次 statSync。
	 */
	ensureUsable(): void {
		const current = this.currentCwd;
		if (isDirectorySync(current)) return;

		const recovery = [this.originalCwd, homedir(), tmpdir()];
		const recoveryIndex = firstSyncDirectoryIndex(recovery);
		if (recoveryIndex < 0) {
			throw new Error(`Working directory "${current}" no longer exists. Please restart from an existing directory.`);
		}
		const recoveredCwd = recovery[recoveryIndex] as string;
		this.currentCwd = recoveredCwd;
		if (recoveryIndex > 0) {
			throw new Error(shellCwdRecoveredNote(current, recoveredCwd));
		}
	}
}
