#!/usr/bin/env node

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openBrowser } from "../packages/coding-agent/src/utils/open-browser.ts";

interface TextContent { type: "text"; text: string }
interface ImageContent { type: "image"; data: string; mimeType?: string }
interface ToolCallContent { type: "toolCall"; id: string; name: string; arguments?: Record<string, unknown> }
type Content = TextContent | ImageContent | ToolCallContent | { type: string; [key: string]: unknown };
interface Message { role?: string; content?: string | Content[]; toolCallId?: string; toolName?: string; details?: unknown }
interface Entry { type?: string; message?: Message }
interface ToolStats { calls: number; results: number; estimatedTokens: number; samples: number[]; errors: number }
interface BashCommandStats { calls: number; estimatedTokens: number; samples: number[] }
interface ToolCallInfo { toolName: string; bashCommand?: string }

const BUCKETS = [0, 50, 100, 250, 500, 1000, 2000, 4000, 8000, 16000, 32000, Number.POSITIVE_INFINITY];

function parseArgs(): { sessionsDir: string; output: string } {
	let sessionsDir = join(homedir(), ".lingcode", "agent", "sessions");
	let output = join(tmpdir(), "pi-tool-stats.html");
	const args = process.argv.slice(2);
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--sessions-dir" && args[i + 1]) sessionsDir = resolve(args[++i]);
		else if ((arg === "--output" || arg === "-o") && args[i + 1]) output = resolve(args[++i]);
		else if (arg === "--help" || arg === "-h") {
			console.log(`Usage: scripts/tool-stats.ts [--sessions-dir <dir>] [--output <file.html>]`);
			process.exit(0);
		}
	}
	return { sessionsDir, output };
}

function jsonlFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...jsonlFiles(path));
		else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(path);
	}
	return out;
}

function getStats<T>(map: Map<string, T>, key: string, create: () => T): T {
	let stats = map.get(key);
	if (!stats) {
		stats = create();
		map.set(key, stats);
	}
	return stats;
}

function createToolStats(): ToolStats {
	return { calls: 0, results: 0, estimatedTokens: 0, samples: [], errors: 0 };
}

function createBashStats(): BashCommandStats {
	return { calls: 0, estimatedTokens: 0, samples: [] };
}

function estimateTokenCount(text: string): number {
	return Math.ceil(text.length / 4);
}

function contentText(content: Message["content"]): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((block) => {
		if (block.type === "text" && "text" in block && typeof block.text === "string") return block.text;
		if (block.type === "image" && "data" in block && typeof block.data === "string") return block.data;
		return JSON.stringify(block);
	}).join("\n");
}

function getBashCommand(args: Record<string, unknown> | undefined): string | undefined {
	const command = args?.command;
	return typeof command === "string" ? command : undefined;
}

function commandKey(command: string): string {
	const first = command.split(/\n|&&|\|\||;|\|/)[0]?.trim() ?? command.trim();
	const match = first.match(/^(?:\w+=\S+\s+)*(?:sudo\s+)?([^\s]+)(?:\s+([^\s]+))?/);
	if (!match) return "unknown";
	const bin = match[1] ?? "unknown";
	const sub = match[2] && !match[2].startsWith("-") ? ` ${match[2]}` : "";
	return `${bin}${sub}`;
}

function bucketCounts(samples: number[]): number[] {
	const counts = new Array(BUCKETS.length - 1).fill(0) as number[];
	for (const sample of samples) {
		const index = BUCKETS.findIndex((max, i) => i > 0 && sample <= max) - 1;
		counts[Math.max(0, index)]++;
	}
	return counts;
}

function bucketLabels(): string[] {
	return BUCKETS.slice(0, -1).map((min, i) => {
		const max = BUCKETS[i + 1];
		return Number.isFinite(max) ? `${min}-${max}` : `${min}+`;
	});
}

const { sessionsDir, output } = parseArgs();
if (!existsSync(sessionsDir)) throw new Error(`Sessions directory not found: ${sessionsDir}`);

const tools = new Map<string, ToolStats>();
const bashCommands = new Map<string, BashCommandStats>();
const callsById = new Map<string, ToolCallInfo>();
let parseErrors = 0;
const files = jsonlFiles(sessionsDir);

for (const file of files) {
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line.trim()) continue;
		let entry: Entry;
		try { entry = JSON.parse(line) as Entry; } catch { parseErrors++; continue; }
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (!message) continue;
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content) {
				if (block.type !== "toolCall" || !("name" in block) || typeof block.name !== "string") continue;
				const stats = getStats(tools, block.name, createToolStats);
				stats.calls++;
				const bashCommand = block.name === "bash" ? getBashCommand(block.arguments) : undefined;
				callsById.set(block.id, { toolName: block.name, bashCommand });
				if (bashCommand) getStats(bashCommands, commandKey(bashCommand), createBashStats).calls++;
			}
		} else if (message.role === "toolResult" && message.toolName) {
			const text = contentText(message.content);
			const tokens = estimateTokenCount(text);
			const stats = getStats(tools, message.toolName, createToolStats);
			stats.results++;
			stats.estimatedTokens += tokens;
			stats.samples.push(tokens);
			if ("isError" in message && message.isError === true) stats.errors++;
			const call = message.toolCallId ? callsById.get(message.toolCallId) : undefined;
			if (call?.bashCommand) {
				const bash = getStats(bashCommands, commandKey(call.bashCommand), createBashStats);
				bash.estimatedTokens += tokens;
				bash.samples.push(tokens);
			}
		}
	}
}

const toolRows = [...tools.entries()].map(([name, s]) => ({ name, ...s, avg: s.results ? s.estimatedTokens / s.results : 0, histogram: bucketCounts(s.samples) })).sort((a, b) => b.estimatedTokens - a.estimatedTokens);
const bashRows = [...bashCommands.entries()].map(([name, s]) => ({ name, ...s, avg: s.samples.length ? s.estimatedTokens / s.samples.length : 0, histogram: bucketCounts(s.samples) })).sort((a, b) => b.estimatedTokens - a.estimatedTokens).slice(0, 50);
const data = { generatedAt: new Date().toISOString(), sessionsDir, files: files.length, parseErrors, bucketLabels: bucketLabels(), tools: toolRows, bashCommands: bashRows };

function escapeHtml(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

// `</script>` inside any embedded string (a tool name, a session path) would close the
// block early, so escape the only character that can start a closing tag.
function jsonForScript(value: unknown): string {
	return JSON.stringify(value).replaceAll("<", "\\u003c");
}

// Inlined so the report stays one self-contained file and never loads code from a
// network URL: the page contains local session data, which a third-party script
// would be free to read. See scripts/vendor/README.md for provenance and checksums.
const chartBundlePath = join(dirname(fileURLToPath(import.meta.url)), "vendor", "chart.umd.js");
if (!existsSync(chartBundlePath)) {
	throw new Error(`Chart.js bundle not found: ${chartBundlePath}
Regenerate it as described in scripts/vendor/README.md.`);
}
const chartBundle = readFileSync(chartBundlePath, "utf8");
// The bundle is interpolated verbatim into the <script> element below, so it must not
// contain a sequence the HTML tokenizer acts on: `</script>` (tag names match
// case-insensitively) would close the element early, and `<!--` would switch the
// tokenizer into its escaped state. Either way the rest of the bundle would spill into
// the document as markup and nothing would render. Chart.js 4.4.9 contains neither, so
// failing loudly here - at bump time, per the README's regeneration step - beats
// shipping a report that silently half-loads.
if (/<\/script|<!--/i.test(chartBundle)) {
	throw new Error(`scripts/vendor/chart.umd.js contains a sequence that would end the <script> element early.
See scripts/vendor/README.md - either pick a build without it or escape it before inlining.`);
}

const html = `<!doctype html>
<html>
<head>
	<meta charset="utf-8">
	<title>Pi Tool Stats</title>
	<style>
		:root { color-scheme: dark; }
		* { box-sizing: border-box; }
		body { margin: 0; padding: 24px; background: #09090b; color: #f4f4f5; font: 14px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
		main { max-width: 80rem; margin: 0 auto; display: flex; flex-direction: column; gap: 24px; }
		h1 { margin: 0 0 8px; font-size: 30px; line-height: 1.2; font-weight: 700; }
		h2 { margin: 0 0 12px; font-size: 16px; font-weight: 600; }
		p { margin: 0; }
		code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
		.subtitle { color: #a1a1aa; }
		.panels { display: grid; gap: 24px; grid-template-columns: 1fr; }
		@media (min-width: 768px) { .panels { grid-template-columns: 1fr 1fr; } }
		.panel { min-width: 0; padding: 16px; border-radius: 4px; background: #18181b; }
		.panel-header { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin-bottom: 12px; }
		.panel-header h2 { margin: 0; }
		.summary-text { margin: 0 0 12px; font-size: 13px; color: #a1a1aa; }
		select { padding: 4px 8px; border: 0; border-radius: 4px; background: #27272a; color: inherit; font: inherit; font-size: 13px; }
		table { width: 100%; border-collapse: collapse; font-size: 13px; }
		thead { color: #a1a1aa; }
		th, td { padding: 8px; text-align: left; }
		th { font-weight: 600; }
		.num { text-align: right; }
		.hist { width: 16rem; }
		tbody tr { border-top: 1px solid #27272a; }
		tbody tr:hover { background: #27272a80; cursor: pointer; }
		.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
		canvas { display: block; max-width: 100%; }
	</style>
</head>
<body>
	<main>
		<header>
			<h1>Pi Tool Stats</h1>
			<p class="subtitle">${data.files} session files from <code>${escapeHtml(sessionsDir)}</code>. Generated ${escapeHtml(data.generatedAt)}.</p>
		</header>
		<section class="panels">
			<div class="panel"><h2>Estimated result tokens by tool</h2><canvas id="tokens"></canvas></div>
			<div class="panel"><h2>Tool calls</h2><canvas id="calls"></canvas></div>
		</section>
		<section class="panels">
			<div class="panel">
				<div class="panel-header">
					<h2>Tool result token histogram</h2>
					<select id="toolSelect"></select>
				</div>
				<p id="toolSummary" class="summary-text"></p>
				<canvas id="toolHistogram" height="120"></canvas>
			</div>
			<div class="panel">
				<div class="panel-header">
					<h2>Bash result token histogram</h2>
					<select id="bashSelect"></select>
				</div>
				<p id="bashSummary" class="summary-text"></p>
				<canvas id="bashHistogram" height="120"></canvas>
			</div>
		</section>
		<section class="panel"><h2>Tools</h2><div id="tools"></div></section>
		<section class="panel">
			<h2>Bash common commands (best effort)</h2>
			<div id="bash"></div>
		</section>
	</main>
	<script>
${chartBundle}
	</script>
	<script>
		const data=${jsonForScript(data)};
		function fmt(n){return Math.round(n).toLocaleString()}
		function esc(s){return String(s).replace(/[&<>\"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]))}
		function table(rows,el){
			document.getElementById(el).innerHTML='<table><thead><tr><th>Name</th><th class="num">Calls</th><th class="num">Results</th><th class="num">Est. tokens</th><th class="num">Avg/result</th><th class="hist">Histogram</th></tr></thead><tbody>'+rows.map((r,i)=>'<tr data-row="'+i+'"><td class="mono">'+esc(r.name)+'</td><td class="num">'+fmt(r.calls)+'</td><td class="num">'+fmt(r.results??r.samples.length)+'</td><td class="num">'+fmt(r.estimatedTokens)+'</td><td class="num">'+fmt(r.avg)+'</td><td><canvas id="'+el+'Hist'+i+'" height="34"></canvas></td></tr>').join('')+'</tbody></table>';
			rows.forEach((r,i)=>new Chart(document.getElementById(el+'Hist'+i),{type:'bar',data:{labels:data.bucketLabels,datasets:[{data:r.histogram,label:r.name,backgroundColor:'#60a5fa'}]},options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false},tooltip:{callbacks:{title:(items)=>data.bucketLabels[items[0].dataIndex]+' tokens'}}},scales:{x:{display:false},y:{display:false}}}}));
			document.querySelectorAll('#'+el+' tr[data-row]').forEach(row=>row.addEventListener('click',()=>document.getElementById(el==='tools'?'toolSelect':'bashSelect').value=row.dataset.row,document.getElementById(el==='tools'?'toolSelect':'bashSelect').dispatchEvent(new Event('change'))));
		}
		function fillSelect(id,rows){document.getElementById(id).innerHTML=rows.map((r,i)=>'<option value="'+i+'">'+esc(r.name)+'</option>').join('')}
		function summary(r){return fmt(r.calls)+' calls, '+fmt(r.results??r.samples.length)+' results, '+fmt(r.estimatedTokens)+' estimated result tokens, '+fmt(r.avg)+' avg/result'}
		function singleHistogram(canvasId,summaryId,selectId,rows){
			let chart;
			function update(){
				const row=rows[Number(document.getElementById(selectId).value)]??rows[0];
				document.getElementById(summaryId).textContent=row?summary(row):'No data';
				if(chart)chart.destroy();
				chart=new Chart(document.getElementById(canvasId),{type:'bar',data:{labels:data.bucketLabels,datasets:[{label:row?.name??'',data:row?.histogram??[],backgroundColor:'#60a5fa'}]},options:{plugins:{legend:{display:false},tooltip:{callbacks:{title:(items)=>data.bucketLabels[items[0].dataIndex]+' tokens',label:(item)=>fmt(item.raw)+' results'}}},scales:{y:{beginAtZero:true,title:{display:true,text:'result count'}},x:{title:{display:true,text:'estimated tokens/result'}}}}});
			}
			document.getElementById(selectId).addEventListener('change',update);
			update();
		}
		table(data.tools,'tools');
		table(data.bashCommands,'bash');
		fillSelect('toolSelect',data.tools);
		fillSelect('bashSelect',data.bashCommands);
		singleHistogram('toolHistogram','toolSummary','toolSelect',data.tools);
		singleHistogram('bashHistogram','bashSummary','bashSelect',data.bashCommands);
		new Chart(document.getElementById('tokens'),{type:'bar',data:{labels:data.tools.map(r=>r.name),datasets:[{label:'estimated tokens',data:data.tools.map(r=>r.estimatedTokens)}]},options:{plugins:{legend:{display:false}}}});
		new Chart(document.getElementById('calls'),{type:'bar',data:{labels:data.tools.map(r=>r.name),datasets:[{label:'calls',data:data.tools.map(r=>r.calls)}]},options:{plugins:{legend:{display:false}}}});
	</script>
</body>
</html>`;

mkdirSync(resolve(output, ".."), { recursive: true });
writeFileSync(output, html);
console.log(`Wrote ${output}`);
openBrowser(output);
