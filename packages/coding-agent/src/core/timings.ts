/**
 * Central timing instrumentation for startup profiling.
 * Default disabled; enable with PI_TIMING=1.
 */

import { writeRawStderr } from "./output-guard.ts";

interface TimingNamespace {
	timings: Array<{ label: string; ms: number }>;
	lastTime: number;
}

type TimingLabel = "main" | "extensions";

const timingNamespaces = new Map<TimingLabel, TimingNamespace>();

export function resetTimings(namespace: TimingLabel = "main"): void {
	if (process.env.PI_TIMING !== "1") return;
	timingNamespaces.set(namespace, { timings: [], lastTime: Date.now() });
}

export function time(label: string, namespace: TimingLabel = "main"): void {
	if (process.env.PI_TIMING !== "1") return;
	const now = Date.now();

	if (!timingNamespaces.has(namespace)) {
		resetTimings(namespace);
	}

	const timingNamespace = timingNamespaces.get(namespace)!;
	timingNamespace.timings.push({ label, ms: now - timingNamespace.lastTime });
	timingNamespace.lastTime = now;
}

function printTimingGroup(title: string, timings: TimingNamespace["timings"]): void {
	const printableTimings = timings.filter((timing) => timing.ms >= 0);
	if (printableTimings.length === 0) return;
	// 整块拼字符串后一次性同步写, 保持原 console.error 的换行语义(每行尾 \n, 首行前导 \n, 末行尾 \n\n),
	// 收口到 writeRawStderr 统一 stderr 日志写。
	let block = `\n--- ${title} ---\n`;
	for (const t of printableTimings) {
		block += `  ${t.label}: ${t.ms}ms\n`;
	}
	block += `  TOTAL: ${printableTimings.reduce((a, b) => a + b.ms, 0)}ms\n`;
	block += `${"-".repeat(title.length + 8)}\n\n`;
	writeRawStderr(block);
}

export function printTimings(): void {
	if (process.env.PI_TIMING !== "1") return;
	for (const [namespace, timingNamespace] of timingNamespaces) {
		printTimingGroup(`Startup Timings: ${namespace}`, timingNamespace.timings);
	}
}
