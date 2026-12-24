import { type Static, Type } from "typebox";
import type { AgentHarnessTool } from "../types.ts";
import { getOrThrow } from "../types.ts";
import {
	BASH_CWD_READ_LIMIT,
	BASH_MAX_TIMEOUT_MS,
	cleanOutput,
	formatDuration,
	generatePreview,
	hasDotSegment,
	interpretExitCode,
	isAbsoluteLike,
	isWithinPath,
	persistedOutputMessage,
	shellCwdResetNote,
	shellQuote,
} from "../utils/bash-utils.ts";
import { executeShellWithCapture, type ShellCaptureProgress } from "../utils/shell-output.ts";
import type { TruncationResult } from "../utils/truncate.ts";
import type { ExecutionToolContext } from "./tool-context.ts";

// timeout 语义:毫秒,传参以参数为准(不回填默认覆盖显式值);超过合理性上限 BASH_MAX_TIMEOUT_MS 在此直接拒绝,
// 不落到 env 的 resolveTimeoutMs(其在 >2^31-1 ms 时才报错,且报成 executionError code="timeout",
// 会被下面 ~294 行渲染成"Command timed out after 28d..."的假已耗时状态行)。env 的 ShellExecOptions.timeout 契约仍是秒,调用处换算。
const BASH_UPDATE_THROTTLE_MS = 100;

const PERSISTED_PREVIEW_HEAD_CHARS = 16_384;

const bashSchema = Type.Object({
	command: Type.String({ description: "Bash command to execute" }),
	timeout: Type.Optional(Type.Number({ description: "Timeout in milliseconds (optional, no default timeout)" })),
});

export type BashToolInput = Static<typeof bashSchema>;

export interface BashToolDetails {
	truncation?: TruncationResult;
	fullOutputPath?: string;
	/** 语义化退出码解释(仅 UI 消费)。 */
	returnCodeInterpretation?: string;
}

// 落盘阈值按 UTF-8 字节计(30000):与按字节截断/落盘读取的口径一致,
// 多字节内容(如中文)不会因字符数换算提前落盘。
const BASH_MAX_OUTPUT_BYTES = 30_000;

export interface BashExecution {
	command: string;
	cwd: string;
	env: Record<string, string>;
	inheritEnv: boolean;
}

export type BashPrepare<TContext extends ExecutionToolContext = ExecutionToolContext> = (
	execution: BashExecution,
	context: TContext,
	signal?: AbortSignal,
) => void | Promise<void>;

export interface BashToolOptions<TContext extends ExecutionToolContext = ExecutionToolContext> {
	commandPrefix?: string;
	prepare?: BashPrepare<TContext>;
}

/** 校验合法性与合理性。显式传值以参数为准(不回填默认);仅拒绝越界值(非有限/非正/超过 max),合法区间内一律按参数执行。 */
function validateTimeout(timeout: number | undefined): void {
	if (timeout === undefined) return;
	if (!Number.isFinite(timeout) || timeout <= 0) {
		throw new Error("Invalid timeout: must be a finite number of milliseconds");
	}
	if (timeout > BASH_MAX_TIMEOUT_MS) {
		throw new Error(`Invalid timeout: maximum is ${BASH_MAX_TIMEOUT_MS} milliseconds`);
	}
}

/** ShellExecOptions.timeout 的契约是秒;工具 schema 与编码侧统一为毫秒,只在此边界换算。 */
function toShellTimeoutSeconds(timeout: number | undefined): number | undefined {
	return timeout === undefined ? undefined : timeout / 1000;
}

/** harness 不能读 `process.platform`(保持 browser bundle 干净),用 env 里路径的形状判定 Windows 宿主域。 */
function looksLikeWindowsPath(path: string): boolean {
	return /^[A-Za-z]:[\\/]/.test(path) || path.includes("\\");
}

export function createBashTool<TContext extends ExecutionToolContext = ExecutionToolContext>(
	options?: BashToolOptions<TContext>,
): AgentHarnessTool<TContext, typeof bashSchema, BashToolDetails | undefined> {
	// cwd 持久化:状态挂在 env(会话的执行环境)上 —— 工具重建后延续,
	// 其余工具也读同一个 env.cwd;fork/子代理各自 env → 各自独立,互不干扰。
	// 会话初值(逻辑域)=首次执行时的 env.cwd。
	// `cd` 之后把新目录写回 `env.cwd`:harness 其余工具都按 env.cwd 解析相对路径,写回后它们与
	// Bash 的当前目录一致(所有工具读同一个会话级 cwd)。
	let persistedCwd: string | undefined;
	let sessionCwd: string | undefined;
	let sessionCwdPhysical: string | undefined;
	/** 本工具最后写进 `env.cwd` 的值:用于识别"宿主中途换了工作区"(env.cwd 与本工具写入不符)。 */
	let envCwdWritten: string | undefined;
	return {
		name: "Bash",
		label: "Bash",
		// cwd 句如实说明作用域:cwd 跨命令持久,且是其他工具相对路径的解析基准。
		description: `Execute a bash command in the current working directory. Returns stdout and stderr. Working directory persists between calls, and relative paths in other tools follow it. Prefer absolute paths: \`cd\` outside the session directory is reset back to it. Output larger than ${BASH_MAX_OUTPUT_BYTES} bytes is truncated: the full output is saved to a temp file and only a head preview is returned. Optionally provide a timeout in milliseconds (max ${BASH_MAX_TIMEOUT_MS}).`,
		parameters: bashSchema,
		// 宿主若用核心 loop 跑这些工具:Bash 是批内屏障(同一轮内不并行),避免同一轮里
		// `cd` 与相对路径工具竞态;harness 自身不执行工具,该字段由宿主 loop 消费。
		executionMode: "sequential",
		async execute(_toolCallId, { command, timeout }, signal, onUpdate, context) {
			validateTimeout(timeout);
			const { env } = context;
			// 会话初值(逻辑域):首次执行取 env.cwd;宿主中途改了 env.cwd(非本工具写入,如切换工作区)
			// 则重取为新的基准。
			if (sessionCwd === undefined || env.cwd !== envCwdWritten) {
				sessionCwd = env.cwd;
				sessionCwdPhysical = undefined;
				persistedCwd = sessionCwd;
			}
			const originalCwd = sessionCwd;
			// 域规则:起步/展示用逻辑拼写;`pwd -P` 回读的是物理路径,拉回判定先在逻辑域短路,
			// 未动过(仍等于会话初值)就不判,避免跨域误判(如自定义 env 未回写)。
			persistedCwd ??= originalCwd;
			// cwd 变更统一出口:写回 env.cwd(harness 其余工具的解析基准),并记住本工具写入的值。
			// 只读 cwd 的宿主实现(赋值抛错)不影响 Bash 自身的持久 cwd,只是其余工具不跟随。
			const applyCwd = (next: string): void => {
				persistedCwd = next;
				envCwdWritten = next;
				try {
					env.cwd = next;
				} catch {
					// 宿主 env 将 cwd 暴露为只读:忽略,退化为此前的"仅 Bash 自身持久"行为
				}
			};
			// 会话根物理域(懒算一次):只在 cwd 真漂移过时才需要,避免每条命令多一次 env 往返。
			const resolveSessionCwdPhysical = async (): Promise<string> => {
				if (sessionCwdPhysical !== undefined) return sessionCwdPhysical;
				const canonical = await env.canonicalPath(originalCwd);
				const physical = canonical.ok ? canonical.value : originalCwd;
				sessionCwdPhysical = physical;
				return physical;
			};
			// cwd 消失恢复:回读值目录被删后拉回会话根,否则每条命令都撞
			// "Working directory does not exist"。harness 无 HOME/临时目录恢复序(env 不暴露),
			// 恢复目标只有会话 cwd;会话 cwd 本身也没了时交给 env 如实报 spawn 错误。
			if (persistedCwd !== originalCwd) {
				const currentInfo = await env.fileInfo(persistedCwd);
				if (!currentInfo.ok || currentInfo.value.kind !== "directory") applyCwd(originalCwd);
			}
			const execution: BashExecution = {
				command: options?.commandPrefix ? `${options.commandPrefix}\n${command}` : command,
				cwd: persistedCwd,
				env: {},
				inheritEnv: true,
			};
			await options?.prepare?.(execution, context, signal);
			// cwd 持久化靠 `eval <quoted cmd> && pwd -P > <tmpfile> + 执行后读回`;
			// eval 包裹与尾部 pwd 隔离,避免尾注释/尾分号破坏包装(详见 coding-agent 版注释)。
			// 包装放在 prepare 之后:prepare 拿到的仍是原始命令,且可覆盖 cwd(如注入固定目录)。
			// win32/远端宿主不启用回写:宿主临时路径与 shell 路径域可能不同(Git Bash 写不进盘符路径),
			// 回写失败会让每条命令都报错且污染输出。
			let cwdFilePath: string | undefined;
			let getLatestProgress: (() => ShellCaptureProgress) | undefined;
			let updateTimer: ReturnType<typeof setTimeout> | undefined;
			let updateDirty = false;
			let lastUpdateAt = 0;
			// 头部窗口:为 persisted-output preview 累积输出开头(harness 不依赖 node fs,
			// 保持 browser bundle 干净)。窗口内的内容与 capture.output(尾部窗口)同源。
			let headOutput = "";

			const emitOutputUpdate = (): void => {
				if (!onUpdate || !updateDirty || !getLatestProgress) return;
				updateDirty = false;
				lastUpdateAt = Date.now();
				const progress = getLatestProgress();
				onUpdate({
					content: [{ type: "text", text: progress.output }],
					details: {
						truncation: progress.truncation.truncated ? progress.truncation : undefined,
						fullOutputPath: progress.fullOutputPath,
					},
				});
			};
			const clearUpdateTimer = (): void => {
				if (!updateTimer) return;
				clearTimeout(updateTimer);
				updateTimer = undefined;
			};
			const scheduleOutputUpdate = (): void => {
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

			onUpdate?.({ content: [], details: undefined });
			try {
				// cwd 回读包装(放在 prepare 之后:prepare 拿到的是原始命令,且可覆盖 cwd)。
				// win32/远端宿主不启用回写:宿主临时路径与 shell 路径域可能不同(Git Bash 写不进盘符路径),
				// 回写失败会让每条命令都报错且污染输出。
				if (!looksLikeWindowsPath(originalCwd)) {
					const cwdFileResult = await env.createTempFile({ prefix: "pi-bash-cwd-", suffix: "" });
					if (cwdFileResult.ok) {
						cwdFilePath = cwdFileResult.value;
						// createTempFile 会建出文件,`>` 遇已存在文件在 noclobber(`set -C`)下会失败 → 先删掉;
						// 不用 `>|`(bash/zsh 专有,sh/dash/ash 下是语法错误)。
						await env.remove(cwdFilePath, { force: true });
						execution.command = `eval ${shellQuote(execution.command)} && pwd -P > ${shellQuote(cwdFilePath)}`;
					}
				}
				const capture = getOrThrow(
					await executeShellWithCapture(env, execution.command, {
						cwd: execution.cwd,
						env: execution.env,
						inheritEnv: execution.inheritEnv,
						timeout: toShellTimeoutSeconds(timeout),
						maxBytes: BASH_MAX_OUTPUT_BYTES,
						maxLines: Number.MAX_SAFE_INTEGER,
						abortSignal: signal,
						returnExecutionErrors: true,
						onChunk: (chunk, getProgress) => {
							if (headOutput.length < PERSISTED_PREVIEW_HEAD_CHARS) {
								headOutput += chunk.slice(0, PERSISTED_PREVIEW_HEAD_CHARS - headOutput.length);
							}
							getLatestProgress = getProgress;
							scheduleOutputUpdate();
						},
					}),
				);
				clearUpdateTimer();
				getLatestProgress = () => capture;
				updateDirty = true;
				emitOutputUpdate();

				const truncated = capture.truncation.truncated;
				let details: BashToolDetails | undefined;
				if (truncated) {
					details = { truncation: capture.truncation, fullOutputPath: capture.fullOutputPath };
				}

				// 成功路径:超阈值时模型收 persisted 头部 preview。
				// 头部窗口取 preview;窗口意外为空(远端 env 未回放 chunk)时降级用尾部窗口内容兜底
				// (封面语义,无假数据标记)。
				const successText = truncated
					? persistedOutputMessage({
							savedTo: capture.fullOutputPath ?? "(unavailable)",
							totalBytes: capture.truncation.totalBytes,
							...generatePreview(headOutput || capture.output),
						})
					: capture.output;
				// 错误路径:不做 persisted 包裹(输出直接抛错,不经落盘包裹)。
				// 保留尾部窗口(测试/构建失败的摘要行在输出尾部),截断时附落盘路径一行供模型回读。
				const errorText =
					truncated && capture.fullOutputPath
						? `${capture.output}\n\nFull output: ${capture.fullOutputPath}`
						: capture.output;
				const cleanErrorText = cleanOutput(errorText);

				// 回读 + 拉回:exit 0 才可能写出文件;读回值必须绝对、
				// 无 `.`/`..` 段、且是目录;偏离会话根子树则拉回初值 + 提示(只进成功路径)。
				let resetNote = "";
				if (cwdFilePath !== undefined && capture.exitCode === 0 && !capture.cancelled && !capture.executionError) {
					const readResult = await env.readTextFile(cwdFilePath);
					if (readResult.ok) {
						const raw = readResult.value;
						const nextCwd = raw.length > BASH_CWD_READ_LIMIT ? "" : raw.trim();
						if (nextCwd && isAbsoluteLike(nextCwd) && !hasDotSegment(nextCwd)) {
							const info = await env.fileInfo(nextCwd);
							if (info.ok && info.value.kind === "directory") applyCwd(nextCwd);
						}
					}
				}
				if (persistedCwd !== originalCwd && !isWithinPath(persistedCwd, await resolveSessionCwdPhysical())) {
					applyCwd(originalCwd);
					resetNote = shellCwdResetNote(originalCwd);
				}
				// 空输出只有提示行,非空输出 trimEnd 后换行接在尾部。
				const withResetNote = (text: string): string => {
					if (!resetNote) return text;
					return text ? `${text.trimEnd()}\n${resetNote}` : resetNote;
				};

				const appendStatus = (status: string): string => `${cleanErrorText ? `${cleanErrorText}\n` : ""}${status}`;
				// interrupted 时输出附加 <error>Command was aborted before completion</error>
				if (capture.cancelled) {
					throw new Error(appendStatus("<error>Command was aborted before completion</error>"));
				}
				// 超时文案:`Command timed out after ${formatDuration(ms)}`(工具 timeout 已是毫秒)。
				// 状态行保持末尾(output-anomaly-guard 的 isTimeoutResult 尾部锚定)。
				if (capture.executionError?.code === "timeout") {
					throw new Error(appendStatus(`Command timed out after ${formatDuration(timeout ?? 0)}`), {
						cause: capture.executionError,
					});
				}
				if (capture.executionError) throw capture.executionError;
				if (capture.exitCode !== 0 && capture.exitCode !== undefined) {
					// 语义判定用模型原始 command(不带 commandPrefix,排除 wrapper 干扰)
					const interpretation = interpretExitCode(command, capture.exitCode);
					if (interpretation.isError) {
						// 错误文案:首行 "Exit code N",后随命令输出
						throw new Error(
							cleanErrorText
								? `Exit code ${capture.exitCode}\n${cleanErrorText}`
								: `Exit code ${capture.exitCode}`,
						);
					}
					// 语义命令的 exit 1:不置错误,解释文案进 details 供 UI 展示。
					if (interpretation.message) {
						details ??= {};
						details.returnCodeInterpretation = interpretation.message;
					}
				}
				return {
					content: [
						{
							type: "text",
							text: withResetNote(cleanOutput(successText)) || "(Bash completed with no output)",
						},
					],
					details,
				};
			} finally {
				clearUpdateTimer();
				// 所有退出路径(含 capture 抛错/中断/超时)都清理 cwd 文件。
				if (cwdFilePath !== undefined) await env.remove(cwdFilePath, { force: true });
			}
		},
	};
}
