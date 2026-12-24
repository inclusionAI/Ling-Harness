/**
 * The `codemode` tool as a built-in extension: the model writes JavaScript that calls other tools
 * in a QuickJS sandbox (see `packages/codemode`).
 *
 * `codemode` is registered inactive. Activate it with `--tools` (for example `--tools +codemode`),
 * the `defaultTools` setting, or `setActiveTools()`.
 */

import type { ExtensionAPI, ExtensionFactory } from "../../core/extensions/types.ts";
import type { CodemodeMode } from "../../core/settings-manager.ts";
import { createCodemodeToolDefinition } from "./tool.ts";

/** The `codemode` settings in the shape the tool needs; one settings read for both values. */
function readCodemodeSettings(pi: ExtensionAPI): { mode: CodemodeMode; inlineBudget: number | undefined } {
	// `getSettings()` structured-clones the whole settings tree, so read it once per rebuild. The
	// session folds `LINGCODE_CODEMODE=on|only` into `codemode.mode` there, so this stays a pure
	// settings read and a later env change cannot flip a running session.
	const codemode = pi.getSettings().codemode;
	const budget = codemode?.inlineBudget;
	return {
		mode: codemode?.mode === "only" ? "only" : "on",
		inlineBudget: typeof budget === "number" && Number.isFinite(budget) && budget >= 0 ? budget : undefined,
	};
}

export function createCodemodeExtension(): ExtensionFactory {
	return (pi) => {
		pi.registerTool(
			createCodemodeToolDefinition({
				appendEntry: (customType, data) => pi.appendEntry(customType, data),
				getSettings: () => readCodemodeSettings(pi),
				getToolGuidelines: () =>
					new Map(pi.getAllTools().map((tool) => [tool.name, tool.promptGuidelines ?? []] as const)),
			}),
		);
	};
}

export default createCodemodeExtension();
