/** 展示层:主 agent 读的摘要(≤20 行)+ TUI 渲染。 */

import { Container, Spacer, Text } from "@earendil-works/pi-tui";
import { type ClassifyResult, isFixRoundTrigger } from "./classify.ts";
import type { AuditAction, AuditReport } from "./schema.ts";

interface ThemeLike {
	fg(name: string, text: string): string;
	bold(text: string): string;
}

export interface AuditDigestInput {
	baseRef: string;
	headSha: string;
	report?: AuditReport;
	result: ClassifyResult;
	taskId: string;
	turns: number;
	tokens: number;
	durationMs: number;
	/** blocked 时复核者的最后一段文本(未提交、无引用支撑,只作线索)。 */
	partialExcerpt?: string;
	/**  降级注记数(证据弱化/截断;不同于 demoted= 名额溢出,二者语义不同)。 */
	downgraded?: number;
	/**  修复半径告警:rework 之后新增、且不在 fix 清单 path 集合内的改动文件(只告警)。 */
	repairRadius?: string[];
	/** harness 真实复跑过的 witness 命令数(+只计"跑了",不计"对上" — 与
	 *  counters.witnesses 的声明口径分开;"verified" 措辞会在全 mismatch 时与 downgraded 行矛盾)。 */
	witnessVerified?: number;
}

const ACTION_LABEL: Record<AuditAction, string> = {
	clear: "clear (no divergence with a citation or reproducer)",
	rework: "rework (P0/P1 with a citation or reproducer)",
	blocked: "blocked (could not decide)",
};

/** 摘要/文案共用截断(单行化 + 上限 + 省略号);prompt.ts 的 rework 文案 import 此实现,
 *  防同一 trigger 在 digest 与修复清单里出现两套口径。 */
export function truncate(text: string, max: number): string {
	const t = text.replace(/\s+/g, " ").trim();
	return t.length <= max ? t : `${t.slice(0, max)}…`;
}

/** 主 agent 实际读到的摘要。 */
export function renderDigest(input: AuditDigestInput): string {
	const { counters, findings, notes, action, demoted, blockedReason } = input.result;
	const salvaged = input.result.salvaged === true;
	const lines: string[] = [];
	// salvaged 报告不得沿用 clear/blocked 的常规标签 —— "clear (no divergence…)"
	// 与同屏列出的 unverified findings 自相矛盾,主 agent 只扫首行时被误导。
	lines.push(
		`[audit] base=${input.baseRef.slice(0, 8)} head=${input.headSha.slice(0, 8)} ${
			salvaged ? "salvaged (unverified - findings below are advisory leads, no fix round)" : ACTION_LABEL[action]
		}`,
	);
	if (salvaged) {
		lines.push(
			"salvaged: delivered without completing verification (timeout / repair attempts exhausted) - everything below is advisory only.",
		);
	}
	if (input.report) {
		const reading = input.report.reading;
		lines.push(
			`reading: goal="${truncate(reading.goal, 90)}" · ${reading.deliverables.length} deliverables · ${reading.constraints.length} constraints · ${reading.process.length} process`,
		);
	}
	lines.push(
		`checks: ${counters.checks} (aligned ${counters.aligned} · diverged ${counters.diverged} · uncovered ${counters.uncovered} · unchecked ${counters.unchecked} · n/a ${counters.notApplicable}) · inferred-source ${counters.inferredSources} · witnesses ${counters.witnesses}${input.witnessVerified !== undefined ? ` (harness re-ran ${input.witnessVerified})` : ""}`,
	);
	if (counters.notChecked > 0 && input.report) {
		lines.push(`not checked (${counters.notChecked}) - gaps the review did not cover:`);
		for (const item of input.report.not_checked.slice(0, 4)) {
			lines.push(`  · ${truncate(item.item, 80)} — ${truncate(item.reason, 60)}`);
		}
	}
	lines.push(
		salvaged
			? `findings (${findings.length}) - salvaged, unverified: advisory leads only, no fix round:`
			: `findings (${findings.length}) - act on the P0/P1 lines:`,
	);
	if (findings.length === 0) lines.push("  (none)");
	for (const finding of findings.slice(0, 6)) {
		const place = finding.path ? `${finding.path}:${finding.line} ` : "(unlocated) ";
		lines.push(`  ${finding.priority} ${finding.class}/${finding.basis} ${place}- ${truncate(finding.title, 110)}`);
		if (finding.class === "DEFECT" && finding.observed) {
			lines.push(`       observed: ${truncate(finding.observed, 90)}`);
		}
		// "可行动"判据复用 classify 的单一谓词,不再裸写判定条件。
		if (finding.trigger && isFixRoundTrigger(finding)) {
			lines.push(`       when: ${truncate(finding.trigger, 90)}`);
		}
		if (finding.evidence.ref) {
			lines.push(`       authority: ${finding.evidence.ref} "${truncate(finding.evidence.quote ?? "", 70)}"`);
		} else if (finding.basis === "witness") {
			lines.push(`       repro: ${truncate(finding.evidence.command ?? "", 90)}`);
		} else if (finding.evidence.quote) {
			lines.push(`       request: "${truncate(finding.evidence.quote, 70)}"`);
		}
	}
	if (findings.length > 6) lines.push(`  ... and ${findings.length - 6} more (see details)`);
	if (demoted > 0) {
		lines.push(`  (${demoted} further P0/P1 item(s) recorded as P2: the fix list is capped at 3)`);
	}
	if ((input.repairRadius?.length ?? 0) > 0) {
		lines.push(
			`repair radius (advisory): ${input.repairRadius!.length} file(s) changed outside the fix list: ${input.repairRadius!.slice(0, 6).join(", ")}`,
		);
	}
	if ((input.downgraded ?? 0) > 0) {
		lines.push(
			`downgraded (${input.downgraded}) - evidence-weakened or truncated items kept advisory; no fix round.`,
		);
	}
	if (notes.length > 0) {
		lines.push(`notes (${notes.length}) - advisory only, no fix round:`);
		for (const note of notes.slice(0, 4)) {
			lines.push(`  ${note.category} ${note.path}:${note.line} - ${truncate(note.title, 90)}`);
		}
	}
	if (blockedReason) lines.push(`blocked: ${truncate(blockedReason, 160)}`);
	if (input.partialExcerpt) {
		lines.push("partial (unsubmitted, unsupported - treat as a lead only):");
		lines.push(`  ${truncate(input.partialExcerpt, 400)}`);
	}
	lines.push("not a verification: no finding found != correct; reasoning-basis items and notes are advisory only.");
	lines.push(
		`-- agentId: ${input.taskId} · turns: ${input.turns} · tokens: ${input.tokens} · duration: ${(input.durationMs / 1000).toFixed(1)}s`,
	);
	return lines.join("\n");
}

export function renderAuditCall(
	args: { description?: string; base_ref?: string; upstream?: string },
	theme: ThemeLike,
): Text {
	const preview = args.description ? args.description.slice(0, 70) : "independent review";
	let text = theme.fg("toolTitle", theme.bold("AuditSpec ")) + theme.fg("accent", preview);
	if (args.base_ref) text += theme.fg("dim", ` [base: ${args.base_ref}]`);
	return new Text(text, 0, 0);
}

export function renderAuditResult(
	result: { content: Array<{ type: string; text?: string }>; details?: unknown },
	expanded: boolean,
	theme: ThemeLike,
): Text | Container {
	const details = result.details as { digest?: string; result?: ClassifyResult } | undefined;
	if (!details?.digest) {
		const block = result.content[0];
		return new Text(block?.type === "text" ? (block.text ?? "(no output)") : "(no output)", 0, 0);
	}
	const action = details.result?.action ?? "clear";
	const icon =
		action === "clear"
			? theme.fg("success", "✓")
			: action === "rework"
				? theme.fg("warning", "!")
				: theme.fg("error", "✗");
	const body = expanded ? details.digest : details.digest.split("\n").slice(0, 6).join("\n");
	const container = new Container();
	container.addChild(new Text(`${icon} ${body}`, 0, 0));
	container.addChild(new Spacer(1));
	return container;
}
