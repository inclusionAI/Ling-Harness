/**
 * The `codemode` tool as a built-in extension: the model writes JavaScript that calls other tools
 * in a QuickJS sandbox (see `packages/codemode`).
 *
 * `codemode` is registered inactive. Activate it with `--tools` (for example `--tools +codemode`),
 * the `defaultTools` setting, or `setActiveTools()`.
 *
 * The description is built by `prepareLoadout` from the session's callable tools, so it always
 * matches what scripts can actually call and never advertises a tool that is not reachable.
 */

import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
	type CodemodeJsonSchema,
	type CodemodeTool,
	renderToolOutputType,
	renderToolSample,
	toCodemodeIdentifier,
} from "@earendil-works/pi-codemode";
import { type Static, Type } from "typebox";
import type { ToolDefinition, ToolLoadout, ToolLoadoutChanges } from "../../core/extensions/types.ts";
import type { CodemodeMode } from "../../core/settings-manager.ts";
import { CODEMODE_TOOL_NAME } from "../../core/tool-selection.ts";
import { allToolNames } from "../../core/tools/index.ts";
import { executeCodemode } from "./execute.ts";
import { codemodeRenderers } from "./renderer.ts";

/** Custom entry type holding one script's `store()` writes. */
export const CODEMODE_STORE_ENTRY_TYPE = "codemode-store";

export interface CodemodeStoreEntryData {
	set: Record<string, unknown>;
	delete: string[];
}

/** Default token budget for one script's output; `// @options: {"max_output_tokens": ...}` overrides it. */
export const CODEMODE_DEFAULT_MAX_OUTPUT_TOKENS = 10_000;

/**
 * Heap limit for the QuickJS VM. The worker shares the process, so without a limit a runaway
 * script can grow to wasm32's 4 GiB and take the session down. Overruns throw
 * `InternalError: out of memory` inside the script.
 */
export const CODEMODE_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;

/** Characters per token when estimating the cost of a tool section. */
const CHARS_PER_TOKEN = 4;

/** Tools without an output schema resolve to their text content. */
const TEXT_OUTPUT_SCHEMA: CodemodeJsonSchema = { type: "string" };

export const codemodeSchema = Type.Object({
	code: Type.String({
		description: "Raw JavaScript source.",
	}),
});

export type CodemodeToolInput = Static<typeof codemodeSchema>;

export type CodemodeNestedCallStatus = "running" | "ok" | "error" | "cancelled";

export interface CodemodeNestedCall {
	/** Tool call id of the nested call, `<codemode call id>/<n>`. */
	id: string;
	name: string;
	/** Compact JSON of the arguments, truncated for display. */
	args: string;
	status: CodemodeNestedCallStatus;
	durationMs?: number;
	/** Error text, truncated for display. */
	error?: string;
}

/**
 * How the script ended, readable without parsing the result text. The wall time of a codemode row
 * otherwise hides the time its nested calls took, which is what a timeout actually consumed.
 */
export interface CodemodeToolSummary {
	/** `ok` when the script finished, otherwise the error kind. */
	status: "ok" | "script" | "timeout" | "aborted" | "sandbox";
	/** Every nested call the script made, also past {@link MAX_RECORDED_CALLS}. */
	nestedCalls: number;
	/** Sum of the recorded calls' durations; a lower bound when `calls` is truncated. */
	nestedDurationMs: number;
}

export interface CodemodeToolDetails {
	calls: CodemodeNestedCall[];
	/** True when the script made more calls than {@link MAX_RECORDED_CALLS}; `calls` stops at the cap. */
	callsTruncated?: boolean;
	/** Temp file with the full text output, when the output was truncated. */
	fullOutputPath?: string;
	/** How the script ended; present on the final result, not on the running updates. */
	summary?: CodemodeToolSummary;
}

/**
 * Upper bound on the call records kept in a result's details. A script can make thousands of calls;
 * the record is for display and diagnostics, so it must not grow the session without bound
 * (upstream `NESTED_CALL_LIMITS.maxCalls`).
 */
export const MAX_RECORDED_CALLS = 256;

const DESCRIPTION_INTRO = `Run JavaScript that calls other tools. The input is raw JavaScript (not JSON, no code fence), run as an async function body in a QuickJS sandbox: top-level \`await\` and \`return\` work. No Node, file system, network, or timers.
- \`await tools.<name>({ ...args })\` resolves to a string, or an object if the tool's declaration says so, and rejects with an Error on failure. A tool whose declaration returns an object resolves on failure too when it returned that object; check its fields. Calls still running when the script ends are cancelled.
- Optional first line: \`// @options: {"max_output_tokens": 10000, "timeout_ms": 60000}\``;

/** One line per global. The details live in `docs/codemode.md`. */
function describeGlobals(): string {
	return [
		"Globals:",
		"- `text(value)`, `image(dataUrlOrImageBlock)`, `console.log(...)`, and top-level `return` add output; `exit()` ends the script. With several text items, each starts with a `==> text N/M <==` line, and `console` lines follow the other output in one `<console_output>` block.",
		"- `settled([tools.A(args), tools.B(args)])` (or a single call) waits for every one of them and resolves to one `{ ok, value }` or `{ ok, error }` entry per call, in order; it never rejects, so a call whose failure is expected does not end the script.",
		"- `store(key, value)` and `load(key)` keep JSON values across codemode calls.",
		"- `ALL_TOOLS`, `await searchTools(query, { limit? })`, `await describeTool(name)`: inspect the callable tools this list left out. A tool you can call directly but not from a script is not callable here, so call it directly.",
	].join("\n");
}

/** Tools a script may call: every callable tool except the codemode tool itself. */
export function getCodemodeCallableTools(tools: readonly AgentTool<any>[]): AgentTool<any>[] {
	return tools.filter((tool) => tool.name !== CODEMODE_TOOL_NAME);
}

/** What a script sees of a tool: its description followed by its prompt guidelines. */
export function toCodemodeDeclaration(
	tool: AgentTool<any>,
	guidelines: readonly string[] = [],
): Omit<CodemodeTool, "execute"> {
	const bullets = guidelines.flatMap((guideline) => (guideline.trim() ? [`- ${guideline.trim()}`] : []));
	return {
		name: tool.name,
		description: bullets.length > 0 ? `${tool.description.trim()}\n\n${bullets.join("\n")}` : tool.description,
		inputSchema: tool.parameters as CodemodeJsonSchema,
		outputSchema: (tool.outputSchema as CodemodeJsonSchema | undefined) ?? TEXT_OUTPUT_SCHEMA,
	};
}

export interface CodemodeDescriptionOptions {
	/** Tools that are callable but never listed with their declaration (`deferred` exposure). */
	deferred?: ReadonlySet<string>;
	/** Prompt guidelines of each tool, by tool name, listed after its description. */
	guidelines?: ReadonlyMap<string, readonly string[]>;
	/**
	 * Optional cap, in estimated tokens (characters / 4), on the tool sections. Unset, which is the
	 * default, lists every tool that is not deferred. That is close to free: a listed tool replaces
	 * the tool's own declaration in the request, so a 15-tool catalog measures 6534 tokens against
	 * 6549 for the declarations it replaces. Setting a cap trades tool visibility for context — a
	 * direct tool that does not fit is neither declared nor listed.
	 */
	inlineBudget?: number;
}

interface CatalogEntry {
	name: string;
	section: string;
	cost: number;
}

/**
 * The built-in tools, always listed whatever the budget leaves. A script that cannot see
 * `Read`/`Edit` in its own documentation is the bug this ordering fixes: with the real tool
 * descriptions in `mode: "only"` the four file tools alone cost about 1577 tokens, so a budget of
 * 1000 used to list only the five cheapest sections and leave out `Bash`, `Read`, and `Edit`.
 * `inlineBudget` therefore bounds every other section, not these. Taken from the built-in tool list
 * so a new built-in is covered without a second copy of the names. Lowercase to match names
 * case-insensitively, like the rest of the loadout.
 */
const CORE_TOOLS = [...allToolNames].map((name) => name.toLowerCase());

/** How many omitted tool names the description repeats before summarizing the rest. */
const OMITTED_NAMES_SHOWN = 8;

/** `mcp__server__tool` belongs to `mcp__server`; a name without `__` shares one group. */
function namespaceOf(name: string): string {
	const parts = name.split("__");
	return parts.length > 1 ? parts.slice(0, -1).join("__") : "";
}

interface CatalogSelection {
	shown: Set<string>;
	omitted: string[];
}

/**
 * Pick the tool sections to render: the core built-ins always, then the rest one section per
 * namespace per round, cheapest first inside each one, for as long as the budget lasts.
 * Cheapest-first over all tools lets a pile of tiny tools fill the budget, and one namespace (an
 * MCP server with many tools) crowd out every other, so neither is used on its own.
 */
function selectCatalog(entries: readonly CatalogEntry[], budget: number | undefined): CatalogSelection {
	const shown = new Set<string>();
	let remaining = budget ?? Number.POSITIVE_INFINITY;
	const take = (entry: CatalogEntry): void => {
		remaining -= entry.cost;
		shown.add(entry.name);
	};
	for (const core of CORE_TOOLS) {
		const entry = entries.find((candidate) => candidate.name.toLowerCase() === core);
		if (entry) take(entry);
	}
	const groups = new Map<string, CatalogEntry[]>();
	for (const entry of [...entries].sort((a, b) => a.cost - b.cost)) {
		if (shown.has(entry.name)) continue;
		const group = namespaceOf(entry.name);
		const queue = groups.get(group);
		if (queue) queue.push(entry);
		else groups.set(group, [entry]);
	}
	// One pass per round rather than a queue per group: a round ends when no group placed anything.
	let placed = true;
	while (placed) {
		placed = false;
		for (const queue of groups.values()) {
			const next = queue.find((entry) => !shown.has(entry.name) && entry.cost <= remaining);
			if (!next) continue;
			take(next);
			placed = true;
		}
	}
	return { shown, omitted: entries.filter((entry) => !shown.has(entry.name)).map((entry) => entry.name) };
}

/** Says how many tools the budget left out, so the model looks them up instead of assuming. */
function omittedNotice(omitted: readonly string[]): string {
	const names = omitted.slice(0, OMITTED_NAMES_SHOWN);
	const rest = omitted.length - names.length;
	const list = rest > 0 ? `${names.join(", ")}, and ${rest} more` : names.join(", ");
	return `(${omitted.length} ${omitted.length === 1 ? "tool" : "tools"} omitted from this list: ${list}. Call ALL_TOOLS or searchTools to see them.)`;
}

/** `### \`id\` (\`raw name\`)` followed by the tool's description and declaration. */
function renderToolSection(declaration: Omit<CodemodeTool, "execute">): string {
	const id = toCodemodeIdentifier(declaration.name);
	const heading = id === declaration.name ? `### \`${id}\`` : `### \`${id}\` (\`${declaration.name}\`)`;
	return `${heading}\n${renderToolSample(declaration).trim()}`;
}

/**
 * Model-facing description: the helper list, guidance for finding tools that are not listed, and
 * one section per listed tool. Deferred tools are never listed and do not affect the description at
 * all, so it stays the same while tools are registered late. Every other callable tool is listed
 * unless `inlineBudget` caps the sections.
 */
export function createCodemodeDescription(
	tools: readonly AgentTool<any>[],
	options: CodemodeDescriptionOptions = {},
): string {
	const declarations = getCodemodeCallableTools(tools)
		.filter((tool) => !options.deferred?.has(tool.name))
		.map((tool) => toCodemodeDeclaration(tool, options.guidelines?.get(tool.name)));
	const sections = [DESCRIPTION_INTRO, describeGlobals()];
	if (declarations.length === 0) return sections.join("\n\n");

	const entries: CatalogEntry[] = declarations.map((declaration) => {
		const section = renderToolSection(declaration);
		return { name: declaration.name, section, cost: Math.ceil(section.length / CHARS_PER_TOKEN) };
	});
	const { shown, omitted } = selectCatalog(entries, options.inlineBudget);
	const toolSections = ["Nested tools:"];
	for (const entry of entries) {
		if (shown.has(entry.name)) toolSections.push(entry.section);
	}
	if (omitted.length > 0) toolSections.push(omittedNotice(omitted));
	sections.push(toolSections.join("\n\n"));
	return sections.join("\n\n");
}

/**
 * The field names of an object schema, `{ output, exit_code, full_output_path? }`, with the fields
 * of object-typed fields `depth` levels deep. Undefined for other schemas.
 */
function describeFields(schema: unknown, depth: number): string | undefined {
	if (typeof schema !== "object" || schema === null) return undefined;
	const { type, properties, required } = schema as Record<string, unknown>;
	if (type !== "object" || typeof properties !== "object" || properties === null) return undefined;
	const requiredNames = new Set(Array.isArray(required) ? required : []);
	const fields = Object.entries(properties).map(([name, field]) => {
		const nested = depth > 0 ? describeFields(field, depth - 1) : undefined;
		return `${name}${requiredNames.has(name) ? "" : "?"}${nested ? `: ${nested}` : ""}`;
	});
	return `{ ${fields.join(", ")} }`;
}

/** What a script call resolves to, in one line: `a string` or the field names of an object. */
function describeOutput(schema: CodemodeJsonSchema | undefined): string {
	const type = renderToolOutputType(schema);
	if (type === "string") return "a string";
	const fields = describeFields(schema, 1);
	return `\`${fields ?? type.replace(/\s+/g, " ")}\``;
}

/**
 * A declared tool's description followed by how scripts call it and what the call resolves to.
 * `mode: "on"` uses this: a direct tool keeps its own declaration, annotated for scripts.
 */
function describeScriptCall(tool: AgentTool<any>): string {
	return `${tool.description.trim()}\n\nCodemode: \`tools.${toCodemodeIdentifier(tool.name)}(args)\` resolves to ${describeOutput(
		toCodemodeDeclaration(tool).outputSchema,
	)}.`;
}

/**
 * How the codemode tool presents the callable tools:
 * - `on`: direct tools keep their declarations, annotated with how scripts call them; the codemode
 *   description lists only the callable tools without `direct` exposure.
 * - `only`: the codemode description lists every callable tool, and the declarations of active
 *   direct tools are left out.
 *
 * Listing by exposure, not by the active set, keeps the codemode description unchanged when a
 * deferred tool is loaded, so loads do not redeclare codemode.
 */
function prepareCodemodeLoadout(loadout: ToolLoadout, options: CodemodeToolOptions): ToolLoadoutChanges {
	// One settings read per rebuild: mode and inlineBudget come from the same settings snapshot.
	const settings = options.getSettings?.() ?? { mode: "on" as const, inlineBudget: undefined };
	const isDirect = (tool: AgentTool) => loadout.getExposure(tool.name) === "direct";
	const callable = getCodemodeCallableTools(loadout.callable);
	const callableNames = new Set(callable.map((tool) => tool.name));
	const descriptions: Record<string, string> = {};
	if (settings.mode === "on") {
		for (const tool of loadout.declared) {
			if (callableNames.has(tool.name)) descriptions[tool.name] = describeScriptCall(tool);
		}
	}
	const listed = settings.mode === "only" ? callable : callable.filter((tool) => !isDirect(tool));
	descriptions[CODEMODE_TOOL_NAME] = createCodemodeDescription(listed, {
		deferred: new Set(
			listed.filter((tool) => loadout.getExposure(tool.name) === "deferred").map((tool) => tool.name),
		),
		// The loadout already carries the session's guidelines; no second registry walk.
		guidelines: new Map(listed.map((tool) => [tool.name, loadout.getPromptGuidelines(tool.name)] as const)),
		// No default cap: a listed tool replaces its own declaration in the request, so a trimmed
		// catalog saves almost nothing while a direct tool the cap leaves out is neither declared nor
		// listed. Size is bounded by deferral and by the per-schema cap in the declaration renderer.
		inlineBudget: settings.inlineBudget,
	});
	return {
		descriptions,
		hiddenDeclarations:
			settings.mode === "only"
				? loadout.declared.filter((tool) => isDirect(tool) && callableNames.has(tool.name)).map((tool) => tool.name)
				: [],
	};
}

/** Script globals that reach tools by name; see `ToolDefinition.reachesTools`. */
const DISCOVERY_GLOBALS = /\b(searchTools|describeTool|ALL_TOOLS)\b/;

/** The tools a script call may reach: every tool for a discovery global, else the words of the source. */
function getScriptReach(code: unknown): "all" | readonly string[] {
	if (typeof code !== "string") return [];
	return DISCOVERY_GLOBALS.test(code) ? "all" : (code.match(/\w+/g) ?? []);
}

export const codemodeToolSystemPromptContribution = {
	snippet: "Run JavaScript that calls other tools",
	guidelines: [
		"Use codemode to batch independent tool calls (Promise.allSettled), chain them, or filter large output, instead of many separate calls.",
	],
} as const;

export interface CodemodeToolOptions {
	/**
	 * Persists `store()` writes as a session custom entry. Without it, writes last only for the
	 * current script; `load()` still reads entries already on the branch.
	 */
	appendEntry?: (customType: string, data: CodemodeStoreEntryData) => void;
	/** The `codemode` settings, read once per loadout rebuild (a settings read is a full clone). */
	getSettings?: () => { mode: CodemodeMode; inlineBudget: number | undefined };
	/** Prompt guidelines per tool name, from the session's tool definitions (script declarations). */
	getToolGuidelines?: () => ReadonlyMap<string, readonly string[]>;
}

export function createCodemodeToolDefinition(
	options: CodemodeToolOptions = {},
): ToolDefinition<typeof codemodeSchema, CodemodeToolDetails | undefined> {
	return {
		name: CODEMODE_TOOL_NAME,
		label: CODEMODE_TOOL_NAME,
		// Replaced with the declarations of the callable tools when the tool is activated.
		description: createCodemodeDescription([]),
		promptSnippet: codemodeToolSystemPromptContribution.snippet,
		promptGuidelines: [...codemodeToolSystemPromptContribution.guidelines],
		parameters: codemodeSchema,
		// Opt-in and never callable from scripts: the sandbox tool is not in the default active set
		// (`--tools +codemode`, the `defaultTools` setting, or `setActiveTools()` activates it).
		exposure: "model-only",
		defaultActive: false,
		// A script can reach any callable tool; see `packages/codemode`.
		reachesTools: (input) => getScriptReach(input.code),
		prepareLoadout: (loadout) => prepareCodemodeLoadout(loadout, options),
		// A spin in the sandbox must not run concurrently with Bash or file mutations in the same
		// batch, and the codemode tool itself can call them.
		executionMode: "sequential",
		// The script preview and the nested-call rows (see renderer.ts).
		...codemodeRenderers,
		execute: async (toolCallId, params, signal, onUpdate, ctx) =>
			executeCodemode(toolCallId, params, signal, onUpdate, ctx, options),
	};
}
