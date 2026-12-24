/**
 * Tool selection: `--tools`/`--exclude-tools` (and the SDK `tools`/`excludeTools` options), the
 * `defaultTools` setting, and the `+name`/`-name` modifiers that change an inherited selection
 * instead of replacing it (上游 ddaa0a034 / 30a1d1849 / 04b97ef00,去掉了 codemode/MCP 专有部分)。
 *
 * 与上游的两点差异:
 *   - 名字按大小写不敏感匹配:lingcode 的内置工具是 PascalCase(`Read`/`Bash`/...),
 *     而文档、既有脚本与上游习惯写小写(`--tools read,write`),精确比对本会静默丢光工具。
 *   - 没有 MCP 条目特例(`mcp__*` 保留规则),lingcode 无 MCP 工具。
 */

import type { CodemodeMode } from "./settings-manager.ts";

/** The built-in tools a session starts with when neither `defaultTools` nor `--tools` says otherwise. */
export const DEFAULT_ACTIVE_TOOL_NAMES: readonly string[] = ["Read", "Bash", "Edit", "Write"];

/** The built-in extension tool the `LINGCODE_CODEMODE` switch controls. */
export const CODEMODE_TOOL_NAME = "codemode";

/** The mode `LINGCODE_CODEMODE` selects: off, on (default presentation), or only (hide direct declarations). */
export type CodemodeSwitch = "off" | CodemodeMode;

/**
 * Read the `LINGCODE_CODEMODE` switch: `on` forces the `codemode` tool on with the default
 * presentation, `only` forces it on and hides the direct declarations, `off` forces it off, and
 * unset or empty leaves the selection alone (the default selection does not include `codemode`).
 *
 * LingCode: this switch forces the codemode presentation mode. It applies after `defaultTools`,
 * `--tools` and `--exclude-tools`, so a mode cannot be changed by a leftover setting. The three
 * words are strict: the earlier `1`/`0`/boolean spellings are rejected rather than mapped to a
 * mode, because a stale value must not silently run a different configuration.
 */
export function getCodemodeSwitch(): CodemodeSwitch | undefined {
	const raw = process.env.LINGCODE_CODEMODE;
	if (raw === undefined) return undefined;
	const value = raw.trim().toLowerCase();
	if (value === "") return undefined;
	if (value === "off" || value === "on" || value === "only") return value;
	throw new Error(`LINGCODE_CODEMODE must be off, on, or only, got ${JSON.stringify(raw)}`);
}

/** Whether the switch forces the tool active; undefined when it leaves the selection alone. */
export function isCodemodeActive(arm: CodemodeSwitch | undefined): boolean | undefined {
	return arm === undefined ? undefined : arm !== "off";
}

/** The presentation the switch forces, or undefined when it leaves `codemode.mode` alone. */
export function codemodeModeOverride(arm: CodemodeSwitch | undefined): CodemodeMode | undefined {
	return arm === "on" || arm === "only" ? arm : undefined;
}

/** Whether a tool selection entry is a `+name` or `-name` modifier. */
export function isToolModifier(entry: unknown): boolean {
	return typeof entry === "string" && (entry.startsWith("+") || entry.startsWith("-"));
}

/**
 * Validate a tool list from `--tools` or the SDK `tools` option. It is either an allowlist of plain
 * names and patterns or a list of only `+name`/`-name` entries with exact names. Returns the
 * problem, or undefined when the list is valid.
 */
export function getToolListError(entries: readonly string[]): string | undefined {
	const modifiers = entries.filter(isToolModifier);
	if (modifiers.length === 0) return undefined;
	if (modifiers.length < entries.length) return "tool names cannot be mixed with +name or -name entries";
	const pattern = modifiers.find((entry) => entry.includes("*"));
	if (pattern) return `+name and -name entries take exact tool names, not patterns: ${pattern}`;
	return undefined;
}

/**
 * Validate an exclude list (the CLI `--exclude-tools` flag or the SDK `excludeTools` option): plain
 * tool names and `*` patterns only. `+name`/`-name` express add/remove against an inherited
 * selection, which an exclude list does not have; an entry like `-Write` used to match nothing and
 * silently exclude nothing.
 */
export function getExcludeToolListError(entries: readonly string[]): string | undefined {
	const modifier = entries.find(isToolModifier);
	return modifier ? `${JSON.stringify(modifier)}: exclude lists take plain tool names or * patterns` : undefined;
}

/**
 * Apply the `+name` and `-name` entries of `entries` to `base` in order: `+name` adds a tool and
 * `-name` removes one. Other entries are ignored.
 */
export function applyToolModifiers(base: readonly string[], entries: readonly string[]): string[] {
	const tools = [...base];
	for (const entry of entries) {
		if (!isToolModifier(entry)) continue;
		const name = entry.slice(1);
		const index = tools.findIndex((tool) => tool.toLowerCase() === name.toLowerCase());
		if (entry.startsWith("+") && index === -1 && name) tools.push(name);
		else if (entry.startsWith("-") && index !== -1) tools.splice(index, 1);
	}
	return tools;
}

/** Remove `name` (case-insensitive) from `names`, then append it when `active`. */
export function withToolForced(names: readonly string[], name: string, active: boolean): string[] {
	const kept = names.filter((entry) => entry.toLowerCase() !== name.toLowerCase());
	return active ? [...kept, name] : kept;
}

function toolPatternRegExp(pattern: string): RegExp {
	const source = pattern
		.split("*")
		.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
		.join(".*");
	return new RegExp(`^${source}$`, "i");
}

/**
 * Whether a tool name matches any of the entries, each an exact name or a `*` pattern. Matching is
 * case-insensitive (`--tools read` reaches the built-in `Read`). When two registered tools differ
 * only by case, the caller resolves an exact-match entry to the exact-case tool and must not also
 * activate the variant (see `AgentSession._refreshToolRegistry`).
 */
export function createToolNameMatcher(entries: readonly string[]): (name: string) => boolean {
	const names = new Set(entries.filter((entry) => !entry.includes("*")).map((entry) => entry.toLowerCase()));
	const patterns = entries.filter((entry) => entry.includes("*")).map(toolPatternRegExp);
	return (name) => names.has(name.toLowerCase()) || patterns.some((pattern) => pattern.test(name));
}
