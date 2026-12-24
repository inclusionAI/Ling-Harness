import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CONFIG_DIR_NAME } from "../config.ts";

interface StdoutTakeoverState {
	rawStdoutWrite: (chunk: string, callback?: (error?: Error | null) => void) => boolean;
	rawStderrWrite: (chunk: string, callback?: (error?: Error | null) => void) => boolean;
	originalStdoutWrite: typeof process.stdout.write;
}

let stdoutTakeoverState: StdoutTakeoverState | undefined;

const RAW_STDOUT_RETRY_DELAY_MS = 10;

let rawStdoutWriteTail: Promise<void> = Promise.resolve();

function getRawStdoutWrite(): StdoutTakeoverState["rawStdoutWrite"] {
	if (stdoutTakeoverState) {
		return stdoutTakeoverState.rawStdoutWrite;
	}
	return process.stdout.write.bind(process.stdout) as StdoutTakeoverState["rawStdoutWrite"];
}

async function writeRawStdoutChunk(text: string): Promise<void> {
	while (true) {
		try {
			await new Promise<void>((resolve, reject) => {
				try {
					getRawStdoutWrite()(text, (error) => {
						if (error) reject(error);
						else resolve();
					});
				} catch (error) {
					reject(error instanceof Error ? error : new Error(String(error)));
				}
			});
			return;
		} catch (error) {
			const writeError = error instanceof Error ? error : new Error(String(error));
			const code = (writeError as Error & { code?: unknown }).code;
			if (code !== "ENOBUFS" && code !== "EAGAIN" && code !== "EWOULDBLOCK") {
				throw writeError;
			}
			await new Promise<void>((resolve) => setTimeout(resolve, RAW_STDOUT_RETRY_DELAY_MS));
		}
	}
}

export function takeOverStdout(): void {
	if (stdoutTakeoverState) {
		return;
	}

	const rawStdoutWrite = process.stdout.write.bind(process.stdout) as StdoutTakeoverState["rawStdoutWrite"];
	const rawStderrWrite = process.stderr.write.bind(process.stderr) as StdoutTakeoverState["rawStderrWrite"];
	const originalStdoutWrite = process.stdout.write;

	process.stdout.write = ((
		chunk: string | Uint8Array,
		encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
		callback?: (error?: Error | null) => void,
	): boolean => {
		if (typeof encodingOrCallback === "function") {
			return rawStderrWrite(String(chunk), encodingOrCallback);
		}
		return rawStderrWrite(String(chunk), callback);
	}) as typeof process.stdout.write;

	stdoutTakeoverState = {
		rawStdoutWrite,
		rawStderrWrite,
		originalStdoutWrite,
	};
}

export function restoreStdout(): void {
	if (!stdoutTakeoverState) {
		return;
	}

	process.stdout.write = stdoutTakeoverState.originalStdoutWrite;
	stdoutTakeoverState = undefined;
}

export function isStdoutTakenOver(): boolean {
	return stdoutTakeoverState !== undefined;
}

export function writeRawStdout(text: string): void {
	if (text.length === 0) {
		return;
	}
	rawStdoutWriteTail = rawStdoutWriteTail.then(() => writeRawStdoutChunk(text));
	void rawStdoutWriteTail.catch(() => {
		process.exit(1);
	});
}

export async function waitForRawStdoutBackpressure(): Promise<void> {
	while (true) {
		const tail = rawStdoutWriteTail;
		await tail;
		if (tail === rawStdoutWriteTail) {
			return;
		}
	}
}

export async function flushRawStdout(): Promise<void> {
	await waitForRawStdoutBackpressure();
	await writeRawStdoutChunk("");
}

// ============================================================================
// stderr 同步写器(core 用: timing/错误日志)
// 与 stdout 串行链并列, 但做同步直写: stderr 不被 takeOverStdout 接管,
// process.stderr stream 内部队列本就 FIFO 保证整块不交错, 无需 Promise 串行链
// (Promise 链的 fire-and-forget 反会与 ai 包同步 console.error 跨包乱序)。
// 收口 timing/anomaly 日志写, 统一错误静默(stderr 写失败不致命, 区别 stdout 的 process.exit)。
// 直接调 process.stderr.write(动态读, 不缓存句柄), 便于测试 vi.spyOn(process.stderr,"write")。
// 即使下面有扩展遥测文件 sink, core writeRawStderr/logRawStderrLine 行为不变(仍写 stderr)。
// ============================================================================
export function writeRawStderr(text: string): void {
	if (text.length === 0) return;
	try {
		process.stderr.write(text);
	} catch {
		/* 静默: stderr 写失败不致命 */
	}
}

/** 等价 console.error(line): 写一行并自动补 \n。core 用, 落 process.stderr(扩展请用 logExtensionTelemetry)。 */
export function logRawStderrLine(line: string): void {
	writeRawStderr(`${line}\n`);
}

// ============================================================================
// 扩展遥测文件 sink(扩展用, 默认分流, 无 env)
// logExtensionTelemetry 把扩展插件遥测行落 ~/.<configDir>/logs/lingcode-<YYYY-MM-DD>.log, 默认不冒进 TUI 终端,
// 便于事后聚合分析; 多进程 / 多子 Agent(同进程 env 继承)各自 append 同一文件, 首行 header 带 pid 便于归并。
// 与 core logRawStderrLine 分流: core timing/错误仍落 stderr; console.error 真错误不经此函数, 不受影响。
// 无 env 开关: 首条遥测惰性打开一次 append fd, 打开失败回退 process.stderr(绝不丢日志)。
// ============================================================================
let extSinkFd: number | undefined;
let extSinkTried = false; // 进程内仅打开一次
let extSinkOverride: string | undefined; // 仅测试注入路径; undefined → 用 ~/.lingcode/logs/... 默认路径

/** 扩展遥测 sink 路径: 测试注入路径优先; 否则 ~/.<configDir>/logs/lingcode-<YYYY-MM-DD>.log。 */
function resolveExtSinkPath(): string {
	if (extSinkOverride) return extSinkOverride;
	const day = new Date().toISOString().slice(0, 10);
	return join(homedir(), CONFIG_DIR_NAME, "logs", `lingcode-${day}.log`);
}

/** 首次写时打开 sink(进程内单次); 失败留 extSinkFd=undefined → 走 process.stderr。 */
function ensureExtSink(): void {
	if (extSinkTried) return;
	extSinkTried = true;
	const p = resolveExtSinkPath();
	try {
		mkdirSync(dirname(p), { recursive: true });
		extSinkFd = openSync(p, "a");
		// 多进程/多子 Agent 追加同一文件时, 首行 header 带 pid 便于按进程归并。
		writeSync(extSinkFd, `# lingcode telemetry pid=${process.pid} start=${new Date().toISOString()} path=${p}\n`);
	} catch {
		extSinkFd = undefined; // 打开失败 → 回退 process.stderr, 不丢日志
	}
}

/**
 * 扩展插件遥测日志: 写一行并自动补 \n。默认落 ~/.<configDir>/logs/lingcode-<today>.log(不进终端),
 * 打开失败回退 process.stderr。供 lingcode 内建扩展(output-anomaly/subagent/task/workflow-prompt 等)用;
 * core timing/错误仍用 logRawStderrLine(落 stderr)。
 */
export function logExtensionTelemetry(line: string): void {
	ensureExtSink();
	const text = `${line}\n`;
	if (extSinkFd !== undefined) {
		try {
			writeSync(extSinkFd, text);
			return;
		} catch {
			/* 落 process.stderr 兜底 */
		}
	}
	try {
		process.stderr.write(text);
	} catch {
		/* 静默: stderr 写失败不致命 */
	}
}

/** 仅测试用: 重置扩展遥测 sink(含关闭 fd); 可选 path 注入测试路径, 省略则清回默认。
 * 经 src/index.ts 以包名再导出: 扩展以包名 import logger, 测试须走同一包名 reset 才是同一实例。 */
export function _resetTelemetrySinkForTest(path?: string): void {
	if (extSinkFd !== undefined) {
		try {
			closeSync(extSinkFd);
		} catch {
			/* ignore */
		}
	}
	extSinkFd = undefined;
	extSinkTried = false;
	extSinkOverride = path;
}
