/** Test execution evidence for verification-v2.
 *
 * The plugin uses the parser as a second signal when reconciling
 * audited targeted-test outcomes. Runner detection must therefore use one
 * command-language definition: a runner verb is an anchor of a command, not a
 * word that may occur in an argument or a package name.
 */

// Canonical pnpm suite forms include workspace/recursive options:
// `pnpm test`, `pnpm -r test`, `pnpm -F core test`,
// `pnpm --filter=core run test`, and script arguments such as `test run`.
const PNPM_OPTIONS_SOURCE = String.raw`(?:-F\s+\S+|--filter\s+\S+|-F=\S+|--filter=\S+|-r|--recursive|-w|--workspace-root)\s+`;
const PNPM_TEST_SOURCE = String.raw`pnpm\s+(?:${PNPM_OPTIONS_SOURCE})*(?:test(?:\s+run)?|run\s+test)(?=\s|$)`;
const PNPM_EXEC_SOURCE = String.raw`pnpm\s+(?:${PNPM_OPTIONS_SOURCE})*(?:exec|dlx)\s+`;

const PNPM_EXEC_PREFIX_RE = new RegExp(`^(?:${PNPM_EXEC_SOURCE})`, "i");
const PNPM_BRIDGE_RE = new RegExp(
	`^(?:pnpm\\s+(?:${PNPM_OPTIONS_SOURCE})+|pnpm\\s+|yarn\\s+)(?=ava\\b|vitest\\b|jest\\b|mocha\\b|pytest\\b|deno\\s+test\\b)`,
	"i",
);

export const TEST_RUNNER_RE = new RegExp(
	`^(?:vitest|jest|ava|pytest|go\\s+test|cargo\\s+test|mocha|bun\\s+test|deno\\s+test|${PNPM_TEST_SOURCE}|npm(?:\\s+run)?\\s+test|yarn\\s+test|mvn\\s+test|gradle\\s+test|stestr|python\\d*(?:\\.\\d+)?\\s+-m\\s+(?:pytest|unittest)|python\\d*(?:\\.\\d+)?\\s+-m\\s+stestr\\s+run|python\\d*(?:\\.\\d+)?\\s+-m\\s+numba\\.runtests|node\\s+--test|rustc(?:\\s+--test|\\s+(?=[^\\n]*--test\\b)))\\b`,
	"i",
);

const RESERVED_PREFIX_RE = /^(?:do|then|else|elif)\s+/i;
const TIMEOUT_PREFIX_RE = /^timeout\s+(?:\d+(?:\.\d+)?(?:[smhd])?)\s+/i;
const SIMPLE_PREFIX_RE = /^(?:nohup|command|env)\s+/i;
/** JS 运行器包装层剥离:
 *  - `npx|bunx` 支持 flag; 已知带值 flag(--prefix/-p/--package/--registry/...) 连值一起跳过,
 *    使 `npx --prefix /pkg vitest run` 定位到 vitest(而非折算到 /pkg)。
 *  - `pnpm|yarn|poetry|uv|pipenv` 的 exec/dlx/run 形式整层剥离。
 *  - `pnpm|yarn` 直呼本地 bin(如 `pnpm mocha --config …`)只定向剥离包名前缀。 */
const NPX_VALUE_FLAGS_RE = /^--?(?:prefix|package|registry|cache-location|cache|userconfig|p|c)\b/i;
const FLAG_TOKEN_RE = /^(-{1,2}[A-Za-z0-9][\w@./-]*)\s*/;
/** npx/bunx 的 help/version: 只打印帮助不执行目标包, 判非 runner。
 *  npx 自身 flag 在包名前(`npx --help vitest`), 包名后续的 flag 也要认(`npx vitest --help`)。 */
const NPX_HELP_VERSION_RE = /^--?(?:help|h|version|v)$/i;

function stripJsRuntimeWrapper(candidate: string): string | undefined {
	const npx = /^(?:npx|bunx)\s+/i.exec(candidate);
	if (npx) {
		let rest = candidate.slice(npx[0].length);
		for (;;) {
			const flag = FLAG_TOKEN_RE.exec(rest);
			if (!flag) break;
			// npx/bunx 自身 flag 阶段的 help/version(`npx --help <pkg>` 形式)。
			if (NPX_HELP_VERSION_RE.test(flag[1])) return "";
			rest = rest.slice(flag[0].length);
			if (NPX_VALUE_FLAGS_RE.test(flag[1])) {
				const value = /^\S+\s*/.exec(rest);
				if (value) rest = rest.slice(value[0].length);
			}
		}
		// loop 在包名 token 处 break(包名不是 flag)。
		// `npx <pkg> --help` 形式: 包名后紧跟 help/version flag 也要判非 runner ——
		// FLAG_TOKEN_RE 重新锚定 args 首位, 仅匹配带前导 dash 的 flag(不误中含 help 的包名)。
		const afterName = /^\S+\s+/.exec(rest);
		if (afterName) {
			const helpFlag = FLAG_TOKEN_RE.exec(rest.slice(afterName[0].length));
			if (helpFlag && NPX_HELP_VERSION_RE.test(helpFlag[1])) return "";
		}
		return rest;
	}
	const pnpmExec = PNPM_EXEC_PREFIX_RE.exec(candidate);
	if (pnpmExec) return candidate.slice(pnpmExec[0].length);
	const uvRun = stripUvRunInvocation(candidate);
	if (uvRun !== undefined) return uvRun;
	const named = /^(?:yarn\s+(?:dlx|exec)|poetry\s+run|pipenv\s+run)\s+/i.exec(candidate);
	if (named) return candidate.slice(named[0].length);
	const bridge = PNPM_BRIDGE_RE.exec(candidate);
	if (bridge) return candidate.slice(bridge[0].length);
	return undefined;
}

/** 跳过一个 heredoc, 返回"终止行换行之后"的下标。
 *  i 处必须是未加引号的 `<<`(调用方校验);处理 `<<-` 与 `<<<`(here-string 直接跳过标记, 无 body)。
 *  delimiter 词允许单/双引号包裹; body 不做任何词法解释(其中未配对的引号/管道/分号都不生效),
 *  只按"行首首个词 === delimiter"找终止行。找不到终止行则吞到串尾(残缺 heredoc 不再参与切分)。
 *  这样 heredoc body 里的 runner 字样绝不会再被切成独立命令段(review P1),
 *  而 `go test …; cat <<EOF…` 这类复合命令里的真实 runner 段照常保留。 */
function skipHeredoc(s: string, i: number): number {
	let j = i + 2;
	if (s[j] === "-") j++;
	if (s[j] === "<") return j + 1;
	while (j < s.length && (s[j] === " " || s[j] === "\t")) j++;
	const delStart = j;
	while (j < s.length && !/\s/.test(s[j])) j++;
	let delim = s.slice(delStart, j);
	if ((delim[0] === "'" || delim[0] === '"') && delim.length >= 2 && delim[delim.length - 1] === delim[0]) {
		delim = delim.slice(1, -1);
	}
	if (!delim) return Math.max(j, i + 2);
	let lineStart = j;
	while (lineStart < s.length) {
		while (lineStart < s.length && (s[lineStart] === "\n" || s[lineStart] === "\r")) lineStart++;
		if (lineStart >= s.length) break;
		let k = lineStart;
		while (k < s.length && (s[k] === "\t" || s[k] === " ")) k++;
		let wordEnd = k;
		while (wordEnd < s.length && !/\s/.test(s[wordEnd])) wordEnd++;
		const word = s.slice(k, wordEnd);
		while (lineStart < s.length && s[lineStart] !== "\n") lineStart++;
		if (word === delim) {
			// 匹配到 delimiter 行时停在分隔换行本身: 后续由 walker 的换行切分,
			// heredoc 之后的命令(`cat<<EOF…EOF\ngo test …`)才能成为新段。
			return lineStart;
		}
		if (s[lineStart] === "\n") lineStart++;
	}
	return s.length;
}

/** Split a shell command into `;`, `&&`, `&`, and newline separated segments.
 *
 * This is intentionally a conservative lexical scanner, not a full shell parser.
 * It keeps quoted text intact so options such as `-run 'A|B'` do not create a
 * pipeline split.
 */
function shellSegments(command: string): string[] {
	const segments: string[] = [];
	// Substitution frames preserve the parent command around a `$(...)`. The
	// inner command is exposed as its own segment while parentheses, pipes, and
	// separators inside it no longer leak into the surrounding word.
	//
	// `$()` is expanded in unquoted text and in double quotes, but not in single
	// quotes. Restoring the prior quote state keeps the parent double-quoted
	// command lexically valid after the inner command has been lifted out.
	const substitutions: Array<{ before: string; quote: '"' | undefined }> = [];
	let segment = "";
	let quote: '"' | "'" | undefined;
	const pushSegment = () => {
		if (segment) segments.push(segment);
		segment = "";
	};
	for (let i = 0; i < command.length; i++) {
		const char = command[i];
		const next = command[i + 1];
		if (quote) {
			if (quote === '"' && char === "$" && next === "(") {
				substitutions.push({ before: segment, quote: '"' });
				segment = "";
				quote = undefined;
				i++;
				continue;
			}
			if (quote === '"' && char === "\\" && next !== undefined) {
				segment += char + next;
				i++;
				continue;
			}
			if (char === quote) quote = undefined;
			segment += char;
			continue;
		}
		if (char === "\\" && next !== undefined) {
			segment += char + next;
			i++;
			continue;
		}
		if (char === "$" && next === "(") {
			substitutions.push({ before: segment, quote: undefined });
			segment = "";
			i++;
			continue;
		}
		if (char === '"' || char === "'") {
			quote = char;
			segment += char;
			continue;
		}
		if (char === ")") {
			const parent = substitutions.pop();
			if (parent) {
				pushSegment();
				segment = parent.before;
				quote = parent.quote;
				continue;
			}
		}
		if (char === "<" && next === "<") {
			const end = skipHeredoc(command, i);
			segment += command.slice(i, end);
			i = end - 1;
			continue;
		}
		if (char === ";" || char === "\n") {
			pushSegment();
			continue;
		}
		if (char === "&") {
			if (next === "&") i++;
			pushSegment();
			continue;
		}
		segment += char;
	}
	pushSegment();
	return segments;
}

/** Return the first pipeline component of a shell segment.
 *
 * The exit status of a pipeline is controlled by its last component. Runner
 * detection is anchored to the command being executed, so text after `|` is
 * irrelevant.
 */
function firstPipelineSegment(segment: string): string {
	let quote: '"' | "'" | undefined;
	let result = "";
	for (let i = 0; i < segment.length; i++) {
		const char = segment[i];
		const next = segment[i + 1];
		if (quote) {
			if (quote === '"' && char === "\\" && next !== undefined) {
				result += char + next;
				i++;
				continue;
			}
			if (char === quote) quote = undefined;
			result += char;
			continue;
		}
		if (char === "\\" && next !== undefined) {
			result += char + next;
			i++;
			continue;
		}
		if (char === '"' || char === "'") {
			quote = char;
			result += char;
			continue;
		}
		if (char === "<" && next === "<") {
			const end = skipHeredoc(segment, i);
			result += segment.slice(i, end);
			i = end - 1;
			continue;
		}
		if (char === "|") return result;
		result += char;
	}
	return result;
}

/** Strip a POSIX `env` invocation, including options and assignments, to its target command.
 *
 * `env -u A -u B KEY=value pytest` is a common form in shell commands. The
 * previous one-token prefix stripping stopped at `-u`, so the runner anchor was
 * never reached. This helper is a bounded token scanner: it never evaluates the
 * command and only consumes prefix material belonging to `env`.
 */
function shellWordEnd(candidate: string, start = 0): number {
	let i = start;
	let quote: '"' | "'" | undefined;
	let commandParens = 0;
	while (i < candidate.length) {
		const char = candidate[i];
		if (quote) {
			if (quote === '"' && char === "\\" && i + 1 < candidate.length) {
				i += 2;
				continue;
			}
			if (char === quote) quote = undefined;
			i++;
			continue;
		}
		if (char === "\\" && i + 1 < candidate.length) {
			i += 2;
			continue;
		}
		if (char === '"' || char === "'") {
			quote = char;
			i++;
			continue;
		}
		if (candidate.startsWith("$(", i)) {
			commandParens++;
			i += 2;
			continue;
		}
		if (commandParens > 0) {
			if (char === "(") commandParens++;
			else if (char === ")") commandParens--;
			i++;
			continue;
		}
		if (/\s/.test(char)) break;
		i++;
	}
	return i;
}

function stripEnvInvocation(candidate: string): string | undefined {
	const env = /^env\s+/i.exec(candidate);
	if (!env) return undefined;
	let rest = candidate.slice(env[0].length);
	for (;;) {
		rest = rest.trimStart();
		if (!rest) return "";
		// Assignments can contain command substitutions or quoted values with
		// spaces; reuse the same shell-word parser as assignment prefixes.
		const assignmentRest = stripEnvAssignment(rest);
		if (assignmentRest !== undefined) {
			rest = assignmentRest;
			continue;
		}
		const tokenEnd = shellWordEnd(rest);
		const token = rest.slice(0, tokenEnd);
		if (!token) return "";
		const afterToken = rest.slice(tokenEnd).trimStart();
		if (token === "--") return afterToken;
		// POSIX/GNU env options that take a value. Both attached and separate
		// value forms are accepted. `-u` may also be bundled with boolean flags.
		const short = /^-([A-Za-z]*)(?:=(.*))?$/.exec(token);
		if (short) {
			const letters = short[1] ?? "";
			const valueIndex = letters.indexOf("u");
			const booleanPrefix = valueIndex >= 0 ? letters.slice(0, valueIndex) : letters;
			const onlyPrefixFlags = booleanPrefix.split("").every((char) => char === "i" || char === "v");
			if (valueIndex >= 0 && onlyPrefixFlags) {
				// `-uA`, `-iuA`, and `-ui` all attach the option value. `-u=A`
				// and `-u=` do so explicitly; `-iu` requires the next word.
				const attachedValue = short[2] ?? letters.slice(valueIndex + 1);
				if (short[2] !== undefined || attachedValue !== "") {
					rest = afterToken;
					continue;
				}
				const valueEnd = shellWordEnd(afterToken);
				if (valueEnd === 0) return "";
				rest = afterToken.slice(valueEnd).trimStart();
				continue;
			}
			if (valueIndex < 0 && onlyPrefixFlags) {
				rest = afterToken;
				continue;
			}
		}
		if (token === "-C" || token === "-S") {
			const valueEnd = shellWordEnd(afterToken);
			if (valueEnd === 0) return "";
			rest = afterToken.slice(valueEnd).trimStart();
			continue;
		}
		const longValue = /^--(?:unset|chdir|split-string)(?:=(.*))?$/.exec(token);
		if (longValue) {
			if (longValue[1] !== undefined && longValue[1] !== "") {
				rest = afterToken;
				continue;
			}
			const valueEnd = shellWordEnd(afterToken);
			if (valueEnd === 0) return "";
			rest = afterToken.slice(valueEnd).trimStart();
			continue;
		}
		if (token === "--ignore-environment" || token === "--debug" || token === "--list-signal-handling") {
			rest = afterToken;
			continue;
		}
		// Unknown options are intentionally treated as the target command: env
		// has many implementation-specific value options, and silently eating a
		// value could turn that value into a runner.
		return rest;
	}
}

/** Strip `runuser ... --` and return the command run as that user.
 *
 * Only the GNU-style `--` utility separator is accepted. If it is absent, the
 * token scanner stays conservative and leaves `runuser` untouched.
 */
function stripRunuserInvocation(candidate: string): string | undefined {
	const runuser = /^runuser\s+/i.exec(candidate);
	if (!runuser) return undefined;
	let rest = candidate.slice(runuser[0].length);
	while (rest.trimStart()) {
		rest = rest.trimStart();
		const end = shellWordEnd(rest);
		if (end === 0) return "";
		const after = rest.slice(end).trimStart();
		if (rest.slice(0, end) === "--") return after;
		rest = after;
	}
	return undefined;
}

/** Strip a common `sh -c`/`bash -c` wrapper and return its command argument. */
function stripNestedShellInvocation(candidate: string): string | undefined {
	const shell = /^(?:bash|sh|zsh|dash|ksh)\s+/i.exec(candidate);
	if (!shell) return undefined;
	let rest = candidate.slice(shell[0].length);
	while (rest.trimStart()) {
		rest = rest.trimStart();
		const end = shellWordEnd(rest);
		if (end === 0) return "";
		const token = rest.slice(0, end);
		const after = rest.slice(end).trimStart();
		// `-c` and option bundles ending in `-c` (for example `bash -lc`)
		// introduce the command argument. Other shell options continue.
		if (/^-[A-Za-z]*c$/i.test(token)) {
			const commandEnd = shellWordEnd(after);
			let command = after.slice(0, commandEnd);
			const quote = command[0];
			if ((quote === "'" || quote === '"') && command.length >= 2 && command[command.length - 1] === quote) {
				command = command.slice(1, -1);
			}
			return command;
		}
		if (!token.startsWith("-")) return undefined;
		rest = after;
	}
	return undefined;
}

const UV_RUN_OPTIONS_WITH_VALUE_RE =
	/^--(?:group|extra|with|without|with-editable|without-editable|package|project|directory|python|python-platform|python-version|env-file)(?:=|$)/i;
const UV_RUN_BOOLEAN_OPTIONS_RE =
	/^--(?:all-groups|no-groups|all-extras|no-dev|no-sync|refresh|frozen|locked|active|isolated|no-config|offline)\b/i;

/** Strip `uv run` plus its known options, leaving the executed target command. */
function stripUvRunInvocation(candidate: string): string | undefined {
	const uvRun = /^uv\s+run\s+/i.exec(candidate);
	if (!uvRun) return undefined;
	let rest = candidate.slice(uvRun[0].length);
	for (;;) {
		rest = rest.trimStart();
		if (!rest) return "";
		const assignmentRest = stripEnvAssignment(rest);
		if (assignmentRest !== undefined) {
			rest = assignmentRest.trimStart();
			continue;
		}
		const end = shellWordEnd(rest);
		if (end === 0) return "";
		const token = rest.slice(0, end);
		const after = rest.slice(end).trimStart();
		if (token === "--") return after;
		if (!token.startsWith("--")) return rest;
		if (token.includes("=")) {
			rest = after;
			continue;
		}
		if (UV_RUN_OPTIONS_WITH_VALUE_RE.test(token)) {
			const valueEnd = shellWordEnd(after);
			if (valueEnd === 0) return "";
			rest = after.slice(valueEnd).trimStart();
			continue;
		}
		if (UV_RUN_BOOLEAN_OPTIONS_RE.test(token)) {
			rest = after;
			continue;
		}
		return rest;
	}
}

/**
 * Strip one leading environment assignment. The value is a shell word:
 * command substitutions can contain spaces, and quoted values can span spaces.
 */
function stripEnvAssignment(candidate: string): string | undefined {
	const name = /^[A-Za-z_][A-Za-z0-9_]*=/.exec(candidate);
	if (!name) return undefined;
	let i = name[0].length;
	let parens = 0;
	while (i < candidate.length) {
		const char = candidate[i];
		if (char === "\\" && i + 1 < candidate.length) {
			i += 2;
			continue;
		}
		if (char === '"' || char === "'") {
			const quote = char;
			i++;
			while (i < candidate.length && candidate[i] !== quote) {
				if (quote === '"' && candidate[i] === "\\" && i + 1 < candidate.length) i++;
				i++;
			}
			i++;
			continue;
		}
		if (candidate.startsWith("$(", i)) {
			parens++;
			i += 2;
			continue;
		}
		if (parens > 0) {
			if (char === "(") parens++;
			else if (char === ")") parens--;
			i++;
			continue;
		}
		if (char === " " || char === "\t" || char === "\n") break;
		i++;
	}
	if (i >= candidate.length) return "";
	if (candidate[i] !== " " && candidate[i] !== "\t" && candidate[i] !== "\n") return undefined;
	return candidate.slice(i);
}

/** 首个 token 若是路径, 折算成 basename(再剥 .mjs/.cjs/.js/.ts 后缀)。
 *  只做这一步归一: `/opt/venv/bin/python -m pytest` → `python -m pytest`,
 *  `node /app/node_modules/vitest/vitest.mjs run` 先剥 node 再折算。 */
function normalizeLeadingPathToken(candidate: string): { wasPath: boolean; next: string } {
	const match = /^([^\s]+)([\s\S]*)$/.exec(candidate);
	if (!match) return { wasPath: false, next: candidate };
	const [, token, rest] = match;
	if (!token.includes("/")) return { wasPath: false, next: candidate };
	const base = token.replace(/^.*\//, "").replace(/\.(?:mjs|cjs|js|ts)$/i, "");
	return { wasPath: true, next: base + rest };
}

function resolveRunnerAnchor(candidate: string): string | undefined {
	if (TEST_RUNNER_RE.test(candidate)) return candidate;
	// 解释器前缀(node/deno)剥离一次, 允许随之出现的 .mjs/.cjs 路径再折算到 runner basename。
	let current = candidate;
	const interpreter = /^(?:node|deno)\s+/i.exec(current);
	if (interpreter) current = current.slice(interpreter[0].length);
	for (let hops = 0; hops < 2; hops++) {
		const normalized = normalizeLeadingPathToken(current);
		if (!normalized.wasPath) break;
		current = normalized.next;
		if (TEST_RUNNER_RE.test(current)) return current;
	}
	return TEST_RUNNER_RE.test(current) ? current : undefined;
}

function normalizeTestRunnerBase(pipeline: string): { candidate: string; expanded: boolean } {
	let candidate = pipeline.trimStart();
	let expanded = false;
	for (;;) {
		const reserved = RESERVED_PREFIX_RE.exec(candidate);
		if (reserved) {
			candidate = candidate.slice(reserved[0].length).trimStart();
			continue;
		}
		if (candidate.startsWith("(")) {
			candidate = candidate.slice(1).trimStart();
			continue;
		}
		const rest = stripEnvAssignment(candidate);
		if (rest !== undefined) {
			candidate = rest.trimStart();
			continue;
		}
		const timeout = TIMEOUT_PREFIX_RE.exec(candidate);
		if (timeout) {
			candidate = candidate.slice(timeout[0].length).trimStart();
			continue;
		}
		if (/^env\s+/i.test(candidate)) {
			const envRest = stripEnvInvocation(candidate);
			if (envRest !== undefined) {
				candidate = envRest.trimStart();
				continue;
			}
		}
		const runuserRest = stripRunuserInvocation(candidate);
		if (runuserRest !== undefined) {
			candidate = runuserRest.trimStart();
			continue;
		}
		const simple = SIMPLE_PREFIX_RE.exec(candidate);
		if (simple) {
			candidate = candidate.slice(simple[0].length).trimStart();
			continue;
		}
		const wrapped = stripJsRuntimeWrapper(candidate);
		if (wrapped !== undefined) {
			candidate = wrapped.trimStart();
			continue;
		}
		const nestedShell = stripNestedShellInvocation(candidate);
		if (nestedShell !== undefined) {
			candidate = nestedShell.trimStart();
			expanded = true;
			continue;
		}
		return { candidate, expanded };
	}
}

export type TestRunnerScope =
	| "full-suite"
	| "package-suite"
	| "module-suite"
	| "targeted-test"
	| "test-like-build"
	| "unknown";

export interface ResolvedTestRunner {
	isRunner: boolean;
	runner: string;
	scope: TestRunnerScope;
}

const TARGETED_TEST_RE =
	/\bava\s+(?:-{1,2}[^\s]+\s+)*["']?[^\s'"]+\.(?:[cm]?[jt]sx?)["']?\b|[^\s'"]*(?:\.test|\.spec|_test|_spec)\.(?:[cm]?[jt]sx?|py|go|rs)\b|[^\s'"]*(?:\/|^)test_[^/\s'"]*\.py\b|\bpython\d*\s+-m\s+unittest\s+([\w.]+)$|\bpython\d*\s+-m\s+unittest\s+([\w.]+\.[\w.]+)\b|\bgo\s+test[^\n|;&]*\s-run\s+\S+|\bpytest\s+[^\n;&|]*-k\s+\S+|\bdeno\s+test[^\n|;&]*\s+[^\s]*_test\.(?:ts|js|mjs)/i;
const PACKAGE_SUITE_RE = new RegExp(`(?:^|\\s)${PNPM_TEST_SOURCE}`, "i");
const MODULE_SUITE_RE = /(?:^|\s)python\d*(?:\.\d+)?\s+-m\s+numba\.runtests(?:\s|$)/i;
const TEST_LIKE_BUILD_RE = /^(?:env\b|timeout\s+\S+\s+|nohup\s+|command\s+)*(?:rustc)\s+[^\n]*--test\b/i;

function runnerScope(candidate: string): TestRunnerScope {
	// `rustc --test` is always a test-harness build, even when its input file has
	// a targeted-looking test filename. A later output check decides whether it
	// can become clean suite evidence. Numba's runner is likewise classified at
	// the module-suite level; its dotted module argument is its intended API.
	if (TEST_LIKE_BUILD_RE.test(candidate)) return "test-like-build";
	if (MODULE_SUITE_RE.test(candidate)) return "module-suite";
	if (TARGETED_TEST_RE.test(candidate)) return "targeted-test";
	if (PACKAGE_SUITE_RE.test(candidate)) return "package-suite";
	return "full-suite";
}

/** Collect every recognized runner command in a shell invocation.
 *
 * `resolveTestRunner` reduces them to the most conservative scope for the
 * boolean/summary API used by verification-v2.
 */
function collectTestRunners(command: string, depth = 0): Array<{ runner: string; scope: TestRunnerScope }> {
	const candidates: Array<{ runner: string; scope: TestRunnerScope }> = [];
	for (const segment of shellSegments(command)) {
		const pipeline = firstPipelineSegment(segment);
		const normalized = normalizeTestRunnerBase(pipeline);
		if (normalized.expanded) {
			// A shell wrapper carries an independently parsed command string. Its
			// separators and pipelines must not be treated as arguments in the
			// surrounding wrapper command.
			if (depth < 4) {
				candidates.push(...collectTestRunners(normalized.candidate, depth + 1));
			}
			continue;
		}
		const anchored = resolveRunnerAnchor(normalized.candidate);
		if (anchored === undefined) continue;
		const scope = runnerScope(anchored);
		const match = TEST_RUNNER_RE.exec(anchored)?.[0] ?? "";
		const runner = match.trim() || "known-runner";
		candidates.push({ runner, scope });
	}
	return candidates;
}

export function resolveTestRunner(command: string): ResolvedTestRunner {
	const candidates = collectTestRunners(command);
	if (candidates.length === 0) return { isRunner: false, runner: "", scope: "unknown" };
	const priority: Record<TestRunnerScope, number> = {
		"targeted-test": 5,
		"test-like-build": 4,
		"module-suite": 3,
		"package-suite": 2,
		"full-suite": 1,
		unknown: 0,
	};
	const best = [...candidates].sort((a, b) => priority[b.scope] - priority[a.scope])[0];
	return { isRunner: true, ...best };
}

export function isTestRunnerCommand(command: string): boolean {
	return resolveTestRunner(command).isRunner;
}

/** Best-effort parse of a runner's failure count from its output. */
export function testFailureCount(text: string): number | undefined {
	let max: number | undefined;
	const bump = (n: number) => {
		if (Number.isFinite(n) && n >= 0 && (max === undefined || n > max)) max = n;
	};
	for (const m of text.matchAll(/\b(\d+)\s+failed\b/gi)) bump(Number(m[1]));
	for (const m of text.matchAll(/\b(\d+)\s+failing\b/gi)) bump(Number(m[1]));
	// Deno/AVA summary forms: `failed: 2` and bare `2 fail`.
	for (const m of text.matchAll(/\b(\d+)[ \t]+fail\b/gi)) bump(Number(m[1]));
	for (const m of text.matchAll(/\bfailed\s*:\s*(\d+)\b/gi)) bump(Number(m[1]));
	// `N tests failed` is adjacent on one line; `Ran 119 tests` followed by a
	// separate `FAILED` line is a total, not a result.
	for (const m of text.matchAll(/\b(\d+)[ \t]+tests?[ \t]+failed\b/gi)) bump(Number(m[1]));
	// unittest summary forms: `FAILED (failures=1, errors=1, skipped=4)`.
	// `skipped` is not a failure. As in the original gate logic, values across
	// a summary are not summed; the maximum is sufficient for pass/fail gates.
	for (const m of text.matchAll(/\b(?:failures|errors)=(\d+)\b/gi)) bump(Number(m[1]));
	// Deno/Go test-style success summaries do not contain a failure number, but
	// they still make a meaningful "zero failures" observation.
	if (/^OK\b/m.test(text) || /^test result:\s*ok\b/m.test(text)) bump(0);
	// Go/Cargo-style examples do not always carry aggregate counts.
	const goCargo = [...text.matchAll(/^--- FAIL:/gm)].length;
	if (goCargo > 0) bump(goCargo);
	return max;
}
