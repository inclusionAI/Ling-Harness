// Narrow declarations for the highlight.js entry points this package uses.
//
// highlight.js's own declarations start with `/// <reference lib="dom" />`. Loading them adds the
// DOM lib to the whole type-check program, where the DOM `Headers` shadows Node's and breaks
// unrelated Node-only packages. An ambient module declaration takes precedence over the package's
// own typings for these specifiers, so they never load.
//
// These must stay ambient `declare module` declarations rather than a `paths` mapping: the source
// runner (tsx) also honours `paths` at runtime, and a mapping to a declaration file would make
// `import hljs from "highlight.js/lib/core"` execute the declaration instead of the package.
// Static imports are also what let the bundler see the package and include it in the binary.

interface HighlightJsResult {
	value: string;
}

interface HighlightJsOptions {
	language: string;
	ignoreIllegals?: boolean;
}

interface HighlightJsLanguageDefinition {
	readonly name?: string;
}

type HighlightJsLanguageFactory = (hljs: HighlightJsApi) => HighlightJsLanguageDefinition;

interface HighlightJsApi {
	highlight(code: string, options: HighlightJsOptions): HighlightJsResult;
	highlightAuto(code: string, languageSubset?: string[]): HighlightJsResult;
	getLanguage(name: string): HighlightJsLanguageDefinition | undefined;
	registerLanguage(name: string, language: HighlightJsLanguageFactory): void;
}

declare module "highlight.js" {
	const hljs: HighlightJsApi;
	export default hljs;
}

declare module "highlight.js/lib/core" {
	const hljs: HighlightJsApi;
	export default hljs;
}

declare module "highlight.js/lib/languages/*" {
	const language: HighlightJsLanguageFactory;
	export default language;
}
