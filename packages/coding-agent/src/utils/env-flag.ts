/**
 * Environment boolean flags, with one vocabulary: `1`/`true`/`on`/`yes` switch on and
 * `0`/`false`/`off`/`no` switch off (case-insensitive, surrounding whitespace ignored).
 *
 * The switches used to be parsed by hand-written copies with three different word lists, so
 * `PI_OFFLINE=on` silently left offline mode off while `PI_OFFLINE=yes` enabled it. Every flag now
 * parses through one of these three: `isTruthyEnvFlag` for enable-only flags (everything else,
 * including unset, is false), `envFlagEnabled` for switches that fall back when the value is unset
 * or unknown, and `envFlagValue` for tri-state ones that must tell "off" from "unset".
 */

const TRUE_WORDS = new Set(["1", "true", "on", "yes"]);
const FALSE_WORDS = new Set(["0", "false", "off", "no"]);

/** The flag value normalized for matching; undefined when unset or empty. */
function normalizedFlagValue(value: string | undefined): string | undefined {
	const normalized = value?.trim().toLowerCase();
	return normalized === "" ? undefined : normalized;
}

/** Enable-style flag: true for `1`/`true`/`on`/`yes`, false for everything else. */
export function isTruthyEnvFlag(value: string | undefined): boolean {
	const normalized = normalizedFlagValue(value);
	return normalized !== undefined && TRUE_WORDS.has(normalized);
}

/**
 * Tri-state flag: `true`/`false` for recognised on/off words, `undefined` when the variable is
 * unset, empty, or holds an unrecognised word.
 */
export function envFlagValue(name: string): boolean | undefined {
	const normalized = normalizedFlagValue(process.env[name]);
	if (normalized === undefined) return undefined;
	if (TRUE_WORDS.has(normalized)) return true;
	if (FALSE_WORDS.has(normalized)) return false;
	return undefined;
}

/**
 * Switch-style flag: `1`/`true`/`on`/`yes` → true, `0`/`false`/`off`/`no` → false, and
 * unset or an unknown value → `fallback`.
 */
export function envFlagEnabled(name: string, fallback = true): boolean {
	const value = envFlagValue(name);
	return value === undefined ? fallback : value;
}
