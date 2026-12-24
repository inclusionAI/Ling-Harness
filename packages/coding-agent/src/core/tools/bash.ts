import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access as fsAccess, open, rm } from "node:fs/promises";
import { constants as osConstants, tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
	BASH_DEFAULT_TIMEOUT_MS,
	BASH_MAX_TIMEOUT_MS,
	cleanOutput,
	formatDuration as formatDurationText,
	formatFileSize,
	generatePreview,
	interpretExitCode,
	PREVIEW_CHARS,
	persistedOutputMessage,
	shellQuote,
} from "@earendil-works/pi-agent-core";
// 这些纯函数统一由 pi-agent-core 提供(packages/agent/src/harness/utils/bash-utils.ts,已随
// npm run build 重建 dist;此前 CLI spawn 走陈旧 dist 曾触发导出缺失崩溃,
// spawn 类测试是此回路的回归护栏)。
import { Container, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { spawn } from "child_process";
import { type Static, Type } from "typebox";
import { keyHint } from "../../modes/interactive/components/keybinding-hints.ts";
import { truncateToVisualLines } from "../../modes/interactive/components/visual-truncate.ts";
import { theme } from "../../modes/interactive/theme/theme.ts";
import { waitForChildProcess } from "../../utils/child-process.ts";
import {
	getShellConfig,
	getShellEnv,
	killProcessTree,
	trackDetachedChildPid,
	untrackDetachedChildPid,
} from "../../utils/shell.ts";
import { getBgShellBridge } from "../bg-shell-bridge.ts";
import { getExperimentalToolSampling } from "../experimental.ts";
import type { ExtensionContext, ToolDefinition, ToolRenderResultOptions } from "../extensions/types.ts";
import type { SpillTarget } from "../session-spill.ts";
// 会话级 shell cwd 的状态/规则:与 `!` 命令(AgentSession.executeBash)共用同一实现。
import { readBackCwdFile, ShellCwdTracker } from "../shell-cwd.ts";
import { OutputAccumulator } from "./output-accumulator.ts";
import { getTextOutput, invalidArgText, str } from "./render-utils.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";
import type { TruncationResult } from "./truncate.ts";

// timeout 语义:毫秒,默认 600000。省略取默认;显式传值以参数为准 —— 不 clamp 到默认,
// 也不因超过 900000 拒绝(900000 只是工具描述里给模型的建议上限)。非法值(<=0/非有限)仍抛错。
// 落盘阈值按 UTF-8 字节计(30000):与按字节截断/落盘读取的口径一致,
// 多字节内容(如中文)不会因字符数换算提前落盘。
const BASH_MAX_OUTPUT_BYTES = 30_000;

/** 空输出占位文案(仅在既无输出也无 reset 提示行时使用)。 */
const EMPTY_OUTPUT_TEXT = "(Bash completed with no output)";

/** setTimeout 的延迟上限(Node 32 位延迟:超过会溢出成 1ms 立即触发);极端传参截到此值,行为等价"不超时"。 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** 显式 timeout 参数的校验 + timer 溢出钳制(不做"省略→默认"代换 —— 后台路径的"显式才生效"
 *  语义需要它;bg-shell 此前三处手抄同一校验/常量/钳制,"与前台对齐"只靠注释承诺)。
 *  非法值(<=0/非有限)仍抛前台同款错误。 */
export function resolveExplicitTimeoutMs(timeout: number): number {
	if (!Number.isFinite(timeout) || timeout <= 0) {
		throw new Error("Invalid timeout: must be a finite number of milliseconds");
	}
	return Math.min(timeout, MAX_TIMER_DELAY_MS);
}

/** 解析有效超时(毫秒):省略取默认 600000;显式传值以参数为准(仅防 timer 溢出);恒返回有限值。 */
export function resolveTimeoutMs(timeout: number | undefined): number {
	if (timeout === undefined) return BASH_DEFAULT_TIMEOUT_MS;
	return resolveExplicitTimeoutMs(timeout);
}

/** 读取落盘全量输出头部时的上限:2000 字符按 3 字节/字符封顶约为 6000 字节,留足余量。 */
const PERSISTED_PREVIEW_READ_BYTES = 16_384;

/** 信号终止的 shell 惯例退出码(128+N;无码无信号兜底 1)。前台 exec 返回值与 bg-shell 的
 *  完成通知共用同一约定(此前三处手抄,改约定会漏一处 → 前后台对同一次 kill 报不同码)。 */
export function resolveSignalExitCode(
	exitCode: number | null | undefined,
	signal: NodeJS.Signals | null | undefined,
): number {
	if (exitCode !== null && exitCode !== undefined) return exitCode;
	if (signal !== null && signal !== undefined) return 128 + (osConstants.signals[signal] ?? 0);
	return 1;
}

/**
 * 只读文件头部,避免为 2KB preview 把整个落盘输出读进内存(大输出曾可达 GB 级)。
 * 读失败(远端 ops 等)返回 undefined,由调用方降级。
 */
async function readOutputHead(path: string): Promise<string | undefined> {
	const handle = await open(path, "r").catch(() => undefined);
	if (!handle) return undefined;
	try {
		const buffer = Buffer.alloc(PERSISTED_PREVIEW_READ_BYTES);
		const { bytesRead } = await handle.read(buffer, 0, PERSISTED_PREVIEW_READ_BYTES, 0);
		return buffer.subarray(0, bytesRead).toString("utf-8");
	} catch {
		return undefined;
	} finally {
		await handle.close().catch(() => {});
	}
}

const bashSchema = Type.Object({
	// 字段 schema 固定;timeout 毫秒语义,描述里的 max 是给模型的建议上限(实现以参数为准,不强制)
	command: Type.String({ description: "The command to execute" }),
	timeout: Type.Optional(
		Type.Number({ description: `Optional timeout in milliseconds (max ${BASH_MAX_TIMEOUT_MS})` }),
	),
	// `run_in_background`(后台任务开关)。语义:
	// true = detached 后台执行, 工具立即返回 taskId, 完成时扩展经 followUp 通知 —— 只在
	// bg-shell 扩展已注册 bridge 且未注入自定义 operations 时生效; 否则(扩展未装载/子会话
	// 归属拒收/被禁用/远端后端)前台照常执行(后台被禁用时的降级)。
	// 后台无默认 timeout(前台 timeout 只作用于前台等待);
	// 显式 timeout 才生效。
	run_in_background: Type.Optional(
		Type.Boolean({
			description:
				"Set to true to run this command in the background. You do not need '&' at the end. The tool returns immediately with a taskId and a log file path; you will be notified when it completes — do not poll with sleep. Read the log file when you need its output (use offset/limit for large logs); call BashBgStatus(task_id) for status and for only the output written since your last check while it is still running. Only meaningful when the bg-shell extension is loaded and no custom Bash operations are injected (remote/custom backends run in the foreground as usual); the field is otherwise silently ignored. For background runs the default timeout is unlimited — pass timeout explicitly if you want a hard kill.",
		}),
	),
});

export const bashToolSystemPromptContribution = {
	snippet: "Execute Bash commands (ls, grep, find, etc.)",
} as const;

export type BashToolInput = Static<typeof bashSchema>;

export interface BashToolDetails {
	truncation?: TruncationResult;
	fullOutputPath?: string;
	/** 语义化退出码解释(仅 UI 消费,如 grep 无匹配 → "No matches found")。 */
	returnCodeInterpretation?: string;
}

/**
 * Pluggable operations for the bash tool.
 * Override these to delegate command execution to remote systems (for example SSH).
 */
export interface BashOperations {
	/**
	 * Execute a command and stream output.
	 * @param command The command to execute
	 * @param cwd Working directory
	 * @param options Execution options. `options.timeout` is in **milliseconds** (schema input value;
	 *   default 600000, explicit values honored as passed; the "max 900000" in the schema description is
	 *   advisory) — 注入实现须按毫秒解释,勿再做秒换算。
	 * @returns Promise resolving to the exit code and, when the backend can observe it, the shell's
	 *   working directory after the command (`pwd -P` read-back). Report signal
	 *   terminations as 128 + signal number; a null exit code is treated as a failed command.
	 *   Backends that cannot observe the post-command cwd (remote bridges) omit `cwdAfter` — the tool
	 *   then degrades to a fixed working directory.
	 */
	exec: (
		command: string,
		cwd: string,
		options: {
			onData: (data: Buffer) => void;
			signal?: AbortSignal;
			timeout?: number;
			env?: NodeJS.ProcessEnv;
		},
	) => Promise<{ exitCode: number | null; cwdAfter?: string }>;
}

/**
 * Create bash operations using lingcode's built-in local shell execution backend.
 *
 * This is useful for extensions that intercept user_bash and still want lingcode's
 * standard local shell behavior while wrapping or rewriting commands.
 *
 * @param options.cwdTracking Enable cwd persistence (`eval <cmd> && pwd -P > <tmpfile>` plus
 *   read-back, reported as `cwdAfter`). Default: true. Set false when the command is redirected to
 *   another machine (the temp-file redirect would otherwise run there).
 */
export function createLocalBashOperations(options?: {
	shellPath?: string;
	cwdTracking?: boolean;
	/** Where persistable output goes, so it can be found again later. */
	spillTarget?: SpillTarget;
}): BashOperations {
	return {
		exec: async (command, cwd, { onData, signal, timeout, env }) => {
			const timeoutMs = resolveTimeoutMs(timeout);
			if (signal?.aborted) {
				throw new Error("aborted");
			}
			const shellConfig = getShellConfig(options?.shellPath);
			try {
				await fsAccess(cwd, constants.F_OK);
			} catch {
				throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
			}

			// cwd 持久化:无持久 shell 进程,cwd 靠
			// `eval <单引号包裹的命令> && pwd -P > <tmpfile>` + 执行后读回实现。eval 包裹的注意事项:
			// 命令内容(尾注释/尾分号/heredoc/续行)与尾部 pwd 语法隔离,直拼会让 `;` 结尾的命令语法错、
			// `#` 结尾的命令静默丢 cwd。命令失败(exit≠0)/timeout/abort 时 `&&` 链断、文件不写 → 不更新。
			// 两处实现差异:(1) 用 `>` 而非 `>|` —— 路径是新建的 uuid(不存在),noclobber 不拦,
			// 且 `>|` 在 POSIX sh(dash/ash)下是语法错误,而 lingcode 会退到 `sh`;
			// (2) win32 不回写 —— Git Bash 的 `pwd -P` 返回 `/c/...` 域,与宿主盘符路径不同域,
			// 需额外的路径双向翻译处理,此处不引入(与既有 win32 守卫一致)。
			const trackCwd = (options?.cwdTracking ?? true) && process.platform !== "win32";
			const cwdFile = trackCwd ? join(tmpdir(), `pi-bash-cwd-${randomUUID()}`) : undefined;
			const wrappedCommand =
				cwdFile === undefined ? command : `eval ${shellQuote(command)} && pwd -P > ${shellQuote(cwdFile)}`;
			const commandFromStdin = shellConfig.commandTransport === "stdin";
			const child = spawn(
				shellConfig.shell,
				commandFromStdin ? shellConfig.args : [...shellConfig.args, wrappedCommand],
				{
					cwd,
					detached: process.platform !== "win32",
					env: env ?? getShellEnv(),
					stdio: [commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"],
					windowsHide: true,
				},
			);
			if (commandFromStdin) {
				child.stdin?.on("error", () => {});
				child.stdin?.end(wrappedCommand);
			}
			if (child.pid) trackDetachedChildPid(child.pid);
			let timedOut = false;
			let timeoutHandle: NodeJS.Timeout | undefined;
			const onAbort = () => {
				if (child.pid) killProcessTree(child.pid);
			};

			try {
				timeoutHandle = setTimeout(() => {
					timedOut = true;
					if (child.pid) killProcessTree(child.pid);
				}, timeoutMs);
				// Stream stdout and stderr.
				child.stdout?.on("data", onData);
				child.stderr?.on("data", onData);
				// Handle abort signal by killing the entire process tree.
				if (signal) {
					if (signal.aborted) onAbort();
					else signal.addEventListener("abort", onAbort, { once: true });
				}
				// Handle shell spawn errors and wait for the process to terminate without hanging
				// on inherited stdio handles held by detached descendants.
				const exitCode = await waitForChildProcess(child);
				if (signal?.aborted) {
					throw new Error("aborted");
				}
				if (timedOut) {
					// 用解析后的有效毫秒值,而不是原始入参(省略 timeout 时原值是 undefined,
					// 会让工具层错误文案退化成 "Command timed out after ?")。
					throw new Error(`timeout:${timeoutMs}`);
				}
				// A signal-killed shell has no exit code. Use the standard shell convention so
				// callers do not mistake the termination for a successful command.
				const signalCode = child.signalCode;
				const resolvedExitCode = resolveSignalExitCode(exitCode, signalCode);
				// 只在 exit 0 读回(失败/中断/超时时 `&&` 链断、文件没写,读必空)。
				// 校验规则:非绝对路径、含 `.`/`..` 段、非目录一律丢弃 → 不更新 cwd。
				const cwdAfter =
					cwdFile === undefined || resolvedExitCode !== 0 ? undefined : await readBackCwdFile(cwdFile);
				return { exitCode: resolvedExitCode, cwdAfter };
			} finally {
				if (child.pid) untrackDetachedChildPid(child.pid);
				if (timeoutHandle) clearTimeout(timeoutHandle);
				if (signal) signal.removeEventListener("abort", onAbort);
				if (cwdFile !== undefined) await rm(cwdFile, { force: true }).catch(() => {});
			}
		},
	};
}

export interface BashSpawnContext {
	command: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
}

export type BashSpawnHook = (context: BashSpawnContext) => BashSpawnContext;

function resolveSpawnContext(
	command: string,
	cwd: string,
	spawnHook: BashSpawnHook | undefined,
	exposeSessionEnvironment: boolean,
	ctx: ExtensionContext | undefined,
): BashSpawnContext {
	const env = { ...getShellEnv() };
	delete env.PI_SESSION_ID;
	delete env.PI_SESSION_FILE;
	delete env.PI_PROVIDER;
	delete env.PI_MODEL;
	delete env.PI_REASONING_LEVEL;
	if (exposeSessionEnvironment && ctx) {
		const model = ctx.model;
		env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
		const sessionFile = ctx.sessionManager.getSessionFile();
		if (sessionFile) env.PI_SESSION_FILE = sessionFile;
		if (model) {
			env.PI_PROVIDER = model.provider;
			env.PI_MODEL = model.id;
		}
		if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
	}
	const baseContext: BashSpawnContext = { command, cwd, env };
	return spawnHook ? spawnHook(baseContext) : baseContext;
}

export interface BashToolOptions {
	/** Custom operations for command execution. Default: local shell */
	operations?: BashOperations;
	/** Command prefix prepended to every command (for example shell setup commands) */
	commandPrefix?: string;
	/** Optional explicit shell path from settings */
	shellPath?: string;
	/** Expose current lingcode session metadata as PI_* environment variables. Default: true */
	exposeSessionEnvironment?: boolean;
	/**
	 * Hook to adjust command, cwd, or env before execution. The hook sees the raw command; when it
	 * redirects execution to another machine, set `cwdTracking: false` (the cwd persistence wrapper
	 * is applied after this hook).
	 */
	spawnHook?: BashSpawnHook;
	/**
	 * Session-scoped persisted shell cwd(见 `core/shell-cwd.ts`)。注入后 Bash 与
	 * 用户 `!` 命令共用同一份,工具面重建/扩展 reload 后 cwd 不丢。默认工具实例内自持。
	 */
	cwdState?: ShellCwdTracker;
	/** Enable cwd persistence in the default local shell backend (`createLocalBashOperations`). Default: true. */
	cwdTracking?: boolean;
	/**
	 * Where persisted output goes and who removes it (`core/session-spill.ts`):
	 * the session directory for a session that has one, the process temp directory
	 * with a quit-time sweep otherwise. Omitted when the tool is built outside a
	 * session (embedded SDK use, tests): the file is then left in place, as nothing
	 * can claim it.
	 */
	spillTarget?: SpillTarget;
}

const BASH_PREVIEW_LINES = 5;
const BASH_UPDATE_THROTTLE_MS = 100;

type BashRenderState = {
	startedAt: number | undefined;
	endedAt: number | undefined;
	interval: NodeJS.Timeout | undefined;
};

type BashResultRenderState = {
	cachedWidth: number | undefined;
	cachedLines: string[] | undefined;
};

class BashResultRenderComponent extends Container {
	state: BashResultRenderState = {
		cachedWidth: undefined,
		cachedLines: undefined,
	};
}

function formatDuration(ms: number): string {
	return `${(ms / 1000).toFixed(1)}s`;
}

function formatBashCall(args: { command?: string; timeout?: number } | undefined): string {
	const command = str(args?.command);
	const timeout = args?.timeout as number | undefined;
	const timeoutSuffix = timeout ? theme.fg("muted", ` (timeout ${formatDurationText(timeout)})`) : "";
	const commandDisplay = command === null ? invalidArgText(theme) : command ? command : theme.fg("toolOutput", "...");
	return theme.fg("toolTitle", theme.bold(`$ ${commandDisplay}`)) + timeoutSuffix;
}

function rebuildBashResultRenderComponent(
	component: BashResultRenderComponent,
	result: {
		content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
		details?: BashToolDetails;
	},
	options: ToolRenderResultOptions,
	showImages: boolean,
	startedAt: number | undefined,
	endedAt: number | undefined,
	durationMs: number | undefined,
): void {
	const state = component.state;
	component.clear();

	const rawOutput = getTextOutput(result as any, showImages).trim();
	const truncation = result.details?.truncation;
	const fullOutputPath = result.details?.fullOutputPath;
	// 终态截断时模型 content 是 persisted 头部 preview,但 UI 从 details.truncation.content(尾部窗口)
	// 渲染 —— persisted 块是纯模型侧的,UI 不看它;这样也避免流式(尾窗口)→ 终态(头 2KB)跳变。
	const tailWindow = !options.isPartial && truncation?.truncated ? truncation.content.trim() : "";
	const output = tailWindow || rawOutput;
	// 空输出且有语义解释时展示解释(如 grep 无匹配 → "No matches found")
	if (!output && result.details?.returnCodeInterpretation) {
		component.addChild(new Text(`\n${theme.fg("toolOutput", result.details.returnCodeInterpretation)}`, 0, 0));
	}

	if (output) {
		const styledOutput = output
			.split("\n")
			.map((line) => theme.fg("toolOutput", line))
			.join("\n");

		if (options.expanded) {
			component.addChild(new Text(`\n${styledOutput}`, 0, 0));
		} else {
			component.addChild({
				render: (width: number) => {
					// 缓存完整输出(含展开提示):transcript 里每个 bash 结果每帧都会重渲染。
					if (state.cachedLines === undefined || state.cachedWidth !== width) {
						const preview = truncateToVisualLines(styledOutput, BASH_PREVIEW_LINES, width);
						const hintLines: string[] = [];
						if (preview.skippedCount > 0) {
							const hint =
								theme.fg("muted", `... (${preview.skippedCount} earlier lines,`) +
								` ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
							hintLines.push(truncateToWidth(hint, width, "..."));
						}
						state.cachedLines = ["", ...hintLines, ...preview.visualLines];
						state.cachedWidth = width;
					}
					return state.cachedLines;
				},
				invalidate: () => {
					state.cachedWidth = undefined;
					state.cachedLines = undefined;
				},
			});
		}
	}

	if (truncation?.truncated || fullOutputPath) {
		const warnings: string[] = [];
		if (truncation?.truncated) {
			// footer 描述 UI 实际展示的尾部窗口;并点明模型收到的只有头部 2KB preview。
			warnings.push(
				`Truncated: showing last ${formatFileSize(truncation.outputBytes)} of ${formatFileSize(truncation.totalBytes)}`,
			);
			warnings.push(`Model sees first ${formatFileSize(PREVIEW_CHARS)} only`);
		}
		if (fullOutputPath) {
			warnings.push(`Full output: ${fullOutputPath}`);
		}
		component.addChild(new Text(`\n${theme.fg("warning", `[${warnings.join(". ")}]`)}`, 0, 0));
	}

	// A final result's recorded duration wins: it is monotonic and survives reloads. The renderer's own
	// clock is the fallback for live progress and for results stored without one.
	if (!options.isPartial && durationMs !== undefined) {
		component.addChild(new Text(`\n${theme.fg("muted", `Took ${formatDuration(durationMs)}`)}`, 0, 0));
	} else if (startedAt !== undefined) {
		const label = options.isPartial ? "Elapsed" : "Took";
		const endTime = endedAt ?? Date.now();
		component.addChild(new Text(`\n${theme.fg("muted", `${label} ${formatDuration(endTime - startedAt)}`)}`, 0, 0));
	}
}

export function createBashToolDefinition(
	cwd: string,
	options?: BashToolOptions,
): ToolDefinition<typeof bashSchema, BashToolDetails | undefined, BashRenderState> {
	const ops =
		options?.operations ??
		createLocalBashOperations({
			shellPath: options?.shellPath,
			cwdTracking: options?.cwdTracking,
			spillTarget: options?.spillTarget,
		});
	const commandPrefix = options?.commandPrefix;
	const exposeSessionEnvironment = options?.exposeSessionEnvironment ?? true;
	const spawnHook = options?.spawnHook;
	// cwd 持久化:注入 cwdState 时挂会话(跨工具重建存活),否则工具实例内自持。
	const shellCwd = options?.cwdState ?? new ShellCwdTracker(cwd);
	return {
		name: "Bash",
		label: "Bash",
		description: `Executes a bash command and returns its output.

- Working directory persists between calls, and relative paths in other tools follow it. Prefer absolute paths: \`cd\` outside the session directory is reset back to it, and shell state (env vars, functions) does not persist between calls.
- IMPORTANT: Avoid using this tool to run \`find\`, \`grep\`, \`cat\`, \`head\`, \`tail\`, \`sed\`, \`awk\`, or \`echo\` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
- \`timeout\` is in milliseconds: default ${BASH_DEFAULT_TIMEOUT_MS}, max ${BASH_MAX_TIMEOUT_MS}.

# Git
- Interactive flags (\`-i\`, e.g. \`git rebase -i\`, \`git add -i\`) are not supported in this environment.
- Use the \`gh\` CLI for GitHub operations (PRs, issues, API).
- Commit or push only when the user asks. If on the default branch, branch first.`,
		promptSnippet: bashToolSystemPromptContribution.snippet,
		parameters: bashSchema,
		// Bash 一律串行(批内屏障):不做逐命令只读判定,任何 Bash 调用都不与同批其它调用并行 ——
		// 同一轮里 `Bash(cd sub)` 与 `Read(相对路径)` 不会竞态(否则相对路径的解析基准不确定,
		// 可能静默读错文件)。
		executionMode: "sequential",
		constrainedSampling: getExperimentalToolSampling(),
		async execute(
			toolCallId,
			{
				command,
				timeout,
				run_in_background: runInBackground,
			}: {
				command: string;
				timeout?: number;
				run_in_background?: boolean;
			},
			signal?: AbortSignal,
			onUpdate?,
			ctx?,
		) {
			const resolvedCommand = commandPrefix ? `${commandPrefix}\n${command}` : command;
			// 落盘阈值:超过 BASH_MAX_OUTPUT_BYTES(30000 字节)才落盘+preview;不再按行数触发。
			const output = new OutputAccumulator({
				tempFilePrefix: "pi-bash",
				maxBytes: BASH_MAX_OUTPUT_BYTES,
				maxLines: Number.MAX_SAFE_INTEGER,
				spillTarget: options?.spillTarget,
			});
			let acceptingOutput = true;
			let updateTimer: NodeJS.Timeout | undefined;
			let updateDirty = false;
			let lastUpdateAt = 0;

			const emitOutputUpdate = () => {
				if (!onUpdate || !updateDirty) return;
				updateDirty = false;
				lastUpdateAt = Date.now();
				const snapshot = output.snapshot({ persistIfTruncated: true });
				onUpdate({
					content: [{ type: "text", text: snapshot.content || "" }],
					details: {
						truncation: snapshot.truncation.truncated ? snapshot.truncation : undefined,
						fullOutputPath: snapshot.fullOutputPath,
					},
				});
			};

			const clearUpdateTimer = () => {
				if (updateTimer) {
					clearTimeout(updateTimer);
					updateTimer = undefined;
				}
			};

			const scheduleOutputUpdate = () => {
				if (!onUpdate) return;
				updateDirty = true;
				const delay = BASH_UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
				if (delay <= 0) {
					clearUpdateTimer();
					emitOutputUpdate();
					return;
				}
				updateTimer ??= setTimeout(() => {
					updateTimer = undefined;
					emitOutputUpdate();
				}, delay);
			};

			if (onUpdate) {
				onUpdate({ content: [], details: undefined });
			}

			const handleData = (data: Buffer) => {
				if (!acceptingOutput) return;
				output.append(data);
				scheduleOutputUpdate();
			};

			const finishOutput = async () => {
				acceptingOutput = false;
				output.finish();
				clearUpdateTimer();
				emitOutputUpdate();
				const snapshot = output.snapshot({ persistIfTruncated: true });
				// A spill that failed must not turn a finished command into an error result: the
				// snapshot already reports no path, and `SpillFile` logged the reason to stderr.
				await output.closeTempFile().catch(() => {});
				return snapshot;
			};

			// 成功路径:输出超阈值时模型收 persisted 头部 preview。
			// UI 从 details.truncation.content(尾部窗口)渲染,模型与 UI 各取所需。
			const formatSuccess = async (snapshot: Awaited<ReturnType<typeof finishOutput>>) => {
				const truncation = snapshot.truncation;
				let text = snapshot.content;
				let details: BashToolDetails | undefined;
				if (truncation.truncated) {
					details = { truncation, fullOutputPath: snapshot.fullOutputPath };
					// 全量已落盘(fullOutputPath),模型只看到头部 2KB preview。
					// 只读文件头,不把全量输出读进内存;读失败(远端 ops 等)降级用尾部窗口内容兜底
					// (封面语义,无假数据标记)。
					const headText = snapshot.fullOutputPath ? await readOutputHead(snapshot.fullOutputPath) : undefined;
					const { preview, hasMore } = generatePreview(headText ?? snapshot.content);
					text = persistedOutputMessage({
						savedTo: snapshot.fullOutputPath ?? "(unavailable)",
						totalBytes: truncation.totalBytes,
						preview,
						hasMore,
					});
				}
				return { text, details };
			};

			// 错误路径:不做 persisted 包裹(直接抛错,输出不落盘)。保留尾部窗口 —— 测试/构建类失败的可行动信息在输出
			// 尾部,首行 Exit code N + 尾窗口经 agent-loop 的 10K 头尾截断后两段都可见;
			// 截断时附落盘路径一行供模型回读(错误路径不带路径,这里是有意增强)。
			const formatError = (snapshot: Awaited<ReturnType<typeof finishOutput>>) =>
				snapshot.truncation.truncated && snapshot.fullOutputPath
					? `${snapshot.content}\n\nFull output: ${snapshot.fullOutputPath}`
					: snapshot.content;

			// cwd 消失恢复(目录被删时拉回并让模型重发)。
			// 位置在初始 onUpdate 之后:首个空 partial update 必须同步送达(tool-execution-component 用例)。
			shellCwd.ensureUsable();
			const spawnContext = resolveSpawnContext(
				resolvedCommand,
				shellCwd.get(),
				spawnHook,
				exposeSessionEnvironment,
				ctx,
			);

			// run_in_background:bg-shell 扩展的启动桥(见 core/bg-shell-bridge.ts)。bridge 未注册
			// (扩展未装载/被禁用/被 reload 注销)、注入了自定义/远端 operations(bg 只能本地
			// spawn, SSH/远端后端的命令后台化会把副作用落在错误机器)或 handler 拒收(子会话
			// sessionId 不匹配)时,前台照常执行 —— 后台被禁用时走前台,行为零漂移,
			// 后台字段静默无效但行为零漂移。
			// 走后台时不做 cwd 持久化(bg 子进程的 `cd` 不回写会话 cwd, 后台任务走独立 shell)。
			if (runInBackground === true && options?.operations === undefined) {
				// 按调用方会话取桥 —— 同进程多主 AgentSession(SDK 宿主)下各归各桥,
				// 旧会话不再被新会话注册覆盖;会话槽无此 id 时兜底匿名槽(未见 session_start 的会话)。
				const bridge = getBgShellBridge(ctx?.sessionManager.getSessionId?.() as string | undefined);
				if (bridge) {
					const handled = await bridge.startBackground({
						toolCallId,
						command: spawnContext.command,
						cwd: spawnContext.cwd,
						env: spawnContext.env,
						timeout,
						// 后台与前台同壳 —— settings 的 shellPath 随桥载荷下发,扩展不再退默认壳。
						shellPath: options?.shellPath,
						ctx,
					});
					if (handled) {
						return {
							content: handled.content,
							details: handled.details as BashToolDetails | undefined,
						};
					}
				}
			}

			// 回读值更新持久 cwd,越出会话根子树则拉回并给出提示(只进成功路径的 content,
			// 失败/timeout/abort 不带)。远端 ops 不返回 cwdAfter
			// 时退化为固定 cwd。
			let resetNote = "";
			// 提示行格式:`<trimEnd 后的输出>\nShell cwd was reset to X` — 空输出只有提示行,非空输出接尾部。
			const withResetNote = (text: string): string => {
				if (!resetNote) return text;
				return text ? `${text.trimEnd()}\n${resetNote}` : resetNote;
			};

			try {
				let exitCode: number | null;
				try {
					const result = await ops.exec(spawnContext.command, spawnContext.cwd, {
						onData: handleData,
						signal,
						timeout,
						env: spawnContext.env,
					});
					exitCode = result.exitCode;
					resetNote = shellCwd.sync(result.cwdAfter);
				} catch (err) {
					// 拉回判定在错误路径同样执行(文件没写时只做判定);文案在错误路径不追加。
					shellCwd.sync(undefined);
					const errorText = cleanOutput(formatError(await finishOutput()));
					// interrupted 时附加 <error>Command was aborted before completion</error>
					if (err instanceof Error && err.message === "aborted") {
						const abortNote = "<error>Command was aborted before completion</error>";
						throw new Error(errorText ? `${errorText}\n${abortNote}` : abortNote);
					}
					// 超时文案:`Command timed out after ${formatDuration(ms)}`(如 600000ms → "10m 0s")。
					// 状态行必须保持末尾(output-anomaly-guard 的 isTimeoutResult 尾部锚定)。
					if (err instanceof Error && err.message.startsWith("timeout:")) {
						const timeoutMs = Number(err.message.split(":")[1]);
						const duration = Number.isFinite(timeoutMs) ? formatDurationText(timeoutMs) : "?";
						const timeoutStatus = `Command timed out after ${duration}`;
						throw new Error(errorText ? `${errorText}\n${timeoutStatus}` : timeoutStatus);
					}
					throw err;
				}

				const snapshot = await finishOutput();
				if (exitCode === null) {
					// 自定义/远程 ops 允许返回 null:按失败处理并保留已产出的部分输出,不得当作成功。
					const errorText = cleanOutput(formatError(snapshot));
					throw new Error(
						errorText
							? `${errorText}\nCommand terminated without an exit code`
							: "Command terminated without an exit code",
					);
				}
				if (exitCode !== 0) {
					// 语义判定用模型原始 command(不带 commandPrefix/spawnHook 改写,排除 wrapper 干扰)
					const interpretation = interpretExitCode(command, exitCode);
					if (interpretation.isError) {
						// 错误文案:首行 "Exit code N",后随命令输出
						const errorText = cleanOutput(formatError(snapshot));
						throw new Error(errorText ? `Exit code ${exitCode}\n${errorText}` : `Exit code ${exitCode}`);
					}
					// 语义命令的 exit 1(grep 无匹配 / diff 有差异 / test 为假):不置错误,按普通结果返回,
					// LingCode: expose silent predicate results to the model as well as the UI.
					const { text, details } = await formatSuccess(snapshot);
					const resultDetails: BashToolDetails | undefined = interpretation.message
						? { ...(details ?? {}), returnCodeInterpretation: interpretation.message }
						: details;
					return {
						content: [
							{
								type: "text",
								text: withResetNote(cleanOutput(text) || interpretation.message || EMPTY_OUTPUT_TEXT),
							},
						],
						details: resultDetails,
					};
				}
				const { text: successText, details } = await formatSuccess(snapshot);
				return {
					content: [{ type: "text", text: withResetNote(cleanOutput(successText)) || EMPTY_OUTPUT_TEXT }],
					details,
				};
			} finally {
				clearUpdateTimer();
			}
		},
		renderCall(args, _theme, context) {
			const state = context.state;
			if (context.executionStarted && state.startedAt === undefined) {
				state.startedAt = Date.now();
				state.endedAt = undefined;
			}
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			text.setText(formatBashCall(args));
			return text;
		},
		renderResult(result, options, _theme, context) {
			const state = context.state;
			if (state.startedAt !== undefined && options.isPartial && !state.interval) {
				state.interval = setInterval(() => context.invalidate(), 1000);
			}
			if (!options.isPartial || context.isError) {
				state.endedAt ??= Date.now();
				if (state.interval) {
					clearInterval(state.interval);
					state.interval = undefined;
				}
			}
			const component =
				(context.lastComponent as BashResultRenderComponent | undefined) ?? new BashResultRenderComponent();
			rebuildBashResultRenderComponent(
				component,
				result as any,
				options,
				context.showImages,
				state.startedAt,
				state.endedAt,
				context.durationMs,
			);
			component.invalidate();
			return component;
		},
	};
}

export function createBashTool(cwd: string, options?: BashToolOptions): AgentTool<typeof bashSchema> {
	const definition = createBashToolDefinition(cwd, options);
	const tool = wrapToolDefinition(definition);
	Object.assign(tool, {
		promptSnippet: definition.promptSnippet,
		promptGuidelines: definition.promptGuidelines,
	});
	return tool;
}
