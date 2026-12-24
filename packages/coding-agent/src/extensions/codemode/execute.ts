/**
 * Runs one codemode script in the sandbox: builds the nested tool table from the session's callable
 * tools, records every call for the result details, and formats the script's output for the model.
 */
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AgentTool,
	type AgentToolResult,
	type AgentToolUpdateCallback,
	BASH_DEFAULT_TIMEOUT_MS,
} from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import {
	type CodemodeOutputItem,
	type CodemodeResult,
	CodemodeSandbox,
	type CodemodeTool,
	loadQuickJSWasm,
	parseCodemodeSource,
	renderToolSample,
	toCodemodeIdentifier,
} from "@earendil-works/pi-codemode";
import { getCodemodeWorkerSpecifier, getQuickJSWasmPath } from "../../config.ts";
import type { ExtensionContext } from "../../core/extensions/types.ts";
import { logRawStderrLine } from "../../core/output-guard.ts";
import type { SessionEntry } from "../../core/session-manager.ts";
import { Bm25Ranker, createToolSearchDocument, validateToolSearchInput } from "../tool-search/tool.ts";
import {
	CODEMODE_DEFAULT_MAX_OUTPUT_TOKENS,
	CODEMODE_MEMORY_LIMIT_BYTES,
	CODEMODE_STORE_ENTRY_TYPE,
	type CodemodeNestedCall,
	type CodemodeStoreEntryData,
	type CodemodeToolDetails,
	type CodemodeToolInput,
	type CodemodeToolOptions,
	getCodemodeCallableTools,
	MAX_RECORDED_CALLS,
	toCodemodeDeclaration,
} from "./tool.ts";

/**
 * Budget for one script when the source sets no `timeout_ms`. It has to cover the longest default a
 * callable tool may take, or the script kills the call it wrapped: `Bash` allows one command to run
 * for 10 minutes, so a shorter script turned every long command into "Execution timed out" with the
 * work lost. Taken from Bash's own default so the two cannot drift apart.
 */
const CODEMODE_SCRIPT_BUDGET_MS = BASH_DEFAULT_TIMEOUT_MS;
const ARGS_PREVIEW_CHARS = 200;
const ERROR_PREVIEW_CHARS = 500;
/** Characters per token when estimating the output budget. */
const CHARS_PER_TOKEN = 4;
/**
 * Scripts one process may have in flight. Each worker holds a QuickJS VM with its own heap, so an
 * unbounded number of parallel codemode sessions could exhaust memory. Allow one replacement while
 * a cancelled worker is still exiting (upstream 3daa20280).
 */
const MAX_CONCURRENT_CODEMODE_WORKERS = 2;
let activeCodemodeWorkers = 0;

function truncateText(text: string, maxChars: number): string {
	return text.length > maxChars ? `${text.slice(0, maxChars - 3)}...` : text;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function previewArgs(args: unknown): string {
	if (args === undefined) return "";
	try {
		return truncateText(JSON.stringify(args) ?? "", ARGS_PREVIEW_CHARS);
	} catch {
		return "";
	}
}

function textOf(result: AgentToolResult<unknown>): string {
	return (result.content ?? [])
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

/** Like the script's `text()`: strings as is, other values as compact JSON. */
function valueText(value: unknown): string {
	if (typeof value === "string") return value;
	return JSON.stringify(value) ?? String(value);
}

function isStoreEntryData(data: unknown): data is CodemodeStoreEntryData {
	if (typeof data !== "object" || data === null) return false;
	const { set, delete: deleted } = data as Partial<CodemodeStoreEntryData>;
	return (
		typeof set === "object" &&
		set !== null &&
		Array.isArray(deleted) &&
		deleted.every((key: unknown) => typeof key === "string")
	);
}

/** Values of `load()`: the `codemode-store` entries on the branch, applied from the root. */
export function readCodemodeStore(branch: readonly SessionEntry[]): Record<string, unknown> {
	const store = new Map<string, unknown>();
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== CODEMODE_STORE_ENTRY_TYPE) continue;
		if (!isStoreEntryData(entry.data)) continue;
		for (const key of entry.data.delete) store.delete(key);
		for (const [key, value] of Object.entries(entry.data.set)) store.set(key, value);
	}
	return Object.fromEntries(store);
}

/**
 * Lay out the script's output so the model can tell items apart: providers join adjacent text
 * blocks with a newline or with nothing. With more than one text item (`text()` or the returned
 * value), each starts with a `==> text N/M <==` line. `console.*` lines follow all other output in
 * one `<console_output>` block.
 */
function formatOutput(output: readonly CodemodeOutputItem[]): (TextContent | ImageContent)[] {
	const total = output.filter((item) => item.type === "text" && !item.console).length;
	const items: (TextContent | ImageContent)[] = [];
	const consoleLines: string[] = [];
	let index = 0;
	for (const item of output) {
		if (item.type === "image") {
			items.push({ type: "image", data: item.data, mimeType: item.mimeType });
		} else if (item.console) {
			consoleLines.push(item.text);
		} else {
			index++;
			items.push({ type: "text", text: total > 1 ? `==> text ${index}/${total} <==\n${item.text}` : item.text });
		}
	}
	if (consoleLines.length > 0) {
		items.push({ type: "text", text: `<console_output>\n${consoleLines.join("\n")}\n</console_output>` });
	}
	return items;
}

/**
 * Join adjacent text items into one, each part starting on its own line. The separator check looks
 * at the last non-empty part, not the joined text: reading the end of a growing concatenation makes
 * V8 copy it on every item, which is quadratic (upstream f11e50f72, #10678).
 */
function joinAdjacentText(items: (TextContent | ImageContent)[]): (TextContent | ImageContent)[] {
	const joined: (TextContent | ImageContent)[] = [];
	let parts: string[] = [];
	let lastPart = "";
	const flush = () => {
		if (parts.length > 0) joined.push({ type: "text", text: parts.join("") });
		parts = [];
		lastPart = "";
	};
	for (const item of items) {
		if (item.type !== "text") {
			flush();
			joined.push(item);
			continue;
		}
		if (lastPart !== "" && !lastPart.endsWith("\n")) {
			parts.push("\n");
			lastPart = "\n";
		}
		parts.push(item.text);
		if (item.text !== "") lastPart = item.text;
	}
	flush();
	return joined;
}

function formatCallSummary(calls: readonly CodemodeNestedCall[]): string {
	if (calls.length === 0) return "No tool calls were made.";
	return `Tool calls made before the failure (they are not undone): ${calls.map((call) => `${call.name} (${call.status})`).join(", ")}`;
}

/**
 * What a timed-out script leaves to do differently. The default budget matches `Bash`'s own default,
 * so a nested call that needs longer has to say so twice: a larger script budget, and its own
 * timeout at or below it. Without this the model only saw the deadline and retried the same call.
 */
const TIMEOUT_HINT = [
	"The script and its running nested calls were cancelled.",
	"A nested tool that legitimately needs longer needs a larger script budget on the first line,",
	'for example // @options: {"timeout_ms": 1800000}, with the call\'s own timeout at or below it.',
].join("\n");

function formatError(result: Extract<CodemodeResult, { ok: false }>, calls: readonly CodemodeNestedCall[]): string {
	const { error } = result;
	const head =
		error.kind === "script"
			? (error.stack ?? `${error.name ?? "Error"}: ${error.message}`)
			: error.kind === "timeout"
				? `Script timed out: ${error.message}\n\n${TIMEOUT_HINT}`
				: error.kind === "aborted"
					? `Script aborted: ${error.message}`
					: `Script sandbox failed: ${error.message}`;
	return `${head}\n\n${formatCallSummary(calls)}`;
}

/** Write the full text output to a temp file, like bash does for truncated output. */
async function spillOutput(text: string): Promise<{ path: string } | { error: string }> {
	try {
		const path = join(tmpdir(), `pi-codemode-${randomBytes(8).toString("hex")}.txt`);
		// Only the owner can read it: tool output may contain secrets.
		await writeFile(path, text, { mode: 0o600 });
		return { path };
	} catch (error) {
		return { error: errorMessage(error) };
	}
}

/**
 * Apply the token budget: when the combined text exceeds it, the text items become one item that
 * keeps the start and end of the text, and images follow it. The full text is written to a temp
 * file.
 */
async function truncateOutput(
	items: (TextContent | ImageContent)[],
	maxTokens: number,
): Promise<{ items: (TextContent | ImageContent)[]; fullOutputPath?: string }> {
	const texts = items.filter((item): item is TextContent => item.type === "text").map((item) => item.text);
	const combined = texts.join("\n");
	const budget = maxTokens * CHARS_PER_TOKEN;
	if (texts.length === 0 || combined.length <= budget) return { items };
	const headChars = Math.floor(budget / 2);
	const tailChars = budget - headChars;
	const removed = combined.length - headChars - tailChars;
	const head = combined.slice(0, headChars);
	const tail = tailChars > 0 ? combined.slice(-tailChars) : "";
	let text = `Warning: truncated output (original token count: ${Math.ceil(combined.length / CHARS_PER_TOKEN)})\nTotal output lines: ${combined.split("\n").length}\n\n${head}…${Math.ceil(removed / CHARS_PER_TOKEN)} tokens truncated…${tail}`;
	const spilled = await spillOutput(combined);
	text +=
		"path" in spilled
			? `\n\n[Full output: ${spilled.path} (read with offset/limit)]`
			: `\n\n[Could not save the full output: ${spilled.error}]`;
	return {
		items: [{ type: "text", text }, ...items.filter((item) => item.type === "image")],
		...("path" in spilled ? { fullOutputPath: spilled.path } : {}),
	};
}

/**
 * `searchTools()` and `describeTool()`: ranked search and lookup over the script's nested tools, so
 * a script can use a tool the description left out (for example a `deferred` tool).
 */
function createDiscoveryGlobals(
	tools: readonly AgentTool<any>[],
	samples: ReadonlyMap<string, string>,
): CodemodeTool[] {
	const ranker = new Bm25Ranker();
	const entry = (name: string) => ({ name: toCodemodeIdentifier(name), description: samples.get(name) ?? "" });
	return [
		{
			name: "searchTools",
			spread: true,
			execute: (args) => {
				const [query, searchOptions] = args as [unknown, { limit?: unknown } | undefined];
				const validated = validateToolSearchInput(query, searchOptions?.limit);
				const documents = tools.map((tool) => createToolSearchDocument(tool));
				return ranker.rank(validated.query, documents, validated.limit).map((match) => entry(match.name));
			},
		},
		{
			name: "describeTool",
			spread: true,
			execute: (args) => {
				const [name] = args as unknown[];
				if (typeof name !== "string") throw new Error("describeTool() expects a tool name");
				const tool = tools.find(
					(candidate) => candidate.name === name || toCodemodeIdentifier(candidate.name) === name,
				);
				return tool ? samples.get(tool.name) : undefined;
			},
		},
	];
}

/**
 * The value a script receives for a nested call: a tool that declares `outputSchema` resolves to its
 * `structuredContent`, also for error results that carry one; any other tool resolves to its text
 * content. Other failures reject with the tool's error text.
 */
function toScriptValue(tool: AgentTool<any>, outcome: Awaited<ReturnType<ExtensionContext["executeTool"]>>): unknown {
	const { result } = outcome;
	if (tool.outputSchema && result.structuredContent !== undefined) return result.structuredContent;
	const text = textOf(result);
	if (outcome.isError) throw new Error(text || `Tool "${tool.name}" failed`);
	return text;
}

/**
 * Run one script. Nested calls go through `ctx.executeTool()`, so they use the same argument
 * validation and `tool_call` / `tool_result` hooks as direct calls, and only the callable tools are
 * reachable from the script.
 */
export async function executeCodemode(
	toolCallId: string,
	input: CodemodeToolInput,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<CodemodeToolDetails | undefined> | undefined,
	ctx: ExtensionContext,
	options: CodemodeToolOptions = {},
): Promise<AgentToolResult<CodemodeToolDetails | undefined>> {
	const startedAt = performance.now();
	const { code, options: sourceOptions } = parseCodemodeSource(input.code);
	const calls: CodemodeNestedCall[] = [];
	let callsTruncated = false;
	const snapshot = (): CodemodeToolDetails => ({
		calls: calls.map((call) => ({ ...call })),
		...(callsTruncated ? { callsTruncated: true as const } : {}),
	});
	const publish = () => onUpdate?.({ content: [], details: snapshot() });
	// Show the script as running before its first nested call, so the row's timer starts.
	publish();

	let callCount = 0;
	// The callable tools are what `ctx.executeTool()` accepts: the active `direct` tools and the
	// registered `codemode`/`deferred` tools. The same set is what the codemode description lists,
	// so `ALL_TOOLS` and the script calls agree with the session.
	const guidelines = options.getToolGuidelines?.();
	const callable = getCodemodeCallableTools(ctx.tools);
	// `ALL_TOOLS` entries and `describeTool()` carry the rendered declaration.
	const samples = new Map<string, string>();
	const sandboxTools: CodemodeTool[] = callable.map((tool) => {
		const declaration = toCodemodeDeclaration(tool, guidelines?.get(tool.name));
		const sample = renderToolSample(declaration);
		samples.set(tool.name, sample);
		return {
			name: tool.name,
			description: sample,
			inputSchema: declaration.inputSchema,
			outputSchema: declaration.outputSchema,
			execute: async (args, { signal: callSignal }) => {
				const id = `${toolCallId}/${++callCount}`;
				const record: CodemodeNestedCall | undefined =
					calls.length < MAX_RECORDED_CALLS
						? { id, name: tool.name, args: previewArgs(args), status: "running" }
						: undefined;
				if (record) {
					calls.push(record);
					publish();
				} else {
					callsTruncated = true;
				}
				const callStartedAt = performance.now();
				let outcome: Awaited<ReturnType<ExtensionContext["executeTool"]>>;
				try {
					outcome = await ctx.executeTool(tool.name, args, { signal: callSignal, toolCallId: id });
				} catch (error) {
					const message = truncateText(errorMessage(error), ERROR_PREVIEW_CHARS);
					if (record) {
						record.durationMs = Math.round(performance.now() - callStartedAt);
						record.status = callSignal.aborted ? "cancelled" : "error";
						record.error = message;
						publish();
					}
					// Not found, not callable, or invalid arguments: the script sees the error text.
					throw new Error(message);
				}
				if (record) {
					record.durationMs = outcome.durationMs;
					if (outcome.isError) {
						record.status = callSignal.aborted ? "cancelled" : "error";
						record.error = truncateText(
							textOf(outcome.result) || `Tool "${tool.name}" failed`,
							ERROR_PREVIEW_CHARS,
						);
					} else {
						record.status = "ok";
					}
					publish();
				}
				// `toScriptValue` decides: a tool that declares an `outputSchema` resolves to its
				// `structuredContent` (also when the result is an error); other failures reject.
				return toScriptValue(tool, outcome);
			},
		};
	});

	const sandbox = new CodemodeSandbox({
		tools: sandboxTools,
		globals: createDiscoveryGlobals(callable, samples),
		// `// @options: {"timeout_ms": ...}` wins; otherwise the budget above, which is Bash's default.
		timeoutMs: sourceOptions.timeoutMs ?? CODEMODE_SCRIPT_BUDGET_MS,
		memoryLimitBytes: CODEMODE_MEMORY_LIMIT_BYTES,
		wasm: loadQuickJSWasm(getQuickJSWasmPath()),
		workerUrl: getCodemodeWorkerSpecifier(),
		acquireWorker: () => {
			if (activeCodemodeWorkers >= MAX_CONCURRENT_CODEMODE_WORKERS) {
				throw new Error(
					`Codemode worker limit reached (${MAX_CONCURRENT_CODEMODE_WORKERS} workers are still running or shutting down). Retry after they exit.`,
				);
			}
			activeCodemodeWorkers++;
			return () => {
				activeCodemodeWorkers--;
			};
		},
	});

	let result: CodemodeResult;
	try {
		const store = readCodemodeStore(ctx.sessionManager.getBranch());
		result = await sandbox.execute(code, { signal, store });
	} finally {
		await sandbox.close();
	}
	// Calls still marked running were cut off by the script ending, a timeout, or an abort.
	for (const call of calls) {
		if (call.status === "running") call.status = "cancelled";
	}

	const scriptOutput = [...result.output];
	if (result.ok) {
		const { set, delete: deleted } = result.storeWrites;
		if (Object.keys(set).length > 0 || deleted.length > 0) {
			options.appendEntry?.(CODEMODE_STORE_ENTRY_TYPE, { set, delete: deleted });
		}
		// A returned value is appended like text().
		if (result.value !== undefined) scriptOutput.push({ type: "text", text: valueText(result.value) });
	}
	const items = formatOutput(scriptOutput);
	if (!result.ok) items.push({ type: "text", text: `Script error:\n${formatError(result, calls)}` });

	const truncated = await truncateOutput(
		joinAdjacentText(items),
		sourceOptions.maxOutputTokens ?? CODEMODE_DEFAULT_MAX_OUTPUT_TOKENS,
	);
	const wallTime = ((performance.now() - startedAt) / 1000).toFixed(1);
	const details = snapshot();
	if (truncated.fullOutputPath) details.fullOutputPath = truncated.fullOutputPath;
	details.summary = {
		status: result.ok ? "ok" : result.error.kind,
		nestedCalls: callCount,
		nestedDurationMs: calls.reduce((total, call) => total + (call.durationMs ?? 0), 0),
	};
	// Same switch and channel as `[timing:tool]` (stderr, not the extension log file): the codemode
	// row's wall time hides what the nested calls took, which is where a timeout's budget went, and
	// the test harness collects stderr.
	if (process.env.PI_TIMING === "1") {
		const { status, nestedCalls, nestedDurationMs } = details.summary;
		logRawStderrLine(
			`[codemode] status=${status} calls=${nestedCalls} nestedMs=${Math.round(nestedDurationMs)} wallMs=${Math.round(performance.now() - startedAt)}`,
		);
	}
	// A failed script keeps its partial output in `content` and is marked `isError`, so it behaves
	// like any other failed tool while the output before the failure stays visible.
	return {
		content: [
			{
				type: "text",
				text: `Script ${result.ok ? "completed" : "failed"}\nWall time ${wallTime} seconds\nOutput:\n`,
			},
			...truncated.items,
		],
		details,
		...(result.ok ? {} : { isError: true }),
	};
}
