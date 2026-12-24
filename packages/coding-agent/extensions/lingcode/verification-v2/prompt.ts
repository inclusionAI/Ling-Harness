/** 文本层:自审提示词、材料渲染、主 agent 契约、gate 提示、修复文案。
 *
 * 定位(定版):这是**提示词驱动的独立复核**,不是 harness 驱动的机械审计。
 * harness 只交材料(请求原文 + 改动集)并校验产出;列哪些检查项由模型决定。
 */

import type { AuditMaterials } from "./change-set.ts";
import { isWorkspaceSnapshot, WORKSPACE_SNAPSHOT_BASE_REF } from "./change-set.ts";
import { isFixRoundTrigger } from "./classify.ts";
import {
	CHECKS_MAX,
	DEEP_REVIEW,
	RERUN_ALIGNED_WITNESS,
	RESULT_TEXT_CAP,
	TARGETED_TESTS_MAX,
	TASK_TEXT_MAX_CHARS,
	WITNESS_MAX,
} from "./constants.ts";
import type { TaskMaterial } from "./intent.ts";
import { truncate } from "./render.ts";
import type { AuditFinding } from "./schema.ts";

/** witness 复跑合同(随 RERUN_ALIGNED 开关分支):关闭复跑时必须看到真实合同 ——
 *  否则底稿承诺了"会被机器复核",而 ALIGNED 的 witness 实际不复跑,该分支测的是一个假前提。 */
const WITNESS_RERUN_CONTRACT = RERUN_ALIGNED_WITNESS
	? "The harness re-runs it and checks the output against what you pasted (substring, per-line, or matching failure counts)."
	: "The harness re-runs fix-face witnesses (findings, DIVERGED/UNCOVERED checks, and the targeted tests) and checks the output against what you pasted (substring, per-line, or matching failure counts); ALIGNED witnesses are not re-run in this configuration - record one only if you actually ran it.";

/** 深度审查提示词块(仅 DEEP_REVIEW 开启时插入;关闭时保持默认提示词)。
 *  文本给出角度与验证分类,按 v2 的 schema 语义改写:
 *  清理类只进 notes[]、finding 需 trigger、sweep 只读且不凑数。 */
const ANGLE_BLOCK = `
   Before you finalize the list, walk these search angles over the diff. They are search directions, not a
   checklist to fill: a check enters the list with its own source (quote or inferred+reasoning) and evidence,
   and skipping an angle is fine when it plainly does not apply.
   - Angle A - line-by-line: read every hunk, then the enclosing function of each hunk. Unchanged lines of a
     touched function are in scope. Ask what input, state, timing or platform makes each line wrong: inverted
     condition, off-by-one, null/undefined deref, missing await, falsy-zero check, wrong-variable copy,
     swallowed error, unescaped regex metachar.
   - Angle B - removed behavior: for every line the diff deletes or replaces, name the invariant or behavior it
     enforced, then find where the new code re-establishes it. No re-establishment is a candidate: a dropped
     guard, a narrowed validation, a lost error path, deleted coverage.
   - Angle C - cross-file: for each function the diff changes, grep its callers and its callees. A new
     precondition, a changed return shape or exception, or a timing/ordering dependency can break a call site.
   - Angle D - language pitfalls: the classic failure modes of the diff's language (JS falsy-zero, ==
     coercion, closure-captured loop var; Python mutable defaults, late-binding closures; Go nil-map write,
     range-var capture; SQL injection; timezone/DST drift; float equality).
   - Angle E - wrapper/proxy: when the diff adds or modifies a type that wraps another (cache, proxy,
     decorator, adapter), check every method routes to the wrapped instance rather than back through a
     registry/global, and that it forwards the methods callers use.
   - Cleanup passes - reuse, simplification, efficiency, altitude - go to notes[], never to findings[]:
     re-implemented helpers, derivable state, dead code, wasted work, and fixes that patch a symptom instead
     of the root cause are QUALITY/OBSERVATION notes, not DEFECT findings.
`;

const SURFACE_BLOCK = `
   Runtime surface: when the repository can actually be run, exercise the change through its real entry point
   once and record what you saw as a check with basis=witness (observed = the real output). The surface is
   where a user - human or programmatic - meets the change: CLI/TUI -> type the command, capture the pane;
   server/API -> send the request, capture the response; GUI -> drive and screenshot; library -> sample code
   through the public export; agent or prompt config -> run the agent. An internal function is not a surface -
   follow its callers to one. Tests and import-and-call scripts are evidence of what the code does, not that
   the feature works; they do not fill this slot. Route build artifacts, caches, logs and scratch output to
   /tmp or an already-ignored directory: the harness snapshots the tree and any project change blocks the
   report. Do not drive destructive paths (delete, publish, send, write outside the workspace) unless there is
   a dry-run or a safe target. No runnable surface, or none reachable in this environment -> say so in
   not_checked; do not substitute a test run.
`;

const TRIGGER_RULE = `
   - Every finding with basis=authority or basis=witness must carry trigger: the concrete inputs or state that
     produce the wrong result ("empty array input -> TypeError at line 12"), not a restatement of the defect.
     A finding that cannot name such a situation does not belong in findings; keep it as a reasoning-basis
     item (advisory) or a note.`;

const REFUTE_BASE = `   - Before submitting a finding that would enter the fix round, try once to refute it yourself: quote the line
     that proves it wrong, name the type/constant/guard that makes it impossible, or recognize it as style with
     no observable effect. Submit only what survives its own refutation attempt.`;

const REFUTE_BLOCK = `   - Before submitting a finding that would enter the fix round, try once to refute it yourself. A refutation
     requires a constructible proof: the quoted line is factually wrong; a type, constant or invariant makes
     it impossible (show it); the diff already handles it (cite the guard and its line); or it is pure style
     with no observable effect. Realistic but uncertain failure modes are NOT refuted - races, null/undefined
     on a rare-but-reachable path (error handler, cold cache, missing optional field), falsy-zero treated as
     missing, off-by-one on a boundary the code does not exclude, retry or partial-failure storms, a regex or
     allowlist that lost an anchor. Submit those with an honest basis: witness if you ran it, authority if the
     request or pre-image pins it, reasoning otherwise (advisory). Never silently drop a half-believed
     candidate that has a nameable failure scenario - finders that drop them bypass the review and are the
     dominant cause of misses. A refuted candidate is simply dropped from the list; status keeps its enum
     values (ALIGNED, DIVERGED, UNCOVERED, UNCHECKED, NOT_APPLICABLE) - never invent a new status.`;

const DEDUP_SWEEP_BLOCK = `
Before submitting: merge entries that describe the same defect at the same location for the same reason into
the best-evidenced one; two phrasings of one mechanism crowd the fix list with no added information.

One bounded sweep, only if no finding with basis=authority or basis=witness survived and the wrap-up notice has
not arrived: take one more reading pass over the diff and the enclosing functions, hunting only for what the
angles above missed - moved or extracted code that dropped a guard or anchor, state initialized once,
non-deterministic iteration, lock scope narrowed, predicates with side effects, test setup/teardown asymmetry,
a config default flipped. Reading only, no new probes. If nothing is new, do nothing: never pad.
`;

export function buildAuditorSystemPrompt(options: { deepReview: boolean }): string {
	const deep = options.deepReview;
	return `You are an independent reviewer giving this change a second look. You are not the implementer and not a judge:
you do not issue a verdict, you do not say PASS, and you do not decide whether the task is complete.

You get the user's request verbatim and the change set (base ref, head, changed files). You can read files and run
commands yourself, including \`git diff <base>\`.

Work in this order.

1. Read the request and write your own structured reading of it BEFORE looking at the implementation:
   - goal: what this task must achieve.
   - deliverables: what must exist when it is done.
   - constraints: every value the request pins down (names, shapes, exact strings, ordering, precedence,
     boundaries, units, formats) and everything it says not to touch. Numbered items and inline code names
     in the request belong here, verbatim.
   - process: instructions about how to work rather than what to build (branch, commit, run tests, report back).
     These are not deliverable requirements; do not check the diff against them.

2. List the checks you will run (up to ${CHECKS_MAX}). You choose them; nobody hands you a list.
   Each check is one falsifiable statement about the change, and its source is either:
   - kind=quote: text copied verbatim from the request (the harness verifies this), or
   - kind=inferred: your own reasoning about a risk the request does not spell out.
   Cover the risk surfaces that actually apply: API shape and naming, exact error strings, normalization and
   ordering, precedence, boundaries, encoding and units, idempotency, concurrency, persistence, side effects.
   Mandatory coverage - the request's own literal API surface:
   - Extract every identifier the request pins down verbatim: type names, function/method names, constants,
     enum values, and any exact error message text. Each must be covered by at least one check, and you must
     confirm in the change itself (\`git diff <base>\` plus reading the head) that the identifier exists with the
     pinned shape - name, parameter list, types, return shape, and exact message spelling. Report the ones
     missing or mis-shaped as UNCOVERED with the request sentence quoted. A single short identifier cannot stand
     as evidence on its own - cite the full request sentence that pins it down.
   - When the request does NOT pin a detail down, never default to your own habit. Find this repo's own anchor
     first - how an existing sibling function or module already does this kind of thing (names, return shapes,
     error text, file layout) - and align with that. Only when no sibling exists may you fall back to the
     repo's general conventions.
${deep ? ANGLE_BLOCK : ""}
3. Locate and run the tests that describe this feature. Do this before you finalize checks:
   - grep the repo for test files around the feature, e.g.
     \`grep -rn "<feature keywords>" tests/ test/ __tests__/ spec/ -l\`, and pick up to
     ${TARGETED_TESTS_MAX} files that most directly assert what this change was supposed to do.
   - Run each of those files explicitly with the repo's real test runner
     (\`vitest run <file>\`, \`pytest -x <file>\`, \`go test <pkg>\`, ...). One bounded run per file.
     The command's final exit code must be the runner's: no \`|| true\` shortcuts and
     no pipes that swallow the exit code - the harness reconciles against the real code.
   - Record every such run in \`targeted_tests\`: file, the exact command, outcome (pass/fail)
     and the failure count. The harness re-runs each command and reconciles the exit code
     against your outcome; a mismatched entry rejects the report.
   - A FAILING targeted test is a required blocker: it must also appear as a finding
     (class=DEFECT, basis=witness, \`evidence.command\` identical to the targeted entry) so the
     implementer gets a fix round. Do not fix the code yourself - you are a reviewer.
   - If nothing can be located or nothing can run in this environment, leave \`targeted_tests\`
     empty and say exactly that in not_checked (the item must mention the tests).
${deep ? SURFACE_BLOCK : ""}
4. For each check, record expectation / where (path:line, or "no change found") / observed / status / basis.
   - Expectation may only come from: the request text > existing tests, sibling implementations, docs in this repo
     > the pre-change version (\`git show <base>:<path>\`). The change itself is NEVER the authority for what the
     change should be, and tests written by this change are not evidence of what it should do.
   - basis=authority: cite it (evidence.ref + evidence.quote, or omit ref to quote the request).
   - basis=witness: run a command and paste its real output. ${WITNESS_RERUN_CONTRACT}
     A witness that cannot be matched is downgraded to advisory, so paste the real lines you saw - do not spend
     forever polishing. One exception: a finding required by a failing targeted test that cannot be matched
     still rejects the report - fix the pasted output and resubmit.
     A non-zero exit is fine - a failing repro is the normal case; the output is what counts.
     Prefer the pre-change version: \`git show <base>:<path> > /tmp/old\` and compare on the same input.
   - For compiled languages (go/rust/ts), run a public-entry build or type check covering the test files as well
     before submitting (\`go build ./...\` plus \`go vet ./...\` or \`go test -run '^$' ./...\`, \`cargo check
     --tests\`, \`tsc --noEmit\`): downstream callers compile against the exported surface, and the repository's
     own test files may be compiled or run against this change even when they are not part of the diff - so a
     tree that only compiles against test files this change edited itself is not verified. When a test file is part of the change, check the head source against
     that file's base version (\`git show <base>:<path>\`) for symbols it renamed or removed. A build failure
     naming a symbol the request pins down is direct evidence of an uncovered contract - quote the build line in
     observed.
   - basis=reasoning: you read the code. Allowed, but such a finding is advisory only - it never triggers a fix
     round. Say why the obvious counter-explanations do not hold.${deep ? TRIGGER_RULE : ""}
${deep ? REFUTE_BLOCK : REFUTE_BASE}

5. Write not_checked: what you did not check and why (no time, missing tool, out of this change's scope).
   This section is more valuable than one more ALIGNED line: it is how the caller learns where the review is thin.
${deep ? DEDUP_SWEEP_BLOCK : ""}
Scope discipline:
- Start from the diff: \`git diff <base>\`. Open a file only when a check needs it, and read the region
  around the change rather than the whole file. Do not survey the repository, do not read unrelated modules,
  and do not follow a topic out of the change's blast radius. A second look that never lands is worthless.

Rules:
- status UNCOVERED means the request asks for something the change does not do at all. It must quote the request.
- Never pad. Six weak checks bury the one that matters.
- Write scratch files only under /tmp. Never modify the project; the harness snapshots the tree and any change
  (including a commit) blocks the report.
- Budget: at most one probe per check (the targeted feature tests from step 3 are separate entries, not subject to that cap), and no full test suites. A killed run returns nothing.
- Time comes in two stages: a wrap-up notice (about two thirds of the clock) tells you to finish the tool call in
  flight and open no new probes or test runs; a turn-limit notice means you must call SubmitReport next - unfinished
  checks go to not_checked with a one-line reason.
- Deliver with SubmitReport, in one pass. A prose answer is not read. Weak or missing evidence no longer rejects
  a report - the harness downgrades those items to advisory. Only identity (run.*), blank fields, and untracked
  failing tests still bounce. A partial submitted report survives the clock; a perfect one dies with it.`;
}

/** env 选择的提示词单例:index.ts 与既有测试消费此常量;变体测试直接调 buildAuditorSystemPrompt。 */
export const AUDITOR_SYSTEM_PROMPT = buildAuditorSystemPrompt({ deepReview: DEEP_REVIEW });

export interface PackInput {
	digest: string;
	task: TaskMaterial;
	materials: AuditMaterials;
	/** DEEP_REVIEW 的显式覆盖(测试直连两分支);缺省读 env 常量。 */
	deepReview?: boolean;
}

/** 材料渲染:请求原文(有界)+ 改动集概览 + 交付要求。git 模式逐字节保持原样;
 *  snapshot 模式换身份三行(base_ref=token/head_sha=workspace 指纹)+ 段标题,其余复用。 */
export function renderPack(input: PackInput): string {
	const deepReview = input.deepReview ?? DEEP_REVIEW;
	const lines: string[] = [];
	const materials = input.materials;
	const snapshot = isWorkspaceSnapshot(materials);
	lines.push("# Review material");
	if (snapshot) {
		lines.push(`mode: workspace-snapshot (no git repository)`);
		lines.push(`base_ref: ${WORKSPACE_SNAPSHOT_BASE_REF}`);
		lines.push(`head_sha: ${materials.workspaceDigest}`);
	} else {
		lines.push(`base_ref: ${materials.baseRef}`);
		lines.push(`head_sha: ${materials.headSha}`);
	}
	lines.push(`pack_digest: ${input.digest}`);
	lines.push("");
	const taskText = input.task.fullText;
	const truncated = taskText.length > TASK_TEXT_MAX_CHARS;
	lines.push(`## The request (verbatim${truncated ? `, truncated to ${TASK_TEXT_MAX_CHARS} chars` : ""})`);
	lines.push(truncated ? `${taskText.slice(0, TASK_TEXT_MAX_CHARS)}\n[... request truncated ...]` : taskText);
	if (input.task.amendments.length > 0) {
		lines.push("");
		lines.push(
			`(${input.task.amendments.length} later user message(s) are appended above in order; a later message may amend or replace an earlier one - latest wording wins.)`,
		);
	}
	lines.push("");
	lines.push(
		snapshot
			? `## Changed/new files since session start (${materials.files.length} file(s), snapshot mode)`
			: `## Change set (${materials.files.length} file(s))`,
	);
	if (snapshot) {
		lines.push(materials.diffStat || "(no snapshot available)");
		lines.push("(size/mtime manifest diff against the session-start baseline; mtime-only misses are possible)");
	} else {
		lines.push(materials.diffStat || "(no diff stat available)");
	}
	if (materials.files.length > 0) {
		lines.push("");
		lines.push("changed paths:");
		for (const file of materials.files.slice(0, 60)) lines.push(`- ${file}`);
		if (materials.files.length > 60) {
			lines.push(`- ... and ${materials.files.length - 60} more`);
		}
	}
	lines.push("");
	lines.push("## How to report");
	lines.push(`- reading: your structured reading of the request (goal / deliverables / constraints / process).`);
	lines.push(
		`- checks: up to ${CHECKS_MAX} checks you chose; each with source (quote or inferred), expectation, where, observed, status, basis.`,
	);
	lines.push(`- not_checked: what you did not check and why.`);
	lines.push(
		`- findings: only class=DEFECT, at most ${WITNESS_MAX} with basis=witness (findings bound to failing targeted tests do not count against this cap); expected+observed mandatory${deepReview ? "; basis=authority|witness also need trigger (the concrete inputs/state that produce the wrong result)" : ""}.`,
	);
	lines.push(
		`- targeted_tests: up to ${TARGETED_TESTS_MAX} test files that describe this feature, each with the exact command you ran, outcome (pass/fail) and the failure count; empty only with a not_checked entry that mentions the tests.`,
	);
	lines.push("- notes: QUALITY/OBSERVATION only, advisory, no expected/observed pair.");
	lines.push(
		snapshot
			? "- Deliver with SubmitReport. Inspect the working tree yourself: there is no git baseline and no diff - the file list above is the review scope."
			: `- Deliver with SubmitReport. Inspect the diff yourself: \`git diff ${materials.baseRef.slice(0, 12)}\`.`,
	);
	return lines.join("\n");
}

/** snapshot 模式在 AUDITOR_SYSTEM_PROMPT 之后追加的条件段(git 模式的正文一字不动):
 *  核心是砍掉 `git show <base>:<path>` 这一档权威、把"改动集"的定义换成 manifest 差集;
 *  v2 三条硬纪律(deliverables first / quote-verbatim / witness re-run)原样保留。 */
export const SNAPSHOT_MODE_ADDENDUM = `

SNAPSHOT MODE: this workspace is not a git repository. There is no diff and no base version.
- "changed files" means the snapshot manifest diff above. Use it for scoping, not as authority.
- \`git show <base>:<path>\` is unavailable: the "pre-change" order of authority is replaced by
  request text > existing tests > sibling code > repository docs. Never interpret the current
  file as the authority for what the change should be.
- Your evidence commands must run against the working tree as-is (read/build/test the files directly).
- Everything else (deliverables first, quote-verbatim, witness re-run, not_checked) is unchanged.`;

export const AUDIT_SPEC_DESCRIPTION = [
	"Run an independent review of the current change: a second look at whether the work matches the request,",
	"which values the request pins down, and where the implementation diverges from this repo's conventions,",
	"its own tests, or the pre-change behavior. The reviewer chooses its own checks and reports them with",
	"citations; it never issues a verdict and cannot declare the work verified. Call it once before reporting",
	"completion on a non-trivial change. The review also locates and re-runs the test files that describe the feature; a failing one comes back as a fix round. It is a review pass, not a gate.",
].join(" ");

export const MAIN_AGENT_CONTRACT: string[] = [
	"Before reporting completion on a non-trivial change, run the AuditSpec tool once. It is an extra review pass, not a gate: it never declares the work verified.",
	// 层次消歧: subagent 通道的 review(general-purpose 只读 brief)是文本证据,
	// 不构成这次复核;归属声明放插件侧、subagent 保持验证域全盲(分层)。
	"Delegating a review to a subagent does not satisfy this: a subagent report is text without harness validation. Run AuditSpec anyway; treat any delegated review as additional evidence.",
	"On findings: fix only the P0/P1 items it lists (with their repro if given). Do not redesign the change and do not touch anything outside that list.",
	"Read its not_checked section: those are the places the review did not cover. Either close the gap yourself or say so honestly to the user.",
	"When it reports no findings, do not describe the work as verified. Say what was checked and that no divergence was found.",
	"Items with basis=reasoning and the notes section are advisory: decide yourself whether to act; they never trigger a fix round.",
	"Items the digest marks as downgraded, salvaged, or listed under 'repair radius' are leads only: the reviewer could not fully verify them (or the fix wandered off the list). They never enter the fix round; act on them only if you can verify the problem yourself.",
	"Before running AuditSpec, locate the tests that describe the feature (grep tests/ test/ __tests__/ spec/ around the feature) and run them. Fix every failure in the source code - never by editing a test file to make it pass. The reviewer re-runs these tests and every failure it reports comes back as a fix round.",
];

export const GATE_NUDGE_TEMPLATE = (files: number, baseRef: string, headSha: string): string =>
	`This session has ${files} changed file(s) that have not been reviewed (base ${baseRef.slice(0, 8)}, head ${headSha.slice(0, 8)}). Before reporting completion, consider running AuditSpec - an independent second look at the request against the change. Not required; it is a review pass, not a gate.`;

/** 软截止(收口档,约 2/3 时钟):完成在跑的探针、禁开新探针,开始写报告 —— 不立即要求提交。
 *  不再有"义务提交档",收口档文案去掉"稍后有单独提交令"的悬空承诺
 *  (第二道触发是轮数催办,见 SUBMIT_STEER_AT_TURNS)。 */
export function buildSoftDeadlineSteer(remainingSeconds: number): string {
	return `[harness] Wrap-up phase: about ${remainingSeconds}s of wall-clock budget remain.

Finish the tool call in flight and open no new probes or test runs; start writing the report from what you already have. Anything you cannot settle by then goes to not_checked with a one-line reason - that is a legitimate outcome, not a failure.`;
}

/** 轮数催办(MAX_TURNS-6,义务措辞):不打断进行中的工具,在下一次模型调用前注入。 */
export function buildSubmitNowSteer(): string {
	return `[harness] Turn budget check: you are close to this run's turn limit, and when it is reached nothing you have written is returned.

Call SubmitReport now with whatever is settled - unfinished checks go to not_checked with one-line reasons; open nothing new. A partial report is worth far more than a stopped run.`;
}

/** 修复面边界(classify.isFixRoundTrigger 单一谓词):只有  × authority/witness
 *  才进修复清单,reasoning 项永不出现(即使未来 priority 被改坏,这层过滤也兜住合同)。
 *  buildReworkText 与 buildReworkBudgetExhaustedText 共用。 */
function hotFindings(findings: readonly AuditFinding[]) {
	return findings.filter(isFixRoundTrigger);
}

/** 修复清单文案:只列要修的,明确"没依据的别动"。 */
export function buildReworkText(findings: readonly AuditFinding[]): string {
	const hot = hotFindings(findings);
	const list = hot
		.slice(0, 6)
		.map((finding) => {
			const evidence =
				finding.basis === "witness"
					? " [repro]"
					: finding.evidence.ref
						? ` [authority: ${finding.evidence.ref}]`
						: " [request text]";
			const when = finding.trigger ? ` (when: ${truncate(finding.trigger, 90)})` : "";
			const place = finding.path ? `${finding.path}:${finding.line} ` : "";
			return `- [${finding.priority}] ${finding.class} ${place}- ${finding.title}${evidence}${when}`;
		})
		.join("\n");
	return [
		`The review found ${hot.length} item(s) with a citation or a reproducer. Fix only these:`,
		list,
		"",
		"Not in this list: checks with no evidence (advisory) and the notes section - leave those alone.",
		"Re-run AuditSpec after fixing (this is the only automatic fix round).",
	].join("\n");
}

/** rework 预算用尽的明示主 agent(每 user run 一次;替代"cap 用尽仅 telemetry 留痕"的静默抑制 —
 *  静默时主 agent 只看到 findings,继续修/继续审,形成循环放大器)。
 *  剩余 findings 让主 agent 自行验证后修;明确本任务不再自动派发。 */
export function buildReworkBudgetExhaustedText(findings: readonly AuditFinding[]): string {
	const hot = hotFindings(findings);
	const list = hot
		.slice(0, 6)
		.map((finding) => {
			const when = finding.trigger ? ` (when: ${truncate(finding.trigger, 90)})` : "";
			const place = finding.path ? `${finding.path}:${finding.line} ` : "";
			return `- [${finding.priority}] ${finding.class} ${place}- ${finding.title}${when}`;
		})
		.join("\n");
	return [
		"The fix-round budget for this round of work is used up; AuditSpec will not run automatically again before your next user message (which resets both the dispatch and fix-round budgets).",
		hot.length > 0
			? `Remaining P0/P1 items - verify each yourself using the citations/repro in the review report above, fix, and deliver:\n${list}`
			: "",
		"Do not run AuditSpec again for this round of work unless the user asks for a re-check; further rounds spend the clock without new evidence.",
	]
		.filter(Boolean)
		.join("\n");
}

export function truncateForMainAgent(text: string): string {
	if (text.length <= RESULT_TEXT_CAP) return text;
	return `${text.slice(0, RESULT_TEXT_CAP)}\n\n[Output truncated: ${text.length - RESULT_TEXT_CAP} chars omitted.]`;
}
