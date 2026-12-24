/**
 * Bash 工具使用的共享纯函数。
 *
 * coding-agent(`core/tools/bash.ts`)与 agent harness(`harness/tools/bash.ts`)两侧同名
 * Bash 工具共用,单一实现防止"一处修两处漏"。仅限浏览器安全纯函数:禁止任何 node: 导入
 * (本模块会随 `@earendil-works/pi-agent-core` 进入 browser bundle)。
 */

/**
 * 超时语义(默认 600000ms,比通用工具的 120000ms 长):
 * 省略 timeout → 600000ms;显式传值 → 以参数为准(不因超过 900000 拒绝)。
 * 900000 只作为工具描述里给模型的建议上限,实现不强制。
 */
export const BASH_DEFAULT_TIMEOUT_MS = 600_000;
export const BASH_MAX_TIMEOUT_MS = 900_000;

/** cwd 回读文件的读取上限(路径远超不会超,防御异常内容)。 */
export const BASH_CWD_READ_LIMIT = 65_536;

/**
 * POSIX 单引号包裹(最小子集),命令/路径安全进 shell。
 * 用于 cwd 持久化的 `eval <quoted cmd>` 包装。
 */
export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** 路径含 `.`/`..` 段(回读的 cwd 拒绝这类值,防越权/歧义路径)。 */
export function hasDotSegment(path: string): boolean {
	return /(^|[\\/])\.{1,2}([\\/]|$)/.test(path);
}

/**
 * 绝对路径判定 + Windows 盘符分支:远端 ops 的路径空间未知,接受 POSIX 与
 * Windows 盘符绝对路径,其余一律拒绝(回读值不合法则不更新)。
 */
export function isAbsoluteLike(path: string): boolean {
	return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
}

/**
 * child 是否位于 root 子树内(默认允许集合=会话根)。
 * 判定域必须同域(两边都已 realpath 化或都未),尾斜杠归一。
 */
export function isWithinPath(child: string, root: string): boolean {
	if (child === root) return true;
	const normalizedRoot = root.endsWith("/") ? root.slice(0, -1) : root;
	return child.startsWith(`${normalizedRoot}/`);
}

/** cwd 回拉提示行(只进成功路径):`Shell cwd was reset to <cwd>`,接在命令输出尾部。 */
export function shellCwdResetNote(originalCwd: string): string {
	return `Shell cwd was reset to ${originalCwd}`;
}

/** cwd 消失恢复文案(回读值目录被删后拉回,让模型重发命令)。 */
export function shellCwdRecoveredNote(deadCwd: string, recoveredCwd: string): string {
	return `Working directory "${deadCwd}" was deleted; shell cwd recovered to "${recoveredCwd}". Re-issue your command (it will run from the recovered directory).`;
}

/** persisted 输出的 preview 大小。 */
export const PREVIEW_CHARS = 2000;

/**
 * 时长格式化:<1ms 一位小数,<60s 整秒(0 → "0s"),
 * ≥60s 为 "Xm Ys" / "Xh Ym Zs" / "Xd Xh Xm" 组合(带进位)。
 */
export function formatDuration(ms: number): string {
	if (ms < 60000) {
		if (ms === 0) return "0s";
		if (ms < 1) return `${(ms / 1000).toFixed(1)}s`;
		return `${Math.floor(ms / 1000)}s`;
	}
	let days = Math.floor(ms / 86400000);
	let hours = Math.floor((ms % 86400000) / 3600000);
	let minutes = Math.floor((ms % 3600000) / 60000);
	let seconds = Math.round((ms % 60000) / 1000);
	if (seconds === 60) {
		seconds = 0;
		minutes++;
	}
	if (minutes === 60) {
		minutes = 0;
		hours++;
	}
	if (hours === 24) {
		hours = 0;
		days++;
	}
	if (days > 0) return `${days}d ${hours}h ${minutes}m`;
	if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
	return `${minutes}m ${seconds}s`;
}

/**
 * 文件大小格式化:<1KB 用 "N bytes",KB/MB/GB 一位小数、去尾 .0。
 */
export function formatFileSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} bytes`;
	const kb = bytes / 1024;
	if (kb < 1024) return `${kb.toFixed(1).replace(/\.0$/, "")}KB`;
	const mb = kb / 1024;
	if (mb < 1024) return `${mb.toFixed(1).replace(/\.0$/, "")}MB`;
	return `${(mb / 1024).toFixed(1).replace(/\.0$/, "")}GB`;
}

/**
 * 生成 preview:内容不超限时整体返回(hasMore=false),
 * 超限取头部 N 字符,末换行位置超过半长时在换行处截断(避免半行)。
 */
export function generatePreview(content: string): { preview: string; hasMore: boolean } {
	if (content.length <= PREVIEW_CHARS) {
		return { preview: content, hasMore: false };
	}
	let slice = content.slice(0, PREVIEW_CHARS);
	const lastNewline = slice.lastIndexOf("\n");
	if (lastNewline > PREVIEW_CHARS / 2) slice = slice.slice(0, lastNewline);
	return { preview: slice, hasMore: true };
}

/**
 * 大结果落盘消息:`<persisted-output>` 包裹,size/落盘路径/头 preview 的固定版式。
 * hasMore 时 preview 后接 `"\n...\n"`。
 */
export function persistedOutputMessage(args: {
	savedTo: string;
	totalBytes: number;
	preview: string;
	hasMore: boolean;
}): string {
	return (
		`<persisted-output>\n` +
		`Output too large (${formatFileSize(args.totalBytes)}). Full output saved to: ${args.savedTo}\n\n` +
		`Preview (first ${formatFileSize(PREVIEW_CHARS)}):\n` +
		args.preview +
		(args.hasMore ? "\n...\n" : "\n") +
		`</persisted-output>`
	);
}

/**
 * 对模型可见 stdout 的清洗:
 * 去掉前导空行与结尾空白。全量已 `trim` 的错误消息同样由它兜底。
 */
export function cleanOutput(text: string): string {
	return text.replace(/^(\s*\n)+/, "").trimEnd();
}

/**
 * 语义退出码表:POSIX 惯例里这些命令的 exit 1 报告的是结果而非故障
 * (grep/rg 无匹配、find 部分目录不可达、diff 有差异、test/[ 条件为假),exit >= 2 才是错误。
 */
const SEMANTIC_EXIT_CODES = new Map<string, { code: number; message: string }>([
	["grep", { code: 1, message: "No matches found" }],
	["rg", { code: 1, message: "No matches found" }],
	["find", { code: 1, message: "Some directories were inaccessible" }],
	["diff", { code: 1, message: "Files differ" }],
	["test", { code: 1, message: "Condition is false" }],
	["[", { code: 1, message: "Condition is false" }],
]);

const COMMAND_SEPARATORS = new Set([";", "|", "&", "\n"]);

/**
 * 引号/转义感知地把复合命令切成段(&&/||/;/|/换行),重定向操作符与目标一并吃掉
 * (目标不可能是命令名)。该启发式不用于安全判定。
 */
function splitCommandSegments(command: string): string[] {
	const segments: string[] = [];
	let current = "";
	let quote: '"' | "'" | undefined;

	for (let i = 0; i < command.length; i++) {
		const char = command[i] as string;

		if (char === "\\") {
			const next = command[i + 1];
			current += next === undefined ? char : char + next;
			i += next === undefined ? 0 : 1;
			continue;
		}
		if (quote) {
			current += char;
			if (char === quote) quote = undefined;
			continue;
		}
		if (char === '"' || char === "'") {
			quote = char;
			current += char;
			continue;
		}

		if (char === ">" || char === "<") {
			i++;
			const operatorSuffix = command[i];
			if (operatorSuffix === ">" || operatorSuffix === "<" || operatorSuffix === "&") i++;
			// 跳过紧邻空白(换行保持为分隔符),再按引号/字面量消费目标。
			while (i < command.length && (command[i] === " " || command[i] === "\t" || command[i] === "\r")) i++;
			const targetQuote = command[i];
			if (targetQuote === '"' || targetQuote === "'") {
				i++;
				while (i < command.length && command[i] !== targetQuote) i++;
				// i 停在闭引号上,for 的 i++ 恰好越过它
			} else {
				// i 位于目标首字符:消费到目标末字符为止,停在"最后已消费字符"上——
				// 若停在分隔符上,for 的 i++ 会把分隔符吃掉,导致 "; grep x" 并段。
				while (i + 1 < command.length) {
					const next = command[i + 1] as string;
					if (COMMAND_SEPARATORS.has(next) || /\s/.test(next)) break;
					i++;
				}
			}
			continue;
		}

		if (COMMAND_SEPARATORS.has(char)) {
			segments.push(current);
			current = "";
			while (i + 1 < command.length && COMMAND_SEPARATORS.has(command[i + 1] as string)) i++;
			continue;
		}

		current += char;
	}

	segments.push(current);
	return segments.map((segment) => segment.trim()).filter((segment) => segment.length > 0);
}

export interface ExitCodeInterpretation {
	isError: boolean;
	message?: string;
}

/**
 * 解释退出码:只按复合命令的**最后一段**判定(管道退出码由它决定),白名单外的命令
 * (尤其包管理器/测试运行器)一律保持失败,避免洗掉失败信号。口径:
 * 白名单命令 exit 1 是语义结果,exit >= 2 才是错误。
 */
export function interpretExitCode(command: string, exitCode: number): ExitCodeInterpretation {
	if (exitCode === 0) return { isError: false };
	const lastSegment = splitCommandSegments(command).at(-1);
	const baseCommand = lastSegment ? lastSegment.split(/\s+/)[0] : undefined;
	const semantic = baseCommand ? SEMANTIC_EXIT_CODES.get(baseCommand) : undefined;
	if (semantic && exitCode === semantic.code) {
		return { isError: false, message: semantic.message };
	}
	return { isError: true, message: `Command failed with exit code ${exitCode}` };
}
