/** verification-v2 —— 独立复核(提示词驱动,当前唯一的验证策略插件)。
 *
 * 定位:给 agent **多一次自我校验的机会**,不是闸门。分工:
 * - harness 只做两件事:交材料(请求原文 + 改动集 + base ref)与校验产出(quote 逐字、引用出 diff、形状上限);
 * - 模型自己读题、自己列检查项、自己跑命令、自己报"没查什么";
 * - 判决权在 harness:priority 与 action 由 status/basis 算,没有 PASS。
 *
 * 自闭环:不 import subagent/*;不装载时零影响。
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { uuidv7 } from "@earendil-works/pi-agent-core";
import {
	type AgentSession,
	type AgentSessionEvent,
	type ExtensionAPI,
	type ExtensionContext,
	logExtensionTelemetry,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	type AuditMaterials,
	type ChangeSet,
	collectChangeSet,
	headSha,
	isGitRepo,
	isWorkspaceSnapshot,
	NOT_A_GIT_REPO_ERROR,
	packDigest,
	resolveBaseRef,
	WORKSPACE_SNAPSHOT_BASE_REF,
} from "./change-set.ts";
import { type ClassifyResult, classifyReport, computeRepairRadiusWarning } from "./classify.ts";
import {
	AUDIT_BUDGET_MS,
	DEEP_REVIEW,
	envFlagEnabled,
	HARD_TIMEOUT_MS,
	LOG_PREFIX,
	MAX_CONCURRENT,
	MAX_REGISTRY_ENTRIES,
	MAX_TURNS,
	MIN_CHANGED_FILES,
	PARTIAL_EXCERPT_CHARS,
	REPAIR_ATTEMPTS,
	REPORT_DIR_NAME,
	RERUN_ALIGNED_WITNESS,
	RESULT_TEXT_CAP,
	REWORK_CAP,
	SOFT_TIMEOUT_RATIO,
	SUBMIT_STEER_AT_TURNS,
} from "./constants.ts";
import { buildTaskMaterial, type TaskMaterial } from "./intent.ts";
import { captureMutationSnapshot, detectMutation, type MutationResult } from "./mutation.ts";
import {
	AUDIT_SPEC_DESCRIPTION,
	AUDITOR_SYSTEM_PROMPT,
	buildReworkBudgetExhaustedText,
	buildReworkText,
	buildSoftDeadlineSteer,
	buildSubmitNowSteer,
	GATE_NUDGE_TEMPLATE,
	MAIN_AGENT_CONTRACT,
	renderPack,
	SNAPSHOT_MODE_ADDENDUM,
	truncateForMainAgent,
} from "./prompt.ts";
import { renderAuditCall, renderAuditResult, renderDigest } from "./render.ts";
import type { AuditReport } from "./schema.ts";
import { createAuditSession, enterChildCreation, exitChildCreation } from "./session.ts";
import { createSubmitReportTool, type SubmitState } from "./submit-tool.ts";
import { type AuditContext, formatViolations, type Violation, validateReport } from "./validate.ts";
import {
	buildWorkspaceSnapshot,
	captureWorkspaceManifest,
	MAX_MANIFEST_ENTRIES,
	type WorkspaceBaseline,
	type WorkspaceManifestResult,
} from "./workspace.ts";

const TASK_PARAMS = Type.Object({
	description: Type.String({ description: "A short 3-5 word label for this review." }),
	base_ref: Type.Optional(
		Type.String({
			description:
				"Base ref to review against (defaults to the session anchor recorded at session start, then $LINGCODE_VERIFY2_BASE).",
		}),
	),
});

interface AuditTaskRecord {
	id: string;
	status: "running" | "completed" | "failed" | "killed";
	startedAt: number;
	baseRef: string;
	headSha: string;
	action?: ClassifyResult["action"];
	findingCount: number;
	durationMs?: number;
}

interface AuditDetails {
	digest: string;
	result?: ClassifyResult;
	report?: AuditReport;
	packDigest?: string;
	files: number;
	violations: Violation[];
	mutation?: MutationResult;
	blockedReason?: string;
	packFile?: string;
}

function gitReadAtBase(cwd: string, baseRef: string, file: string): string | undefined {
	try {
		return execFileSync("git", ["show", `${baseRef}:${file}`], {
			cwd,
			encoding: "utf-8",
			stdio: ["ignore", "pipe", "ignore"],
		}).toString();
	} catch {
		return undefined;
	}
}

function readFromDisk(cwd: string, file: string): string | undefined {
	try {
		return fs.readFileSync(path.resolve(cwd, file), "utf-8");
	} catch {
		return undefined;
	}
}

function contentText(message: { content?: unknown }): string {
	if (!Array.isArray(message.content)) return "";
	return message.content
		.filter((block: { type?: string; text?: string }) => block?.type === "text")
		.map((block: { text?: string }) => block.text ?? "")
		.join("");
}

function endsWithQuestion(text: string): boolean {
	const lastLine = text.trimEnd().split("\n").at(-1)?.trim() ?? "";
	return /[?？]$/.test(lastLine.replace(/[*_`~"'”’)\]]+$/g, ""));
}

export default function (pi: ExtensionAPI) {
	/** 会话锚点:session_start 时记录的 HEAD sha(baseRef 兜底,committed / uncommitted 通吃)。 */
	let sessionAnchor: string | undefined;
	/** 每个 head 只提示一次;已审过的 head 不重复提示。 */
	const promptedHeads = new Set<string>();
	const auditedHeads = new Set<string>();
	/** 审计跑过但没拿到可用结论(超时/abort/无报告/mutation)的身份:再 nudge 只会把主 agent
	 *  送回一次刚失败的调用(审计超时后 nudge 又触发了同样的调用)。
	 *  身份口径与 auditedHeads 一致(重跑后 head/指纹变了即失效),生命周期也一样:只在
	 *  session_start 清空(before_agent_start 只重置 per-run 计数,不动这些 head 集合)。 */
	const failedAuditHeads = new Set<string>();
	/** 记一个身份为"试过但没结论"。dispatch 身份与收尾时的活身份可能不同(reviewer 用 Bash 提交
	 *  移动了 HEAD),所以当前 head 一并记上,否则 turn_end 的活读比对失配 → 又送回去一次。 */
	const markAuditUnusable = (identity: string | undefined, cwd: string): void => {
		if (identity) failedAuditHeads.add(identity);
		const live = headSha(cwd);
		if (live) failedAuditHeads.add(live);
	};
	const tasks = new Map<string, AuditTaskRecord>();
	let reworkRounds = 0;
	let suppressNotifications = false;
	/** 本 user run 已派发的审计序号(仅 telemetry 用,不再做止损判据)。 */
	let auditDispatches = 0;
	// 任务级审计预算(改为总墙钟):同一 user run 内审计累计时长烧满 AUDIT_BUDGET_MS
	// 后快速返回最近一次 digest,不再起子会话。次数 cap 会连"修复后的新 head"一起挡,
	// 总墙钟预算只判断"还烧不烧得起",对 head 一视同仁。
	let auditSpentMs = 0;
	let lastAuditDigest = "";
	// rework 预算用尽的明示 followUp 每 user run 只发一次(与 reworkRounds 同生命周期)。
	let reworkExhaustedNotified = false;
	// 连续创建失败止损:创建成功才烧配额,持续的 createAuditSession
	// 失败(目录不可写/auth 损坏)在本 round 内不再有界 —— 每次烧主 agent 一轮 + 同步 git 子进程。
	// 连续 CREATE_FAIL_FAST_RETURN 次即本轮快返回;成功一次即清零。
	const CREATE_FAIL_FAST_RETURN = 3;
	let auditCreateFailures = 0;
	// 每会话自动 gate nudge ≤1 次:按 head 计数会让同一会话被反复 nudge,每次前台审计 ~25min 纯烧;
	// rework 验证轮不计入 —— 那是修复文案要求主 agent 再调 AuditSpec,不是 nudge。
	let nudgeUsed = false;
	//  修复半径:rework 时的 fix 清单 path 集合 + 当轮改动集;下一次派发对比,超出即告警一次。
	let repairScope: { fixPaths: string[]; prevFiles: string[] } | undefined;
	// 非 git 工作区的基线 manifest(session_start 拍,跨 user run 存活 ——"任务开始时状态"语义
	// 与 git 路径的 sessionAnchor 同源)。git 会话显式置 undefined,防上一个非 git 会话的陈旧快照串场。
	let snapshotBaseline: WorkspaceBaseline | undefined;
	// 本会话 session_start 观察到的 git 域形态:true/false=已知;undefined=未见
	// session_start(插件中途装载,晚拍基线的合法场景)。git 起始的会话中途丢 .git 时,晚捕
	// 基线会把全部工作折进基线 → "0 changed" 假阳性负面放行,须显式拒审而不是降级扫描。
	let sessionStartedInGit: boolean | undefined;
	// snapshot 门截断密封:manifest 截断的树整场不可 scope,结论不会因重扫改变 ——
	// 首次观察到 truncated 后密封,后续文本收尾轮不再全树重扫(>50k 工作区的整场雪崩点)。
	let snapshotTruncatedSealed = false;
	/** 基线捕获的单一实现(ensure 与 session_start 的双份三件套收编;telemetry 统一含 cwd)。 */
	const captureBaseline = (cwd: string, opts: { late: boolean }): WorkspaceBaseline => {
		const captured = captureWorkspaceManifest(cwd);
		snapshotBaseline = { manifest: captured.manifest, truncated: captured.truncated };
		logExtensionTelemetry(
			`${LOG_PREFIX} snapshot baseline captured${opts.late ? " late" : ""} (entries=${captured.entries}${captured.truncated ? ", truncated" : ""} cwd=${cwd})`,
		);
		return snapshotBaseline;
	};
	/** 非 git 工作区取基线:缺失时现场补拍 + telemetry 留痕(晚拍基线会把此前的工作折进基线,
	 *  首次 audit 会看到空差集 —— 这是诚实降级,能拿到的事实只有"现在这一刻的树")。 */
	const ensureSnapshotBaseline = (cwd: string): WorkspaceBaseline =>
		snapshotBaseline ?? captureBaseline(cwd, { late: true });

	pi.on("session_start", (_event, ctx: ExtensionContext) => {
		sessionAnchor = headSha(ctx.cwd) ?? sessionAnchor;
		sessionStartedInGit = isGitRepo(ctx.cwd);
		snapshotTruncatedSealed = false;
		if (sessionStartedInGit) {
			snapshotBaseline = undefined;
		} else if (envFlagEnabled("LINGCODE_VERIFICATION_V2", true)) {
			captureBaseline(ctx.cwd, { late: false });
		} else {
			// 运行时开关关闭:execute/turn_end 都先查开关,基线必不被消费 —— eager 全树 walk
			// 纯白付;开关中途打开时由 ensureSnapshotBaseline 惰性补。
			snapshotBaseline = undefined;
		}
		promptedHeads.clear();
		auditedHeads.clear();
		failedAuditHeads.clear();
		reworkRounds = 0;
		auditDispatches = 0;
		auditSpentMs = 0;
		lastAuditDigest = "";
		reworkExhaustedNotified = false;
		auditCreateFailures = 0;
		nudgeUsed = false;
		repairScope = undefined;
		suppressNotifications = false;
		logExtensionTelemetry(
			`${LOG_PREFIX} session anchor base=${sessionAnchor?.slice(0, 8) ?? "(none)"} cwd=${ctx.cwd}`,
		);
	});

	pi.on("session_shutdown", () => {
		suppressNotifications = true;
		for (const task of tasks.values()) {
			if (task.status === "running") task.status = "killed";
		}
	});

	// 每个 user run(prompt() 路径)重置修复轮预算;followUp/continue 不触发本事件,
	// 故一轮"审计→续灌修复"闭环内 cap 仍累计(rework 不会自我解禁)。
	// 审计总预算同样按 user run 计:一个任务消息=一份审计墙钟预算。
	pi.on("before_agent_start", () => {
		reworkRounds = 0;
		auditDispatches = 0;
		auditSpentMs = 0;
		// lastAuditDigest 属 per-run 状态:不重置会跨轮把旧 head 的 digest 当本轮
		// 派发压制的"最近摘要"呈现,无新鲜度标记。
		lastAuditDigest = "";
		reworkExhaustedNotified = false;
		auditCreateFailures = 0;
	});

	const writeArtifact = (taskId: string, payload: unknown): string | undefined => {
		try {
			const dir = path.join(os.tmpdir(), REPORT_DIR_NAME, taskId);
			fs.mkdirSync(dir, { recursive: true });
			const file = path.join(dir, "report.json");
			fs.writeFileSync(file, JSON.stringify(payload, null, 2), "utf-8");
			return file;
		} catch {
			return undefined;
		}
	};

	pi.registerTool<typeof TASK_PARAMS, AuditDetails>({
		name: "AuditSpec",
		label: "Independent review",
		description: AUDIT_SPEC_DESCRIPTION,
		promptGuidelines: MAIN_AGENT_CONTRACT,
		parameters: TASK_PARAMS,
		// model-only: 可直调、不可被脚本调。它是长任务(单次直调常在数分钟量级),经 codemode 调进
		// 较小的脚本预算必然被杀且结果丢失。声明照旧发给模型。
		exposure: "model-only",
		// pi 批内 tool 默认并行(agent-loop 以 executionMode 分流);派发计数在
		// createAuditSession 之后 —— 同批两个 AuditSpec 都读 pre-increment 值即越过 cap。
		// 审计语义本该串行(前台跑、共享 tasks registry),声明 sequential 同时修掉批内越限。
		executionMode: "sequential",

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const startedAt = Date.now();
			const taskId = `audit-${uuidv7()}`;

			if (!envFlagEnabled("LINGCODE_VERIFICATION_V2", true)) {
				const message = "verification-v2 is disabled by LINGCODE_VERIFICATION_V2=off.";
				return {
					content: [{ type: "text" as const, text: message }],
					details: { digest: message, files: 0, violations: [] },
				};
			}
			const running = Array.from(tasks.values()).filter((task) => task.status === "running");
			if (running.length >= MAX_CONCURRENT) {
				const message = `Too many reviews are already running (${running.length}/${MAX_CONCURRENT}). Wait for one to finish and call AuditSpec again.`;
				return {
					content: [{ type: "text" as const, text: message }],
					details: { digest: message, files: 0, violations: [] },
					isError: true,
				};
			}
			// 连续创建失败止损:createAuditSession 持续失败时每次都烧主 agent 一轮,
			// >=CREATE_FAIL_FAST_RETURN 后本轮直接快返回 —— 与下行 cap 压制同形状(blocked result)。
			if (auditCreateFailures >= CREATE_FAIL_FAST_RETURN) {
				const message = `AuditSpec is unavailable in this environment: creating the reviewer session failed ${auditCreateFailures} consecutive times this round. Do not call it again before your next user message; treat any earlier review results as leads.`;
				// 环境不可用的快返回同样记身份:下一条消息之前的收尾 nudge 只会再撞一次同样的门。
				markAuditUnusable(undefined, ctx.cwd);
				logExtensionTelemetry(
					`${LOG_PREFIX} ${taskId} dispatch suppressed: ${auditCreateFailures} consecutive create failures`,
				);
				const unavailableResult = classifyReport({
					blockedReason: `reviewer session creation failed ${auditCreateFailures} consecutive times (environment unavailable)`,
				});
				return {
					content: [{ type: "text" as const, text: message }],
					details: { digest: message, files: 0, violations: [], result: unavailableResult },
					isError: true,
				};
			}
			// 任务级审计总预算(取代次数 cap):本 user run 的审计墙钟烧满 → 快速返回最近 digest,
			// 不再起子会话。旧次数 cap 会连"修复后的新 head"一起挡;
			// 墙钟预算只判断还烧不烧得起,同 head 复读与"改了就再审"循环都同样被它夹住。
			if (auditSpentMs >= AUDIT_BUDGET_MS) {
				const spent = Math.round(auditSpentMs / 1000);
				const budget = Math.round(AUDIT_BUDGET_MS / 1000);
				const message = truncateForMainAgent(
					[
						`This round of work already spent its review budget (${spent}s of audit time, budget ${budget}s); the budget resets at your next user message.`,
						"AuditSpec will not run again for this round: treat the summary below as leads — verify them yourself, fix, and deliver.",
						lastAuditDigest ? `\n\nLast review digest (no new audit):\n${lastAuditDigest}` : "",
					]
						.filter(Boolean)
						.join(" "),
				);
				// 诊断字段 head=:压制点究竟落在"同一 head 复读"还是"修复后的新 head"(预算制下本不该再挡
				// 新树,若仍出现说明预算偏紧);压制路径没有 changeSet,单独取一次 HEAD(与 dispatched 行对账)。
				const budgetHead = headSha(ctx.cwd);
				// 预算耗尽的快返回同样是一次"试过但没有结论":不记身份的话,收尾 nudge 会把主 agent
				// 送回一次注定被同一条预算挡下的调用。
				markAuditUnusable(undefined, ctx.cwd);
				logExtensionTelemetry(
					`${LOG_PREFIX} ${taskId} dispatch suppressed reason=budget spent=${spent}s budget=${budget}s head=${budgetHead?.slice(0, 8) ?? "?"}`,
				);
				// 压制态必须携带 result —— renderAuditResult 的 `result?.action ?? "clear"` 回退
				// 会把"预算耗尽不再运行"渲染成绿 ✓ + clear,与正常路径(✗/!)不一致。复用纯函数造 blocked 形。
				const budgetResult = classifyReport({
					blockedReason: `review time budget exhausted (${spent}s spent this round, budget ${budget}s)`,
				});
				return {
					content: [{ type: "text" as const, text: message }],
					details: { digest: message, files: 0, violations: [], result: budgetResult },
				};
			}

			// 1. 材料:base ref + 改动集 + 请求原文(git)/ 基线 manifest 差集(非 git,请求原文 + 产物 witness 降级)
			const resolution = resolveBaseRef(ctx.cwd, {
				...(params.base_ref ? { explicit: params.base_ref } : {}),
				...(sessionAnchor ? { sessionAnchor } : {}),
			});
			const snapshotMode = resolution.error === NOT_A_GIT_REPO_ERROR;
			if (snapshotMode && params.base_ref?.trim()) {
				// git 语义(对照某个 ref)在无 git 的工作区无从谈起:warning 后忽略,不改走"对着它猜"。
				logExtensionTelemetry(
					`${LOG_PREFIX} ${taskId} base_ref explicitly passed in workspace snapshot mode; ignored`,
				);
			}
			let materials: AuditMaterials;
			let currentManifest: WorkspaceManifestResult | undefined;
			if (snapshotMode) {
				if (sessionStartedInGit === true) {
					// session 起于 git 域、之后 .git 被删 —— 此时晚捕基线=把本会话全部工作
					// 折进基线,diff 必空,"Nothing to review / 0 changed" 的假阴性比拒审更危险
					// (模型会据此交付未审产物)。恢复显式拒审口径;未见 session_start 的场景(插件
					// 中途装载/起竞态)保留晚捕的诚实降级。
					const message =
						"Cannot review: this directory stopped being a git repository after the session started (was .git removed?). The fallback workspace snapshot would baseline the tree as it is *now*, hiding all of this session's changes. Restart the session to re-baseline.";
					logExtensionTelemetry(`${LOG_PREFIX} ${taskId} blocked: git repo removed mid-session`);
					return {
						content: [{ type: "text" as const, text: message }],
						details: { digest: message, files: 0, violations: [] },
						isError: true,
					};
				}
				const baseline = ensureSnapshotBaseline(ctx.cwd);
				const current = captureWorkspaceManifest(ctx.cwd);
				currentManifest = current;
				materials = buildWorkspaceSnapshot(baseline, current);
				// 截断的 manifest 是不完备的树:拿它做差集会产幽灵 removed/added,还可能推过 MIN 闸
				// ——宁可不猜:如实报"界定不了"而不是交一份不完备的"改动集"。
				if (materials.truncated) {
					const message = `Cannot review: the workspace snapshot manifest was truncated (more than ${MAX_MANIFEST_ENTRIES} files); the change set cannot be scoped reliably in this workspace.`;
					logExtensionTelemetry(`${LOG_PREFIX} ${taskId} blocked: snapshot manifest truncated`);
					return {
						content: [{ type: "text" as const, text: message }],
						details: { digest: message, files: 0, violations: [] },
					};
				}
				if (materials.files.length < MIN_CHANGED_FILES) {
					const message = `Nothing to review since the session started: the workspace snapshot shows ${materials.files.length} changed file(s) (minimum ${MIN_CHANGED_FILES}).`;
					// 不记 auditedHeads:没审任何东西。否则之后的新改动永远不再触发 gate。
					logExtensionTelemetry(`${LOG_PREFIX} ${taskId} skipped: no changed files (snapshot mode)`);
					return {
						content: [{ type: "text" as const, text: message }],
						details: { digest: message, files: 0, violations: [] },
					};
				}
			} else {
				if (!resolution.baseRef) {
					const message = `Cannot review: ${resolution.error ?? "base ref unavailable"}. Pass base_ref explicitly, or keep a resolvable ref.`;
					logExtensionTelemetry(`${LOG_PREFIX} ${taskId} blocked: ${resolution.error ?? "no base ref"}`);
					return {
						content: [{ type: "text" as const, text: message }],
						details: { digest: message, files: 0, violations: [] },
					};
				}
				try {
					materials = collectChangeSet(ctx.cwd, resolution.baseRef);
				} catch (error) {
					const message = `Cannot review: failed to read the change set (${error instanceof Error ? error.message : String(error)}).`;
					return {
						content: [{ type: "text" as const, text: message }],
						details: { digest: message, files: 0, violations: [] },
					};
				}
				if (materials.files.length < MIN_CHANGED_FILES) {
					const message = `Nothing to review between ${materials.baseRef.slice(0, 8)} and ${materials.headSha.slice(0, 8)}: no changed files.`;
					// 不记 auditedHeads:没审任何东西。否则之后同一 HEAD 上的未提交改动永远不再触发 gate。
					logExtensionTelemetry(`${LOG_PREFIX} ${taskId} skipped: no changed files`);
					return {
						content: [{ type: "text" as const, text: message }],
						details: { digest: message, files: 0, violations: [] },
					};
				}
			}
			// 身份物:snapshot 模式用 token/指纹顶替 baseRef/headSha(run 三元组回显、已审去重、
			// RunStore 缓存键、digest 首行 —— 下游全部用这两把 token,不再各自触碰材料字段)。
			const contextBaseRef = isWorkspaceSnapshot(materials) ? WORKSPACE_SNAPSHOT_BASE_REF : materials.baseRef;
			const contextHead = isWorkspaceSnapshot(materials) ? materials.workspaceDigest : materials.headSha;
			// :上一轮 rework 之后的第一批新改动若跑出 fix 清单半径 → 告警一次(随 digest 带给主 agent)。
			const repairRadius = repairScope
				? computeRepairRadiusWarning({ ...repairScope, currentFiles: materials.files })
				: [];
			repairScope = undefined;
			let entries: readonly import("@earendil-works/pi-coding-agent").SessionEntry[] = [];
			try {
				entries = ctx.sessionManager.getBranch();
			} catch {
				entries = [];
			}
			const task: TaskMaterial = buildTaskMaterial(entries);
			const digest = packDigest(task.fullText, materials);
			const packText = renderPack({ digest, task, materials });
			const auditContext: AuditContext = {
				cwd: ctx.cwd,
				baseRef: contextBaseRef,
				headSha: contextHead,
				packDigest: digest,
				changedFiles: materials.files,
				taskText: task.fullText,
				// snapshot 模式没有 base 版本可读:pre-image 引用(`git show <base>:<path>`)一律
				// 读不到 → validate 层按 CITATION_UNREADABLE 降级为 advisory,与提示词的降级说法一致。
				readAtBase: snapshotMode ? () => undefined : (file) => gitReadAtBase(ctx.cwd, contextBaseRef, file),
				readFromDisk: (file) => readFromDisk(ctx.cwd, file),
			};

			const submitState: SubmitState = {
				attempts: 0,
				violations: [],
				witnessChecked: 0,
				targetedChecked: 0,
				downgraded: 0,
				rerunMs: 0,
				salvagedAccept: false,
			};
			const submitTool = createSubmitReportTool({
				cwd: ctx.cwd,
				headSha: contextHead,
				state: submitState,
				maxAttempts: REPAIR_ATTEMPTS,
				// DEEP_REVIEW:trigger 强校验随单开关;检查在 witness 复跑降级之后执行。
				requireTrigger: DEEP_REVIEW,
				validate: (report) => validateReport(report, auditContext),
			});

			// 非 git 工作区:直接复用 :368 刚拍的 current manifest 作 pre(两捕获间是同一
			// 同步窗口、树字节相同,重拍=纯浪费的一次全树 walk + 一次多余 git 探测);git 模式保持
			// porcelain/HEAD 双轨。噪声名单在 workspace.ts,snapshot 追加名录一并生效。
			const preSnapshot = currentManifest
				? { mode: "snapshot" as const, cwd: ctx.cwd, manifest: currentManifest.manifest }
				: captureMutationSnapshot(ctx.cwd);
			const parentSessionFile = ctx.sessionManager?.getSessionFile?.();
			const record: AuditTaskRecord = {
				id: taskId,
				status: "running",
				startedAt,
				baseRef: contextBaseRef,
				headSha: contextHead,
				findingCount: 0,
			};
			tasks.set(taskId, record);
			if (tasks.size > MAX_REGISTRY_ENTRIES) {
				const terminal = Array.from(tasks.values())
					.filter((item) => item.status !== "running")
					.sort((a, b) => a.startedAt - b.startedAt);
				for (const item of terminal) {
					if (tasks.size <= MAX_REGISTRY_ENTRIES) break;
					tasks.delete(item.id);
				}
			}

			// 2. 子会话(Read/Bash/SubmitReport;无 Write/Edit)。snapshot 模式在正文后追加
			// 条件段(砍 git show 权威档,见 prompt.SNAPSHOT_MODE_ADDENDUM);git 模式正文一字不动。
			let session: AgentSession;
			enterChildCreation();
			try {
				session = await createAuditSession({
					cwd: ctx.cwd,
					systemPrompt: snapshotMode ? `${AUDITOR_SYSTEM_PROMPT}${SNAPSHOT_MODE_ADDENDUM}` : AUDITOR_SYSTEM_PROMPT,
					model: ctx.model,
					thinkingLevel: ctx.thinkingLevel,
					customTools: [submitTool],
					maxTurns: MAX_TURNS,
					...(parentSessionFile ? { parentSessionFile, childSessionId: taskId } : {}),
				});
			} catch (error) {
				const message = `Failed to create the reviewer session: ${error instanceof Error ? error.message : String(error)}`;
				record.status = "failed";
				auditCreateFailures++;
				// 同一身份上刚失败过(环境不可用):再 nudge 会把主 agent 送回一次注定失败的调用,
				// 与 createFailures 快速返回的"下条消息前别再调"自相矛盾。
				markAuditUnusable(contextHead, ctx.cwd);
				return {
					content: [{ type: "text" as const, text: message }],
					details: { digest: message, files: materials.files.length, violations: [] },
					isError: true,
				};
			} finally {
				exitChildCreation();
			}
			// 审计总预算只在会话创建成功后才烧:createAuditSession 即时失败(session 目录不可写/
			// auth 损坏)不消耗墙钟;连续失败由 auditCreateFailures 单独止损。
			auditCreateFailures = 0;
			auditDispatches = auditDispatches + 1;
			const dispatchIdx = auditDispatches;
			// 本批开始前已烧的墙钟(预算制的判据来源;本次时长在审计结束后累加)。
			const spentBeforeMs = auditSpentMs;

			logExtensionTelemetry(
				`${LOG_PREFIX} ${taskId} dispatched${snapshotMode ? " mode=snapshot" : ""} deepReview=${DEEP_REVIEW} dispatchIdx=${dispatchIdx} spentBefore=${Math.round(spentBeforeMs / 1000)}s budget=${Math.round(AUDIT_BUDGET_MS / 1000)}s files=${materials.files.length} base=${contextBaseRef.slice(0, 8)} head=${contextHead.slice(0, 8)} task=${task.fullText.length} chars`,
			);

			// 3. 前台跑 + 硬超时 + 软截止
			let lastText = "";
			let submitSteerSent = false;
			let turnCapHit = false;
			const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
				if (event.type !== "message_end" || event.message.role !== "assistant") return;
				for (const part of event.message.content) {
					if (part.type === "text" && part.text.trim()) lastText = part.text;
				}
				// 轮数预算由 harness 自己兜底:core 的 shouldStopAfterTurn 计的是"本次 loop 调用"的
				// newMessages,与 session 级 assistantMessages 不一致,不能指望它。
				const turns = session.getSessionStats().assistantMessages;
				if (!submitSteerSent && turns >= SUBMIT_STEER_AT_TURNS) {
					submitSteerSent = true;
					void session.steer(buildSubmitNowSteer());
					logExtensionTelemetry(`${LOG_PREFIX} ${taskId} submit steer sent at turn ${turns}/${MAX_TURNS}`);
				} else if (turns >= MAX_TURNS && !submitState.report) {
					turnCapHit = true;
					logExtensionTelemetry(`${LOG_PREFIX} ${taskId} turn cap reached (${turns}/${MAX_TURNS}), aborting`);
					void session.abort();
				}
				onUpdate?.({
					content: [{ type: "text" as const, text: lastText.slice(0, 4000) || "(reviewing...)" }],
					details: { digest: lastText.slice(0, 4000), files: materials.files.length, violations: [] },
				});
			});
			// 单次审计预算:硬限兜底 + 收口档(2/3 处提醒收口);防零提交由轮数催办
			// (SUBMIT_STEER_AT_TURNS)+ 硬限兜底承担。每次派发恒全额,墙钟止损由任务级总预算承担。
			const effHardMs = HARD_TIMEOUT_MS;
			const effSoftMs = SOFT_TIMEOUT_RATIO > 0 ? Math.floor(effHardMs * SOFT_TIMEOUT_RATIO) : undefined;
			let timedOut = false;
			const hardTimer = setTimeout(() => {
				timedOut = true;
				void session.abort();
			}, effHardMs);
			const softTimer =
				effSoftMs === undefined
					? undefined
					: setTimeout(() => {
							void session.steer(buildSoftDeadlineSteer(Math.round((effHardMs - effSoftMs) / 1000)));
							logExtensionTelemetry(
								`${LOG_PREFIX} ${taskId} soft deadline steer sent (${Math.round((effHardMs - effSoftMs) / 1000)}s left)`,
							);
						}, effSoftMs);
			const abortListener = (): void => {
				void session.abort();
			};
			if (signal) {
				if (signal.aborted) abortListener();
				else signal.addEventListener("abort", abortListener, { once: true });
			}
			let promptError: unknown;
			try {
				await session.prompt(packText, { expandPromptTemplates: false });
			} catch (error) {
				promptError = error;
			} finally {
				clearTimeout(hardTimer);
				if (softTimer) clearTimeout(softTimer);
				unsubscribe();
				signal?.removeEventListener("abort", abortListener);
			}

			// 4. mutation + 裁决
			const mutation = detectMutation(preSnapshot);
			let blockedReason: string | undefined;
			if (mutation.mutated) {
				blockedReason = mutation.headChanged
					? "VERIFIER_MUTATION: the reviewer created a commit (HEAD moved)"
					: `VERIFIER_MUTATION: the reviewer changed the workspace (${[...mutation.changedTracked, ...mutation.addedUntracked, ...mutation.removedUntracked].slice(0, 5).join(", ")})`;
			} else if (!submitState.report) {
				blockedReason = turnCapHit
					? `turn cap reached (${MAX_TURNS}) before a report was submitted — narrow the review, or raise LINGCODE_VERIFY2_MAX_TURNS`
					: timedOut
						? "timed out before a report was submitted"
						: promptError
							? `reviewer failed: ${promptError instanceof Error ? promptError.message : String(promptError)}`
							: submitState.attempts > 0
								? `report rejected ${submitState.attempts} time(s) and never accepted:\n${formatViolations(submitState.violations)}`
								: "no report submitted (the reviewer never called SubmitReport)";
			}

			//  salvage:整个审计没有产出被接受的报告(硬超时/轮数上限/attempts 用尽仍拒),但模型
			// 交过至少一次 SubmitReport → 保底投递。复核是只读的,报告就是本轮登出的证据;救不回来
			// 否则超时/轮数上限时会丢掉整份审计产出。
			// mutation-blocked 除外:复核员改了工作区,其报告里的 witness 证据全部不可信。
			const salvagedReport =
				submitState.report === undefined && !mutation.mutated ? submitState.lastSubmitted : undefined;
			const salvaged = Boolean(salvagedReport) || submitState.salvagedAccept;
			const result = classifyReport({
				...(submitState.report ? { report: submitState.report } : {}),
				...(salvagedReport ? { report: salvagedReport } : {}),
				...(blockedReason ? { blockedReason } : {}),
				...(salvaged ? { salvaged: true } : {}),
			});
			// blocked 时保留半成品:没有任何形态的报告(含 salvage)才靠散文,有报告时它只是补充。
			const partialExcerpt =
				submitState.report === undefined && salvagedReport === undefined && lastText.trim().length > 0
					? lastText.trim().slice(0, PARTIAL_EXCERPT_CHARS)
					: undefined;
			const stats = session.getSessionStats();
			const durationMs = Date.now() - startedAt;
			// 审计总预算累加:超时/被 abort 的审计同样计入(它同样占用了主 agent 的墙钟)。
			auditSpentMs += durationMs;
			const digestText = truncateForMainAgent(
				renderDigest({
					baseRef: contextBaseRef,
					headSha: contextHead,
					// 任何形态被救回的报告都渲染给主 agent
					report: submitState.report ?? salvagedReport,
					result,
					taskId,
					turns: stats.assistantMessages,
					tokens: stats.tokens.total,
					durationMs,
					// 声明口径(counters.witnesses)与 harness 实际复跑数分开显示
					witnessVerified: submitState.witnessChecked,
					...(submitState.downgraded > 0 ? { downgraded: submitState.downgraded } : {}),
					...(repairRadius.length > 0 ? { repairRadius } : {}),
					...(partialExcerpt ? { partialExcerpt } : {}),
				}),
			);
			record.status = result.action === "blocked" ? "failed" : "completed";
			record.action = result.action;
			record.findingCount = result.findings.length;
			record.durationMs = durationMs;
			// 只有真正审出结果(clear/rework)的 head 才算"已审";blocked(超时/无报告/mutation)
			// 烧 head 会让后续真实改动再也得不到 gate 提示。snapshot 模式身份物是 workspace 指纹:
			// 重跑基线差集后树变了指纹就变,重新拿到提示 —— 语义与 git 的"换 head"对齐。
			// 但这些身份也不能再触发 nudge:刚试过且没结论,重试的预期收益低于一次前台墙钟。
			if (record.status === "completed") auditedHeads.add(contextHead);
			else markAuditUnusable(contextHead, ctx.cwd);
			// 派发超限时快速返回给主 agent 的"最近一次审计摘要"来源。
			lastAuditDigest = digestText;
			const packFile = writeArtifact(taskId, {
				taskId,
				baseRef: contextBaseRef,
				headSha: contextHead,
				packDigest: digest,
				// 记录复核配置,便于与 telemetry 对照。
				reviewOptions: { deepReview: DEEP_REVIEW },
				// 键名沿用 git 模式的 changeSet(下游消费者可能读这个键;snapshot
				// 值靠对象内的 mode 字段自描述,不引入双键)。
				changeSet: materials,
				taskText: task.fullText,
				report: submitState.report ?? salvagedReport,
				salvaged,
				partialExcerpt,
				result,
				mutation,
				durationMs,
				turns: stats.assistantMessages,
				tokens: stats.tokens.total,
			});
			logExtensionTelemetry(
				`${LOG_PREFIX} ${taskId} ${result.action} dispatchIdx=${dispatchIdx} checks=${result.counters.checks} findings=${result.findings.length} notes=${result.notes.length} notChecked=${result.counters.notChecked} witnesses=${submitState.witnessChecked} targetedChecked=${submitState.targetedChecked} rerunMs=${submitState.rerunMs} submits=${submitState.attempts} accepted=${submitState.report ? 1 : 0} downgraded=${submitState.downgraded} demoted=${result.demoted} salvaged=${salvaged ? 1 : 0} reportBytes=${result.counters.reportBytes} repairRadius=${repairRadius.length} turns=${stats.assistantMessages} duration=${(durationMs / 1000).toFixed(1)}s spentTotal=${Math.round(auditSpentMs / 1000)}s budget=${Math.round(AUDIT_BUDGET_MS / 1000)}s${packFile ? ` artifact=${packFile}` : ""}`,
			);

			// 5. rework:只对 (有引用或复现)续灌一次
			if (result.action === "rework") {
				if (!suppressNotifications && reworkRounds < REWORK_CAP) {
					reworkRounds++;
					// :记录 fix 清单半径与当轮改动集,下一次派发若改出了半径就告警(只告警)。
					repairScope = {
						fixPaths: result.findings
							.filter((f) => f.priority === "P0" || f.priority === "P1")
							.map((f) => f.path)
							.filter(Boolean),
						prevFiles: materials.files,
					};
					pi.sendMessage(
						{
							customType: "auditRework",
							content: [{ type: "text", text: buildReworkText(result.findings) }],
							display: true,
							details: { taskId, action: result.action },
						},
						{ deliverAs: "followUp", triggerTurn: true },
					);
					logExtensionTelemetry(`${LOG_PREFIX} ${taskId} rework requested round=${reworkRounds}/${REWORK_CAP}`);
				} else {
					// cap 用尽时也必须留痕,否则日志里看不出一轮应有的修复被抑制。
					logExtensionTelemetry(
						`${LOG_PREFIX} ${taskId} rework suppressed (rounds=${reworkRounds}/${REWORK_CAP}${suppressNotifications ? ", notifications off" : ""})`,
					);
					// 静默抑制是 rework 循环的放大器(主 agent 只看到 findings,继续修/继续审)。
					// 转明示(每 user run 一次):预算用尽 + 剩余清单自行验证 + 不再自动派发。
					if (!suppressNotifications && !reworkExhaustedNotified) {
						reworkExhaustedNotified = true;
						pi.sendMessage(
							{
								customType: "auditReworkBudget",
								content: [{ type: "text", text: buildReworkBudgetExhaustedText(result.findings) }],
								display: true,
								details: { taskId, action: "rework-suppressed" },
							},
							{ deliverAs: "followUp", triggerTurn: true },
						);
					}
				}
			}

			return {
				content: [{ type: "text" as const, text: digestText.slice(0, RESULT_TEXT_CAP) }],
				details: {
					digest: digestText,
					result,
					...(submitState.report ? { report: submitState.report } : {}),
					packDigest: digest,
					files: materials.files.length,
					violations: submitState.violations,
					mutation,
					...(result.blockedReason ? { blockedReason: result.blockedReason } : {}),
					...(packFile ? { packFile } : {}),
				},
			};
		},

		renderCall(args, theme, _context) {
			return renderAuditCall(args, theme);
		},
		renderResult(result, { expanded }, theme, _context) {
			return renderAuditResult(result, expanded, theme);
		},
	});

	// ---------- gate:轻量提示(每个 head 一次,不阻止完成) ----------
	pi.on("turn_end", (event, ctx: ExtensionContext) => {
		if (!envFlagEnabled("LINGCODE_VERIFICATION_V2_GATE", true)) return;
		if (!envFlagEnabled("LINGCODE_VERIFICATION_V2", true)) return;
		if (Array.from(tasks.values()).some((task) => task.status === "running")) return;
		const message = (event as { message?: { role?: string; stopReason?: string; content?: unknown } }).message;
		if (!message || message.role !== "assistant") return;
		if (message.stopReason === "error" || message.stopReason === "aborted") return;
		if (
			Array.isArray(message.content) &&
			message.content.some((block) => (block as { type?: string })?.type === "toolCall")
		)
			return;
		const text = contentText(message as { content?: unknown });
		if (!text.trim() || endsWithQuestion(text)) return;

		// 全场的唯一 nudge 名额已烧 → 后续收尾轮不再探测(git/snapshot 两分支共用的
		// 最大开销闸:烧掉之前每个文本收尾都有一探,git 侧一棵 rev-parse、snapshot 侧全树 walk)。
		if (nudgeUsed) return;
		// 便宜的先做:一次 rev-parse HEAD。已提示/已审的 head 直接短路,不再跑改动集的 4-5 个
		// git 子进程(主会话每个文本收尾 turn 都同步阻塞事件循环)。
		// head 解析不出 = 非 git 工作区(git 仓 unborn HEAD 走 else-if 之外,保持静默,与降级前一致)。
		const head = headSha(ctx.cwd);
		if (head) {
			if (auditedHeads.has(head) || failedAuditHeads.has(head) || promptedHeads.has(head)) return;
			if (nudgeUsed) return; // 每会话只自动提示一次;之后交给主 agent 合同(按需再调 AuditSpec)
			const resolution = resolveBaseRef(ctx.cwd, { ...(sessionAnchor ? { sessionAnchor } : {}) });
			if (!resolution.baseRef) return;
			let changeSet: ChangeSet;
			try {
				changeSet = collectChangeSet(ctx.cwd, resolution.baseRef);
			} catch {
				return;
			}
			if (changeSet.files.length < MIN_CHANGED_FILES) return;
			// 预算只在"真要发提示"时扣除 —— 空转收尾(无改动/解析失败/无 base)不得
			// 消耗掉全场唯一一次自动 nudge,否则模型先汇报后动工的会话永远收不到复核提示。
			nudgeUsed = true;
			promptedHeads.add(head);
			pi.sendMessage(
				{
					customType: "auditNudge",
					content: [
						{
							type: "text",
							text: GATE_NUDGE_TEMPLATE(changeSet.files.length, changeSet.baseRef, changeSet.headSha),
						},
					],
					display: false,
					details: { files: changeSet.files.length, baseRef: changeSet.baseRef, headSha: changeSet.headSha },
				},
				{ deliverAs: "followUp", triggerTurn: true },
			);
			logExtensionTelemetry(
				`${LOG_PREFIX} gate nudge files=${changeSet.files.length} head=${changeSet.headSha.slice(0, 8)}`,
			);
			return;
		}
		// ---------- snapshot 模式(head 不存在):身份物换成 workspace 指纹。 ----------
		// nudgeUsed 已在前面前置(烧掉即不再扫树);本会话任一 audit 已完成(auditedHeads 非空)
		// 同样跳过:复核已跑过,再提醒是噪声,且没有它每个"审计完成后树冻结"的收尾 turn 都会
		// 全树重扫。
		// 扫描是同步 full walk(条目 cap 兜底),发过一次提示后 nudgeUsed 让后续收尾 turn 不再扫。
		if (sessionStartedInGit === true) return; // git 起始后失 .git,不晚扫(audit 面显式拒审)
		if (!isGitRepo(ctx.cwd)) {
			// 本会话已有审计结论(完成或失败)就跳过:失败审计自己留下的树变动会让逐键比对失配,
			// 而算指纹要先走完整棵树 —— 逐键抑制在这里等于每个收尾轮都重扫一次全树。
			if (auditedHeads.size > 0 || failedAuditHeads.size > 0) return;
			if (snapshotTruncatedSealed) return; // 截断结论不因重扫改变,密封后不再全树重扫
			// 与 execute 同一 materializer(手工重组曾被指出会随 buildWorkspaceSnapshot
			// 的口径演化静默分叉);audit/gate 的截断拒绝、指纹、files 计数从此单点维护。
			const snapshot = buildWorkspaceSnapshot(ensureSnapshotBaseline(ctx.cwd), captureWorkspaceManifest(ctx.cwd));
			if (snapshot.truncated) {
				// 与 execute 同口径:截断的差集当不了门槛判据;密封(truncated 不锁存
				// 会让 >50k 工作区每个收尾轮全树重扫直至会话结束)。
				snapshotTruncatedSealed = true;
				logExtensionTelemetry(`${LOG_PREFIX} gate snapshot truncated; nudge sealed for this session`);
				return;
			}
			const digest = snapshot.workspaceDigest;
			if (promptedHeads.has(digest)) return;
			if (snapshot.files.length < MIN_CHANGED_FILES) return;
			// 空转收尾(无改动)不消耗全场唯一一次自动 nudge。
			nudgeUsed = true;
			promptedHeads.add(digest);
			pi.sendMessage(
				{
					customType: "auditNudge",
					content: [
						{
							type: "text",
							text: GATE_NUDGE_TEMPLATE(snapshot.files.length, WORKSPACE_SNAPSHOT_BASE_REF, digest),
						},
					],
					display: false,
					details: {
						files: snapshot.files.length,
						baseRef: WORKSPACE_SNAPSHOT_BASE_REF,
						headSha: digest,
						mode: "workspace-snapshot",
					},
				},
				{ deliverAs: "followUp", triggerTurn: true },
			);
			logExtensionTelemetry(
				`${LOG_PREFIX} gate nudge mode=snapshot files=${snapshot.files.length} digest=${digest.slice(0, 14)}`,
			);
		}
	});

	// 档位秒数恒为满额(不再按派发序号缩放),loaded 时只打绝对值 + ratio —— 单打绝对秒会与
	// 真实运行档位漂移(按日志排障会读出错误时间线)。此后单次审计恒 full-clock、止损改由
	// 任务级 auditBudget 承担;rerunAligned 供核对该逃生门默认值。
	logExtensionTelemetry(
		`${LOG_PREFIX} loaded (timeout=${HARD_TIMEOUT_MS / 1000}s full-clock softRatio=${SOFT_TIMEOUT_RATIO} rerunAligned=${RERUN_ALIGNED_WITNESS} deepReview=${DEEP_REVIEW} auditBudget=${AUDIT_BUDGET_MS / 1000}s reworkCap=${REWORK_CAP} minFiles=${MIN_CHANGED_FILES})`,
	);
}
