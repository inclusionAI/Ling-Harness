import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, runInContext, Script } from "node:vm";
import test from "node:test";

const toolStatsScript = fileURLToPath(new URL("./tool-stats.ts", import.meta.url));

// The report embeds tool names, bash commands and file paths read from local session
// files, then runs in a file:// document with full DOM access. This payload is the two
// escaping boundaries that keep that data from turning into markup: the JSON literal
// handed to the inline <script>, and the HTML the page builds from it. Nothing may load
// from a network URL either — a third-party script on this page could read every byte
// of session data — so the vendored Chart.js bundle is inlined instead.
const HOSTILE_TOOL_NAME = 'evil</script><img src=x onerror="alert(1)">';

function sessionJsonl(toolName) {
	return [
		JSON.stringify({
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "call-1", name: toolName, arguments: {} }],
			},
		}),
		JSON.stringify({
			type: "message",
			message: {
				role: "toolResult",
				toolName,
				toolCallId: "call-1",
				content: [{ type: "text", text: "root:x:0:0" }],
			},
		}),
		"",
	].join("\n");
}

/**
 * Runs the script over a session tree holding one hostile tool name and returns the
 * generated page.
 *
 * `PATH` points at an empty directory so the script's `openBrowser` call cannot resolve a
 * launcher: we assert on the report, and a test run must not pop a real browser window.
 * The strip-types flag keeps the run working on Node releases where type stripping is not
 * yet the default (engines.node is >=22.19.0, but the CI/dev images are only pinned to 22).
 */
async function generateReport(toolName = HOSTILE_TOOL_NAME) {
	const root = await mkdtemp(join(tmpdir(), "pi-tool-stats-"));
	try {
		const emptyPathDir = join(root, "bin");
		const sessionsDir = join(root, "sessions", "sub");
		const output = join(root, "report.html");
		await mkdir(emptyPathDir);
		await mkdir(sessionsDir, { recursive: true });
		await writeFile(join(sessionsDir, "session.jsonl"), sessionJsonl(toolName));

		const result = spawnSync(
			process.execPath,
			["--experimental-strip-types", toolStatsScript, "--sessions-dir", sessionsDir, "--output", output],
			{ encoding: "utf8", env: { ...process.env, PATH: emptyPathDir } },
		);
		assert.equal(result.status, 0, result.stderr);

		return await readFile(output, "utf8");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

function countMatches(text, pattern) {
	return text.match(pattern)?.length ?? 0;
}

test("escapes session data so it cannot close the inline <script> or inject markup", async () => {
	const html = await generateReport();

	// Two script elements: the vendored bundle and the report's own script. A tool name
	// that reached the page unescaped would add a third.
	assert.equal(countMatches(html, /<script/gi), 2);
	assert.equal(countMatches(html, /<\/script/gi), 2);
	// Nothing from the payload may survive as live markup...
	assert.equal(countMatches(html, /<img/gi), 0);
	// ...the JSON literal carries the escaped form instead...
	assert.ok(html.includes("evil\\u003c/script>"), "tool name was not escaped in the JSON literal");
	assert.ok(html.includes("\\u003cimg"), "payload <img was not escaped in the JSON literal");
	// ...and the name still reaches the page. The table cells and the <select> options are
	// the two innerHTML sinks that render it, and both must escape rather than interpolate.
	assert.ok(html.includes("esc(r.name)"), "tool names are no longer escaped before innerHTML");
	assert.ok(!html.includes("'+r.name+'"), "a sink interpolates the raw tool name into innerHTML");
});

test("inlines the vendored Chart.js bundle instead of loading it from a CDN", async () => {
	const html = await generateReport();

	assert.ok(!/cdn\.jsdelivr|unpkg\.com|cdnjs\.cloudflare/.test(html), "page still references a CDN");
	assert.ok(!/<script[^>]*\ssrc=/i.test(html), "page still loads an external script");
	assert.ok(html.includes("Chart.js v4.4.9"), "vendored Chart.js bundle is not inlined");
});

test("emits a report whose inline scripts still execute", async () => {
	const html = await generateReport();

	const parts = html.split(/<\/?script>/i);
	assert.equal(parts.length, 5, "expected exactly one bundle script and one report script");

	const context = createContext({ console });
	runInContext(parts[1], context);
	assert.equal(typeof context.Chart, "function", "inlined Chart.js did not define Chart");
	// Parsing is the assertion: a bundle that broke out of the element would leave this
	// block truncated and unparseable.
	new Script(parts[3]);
});