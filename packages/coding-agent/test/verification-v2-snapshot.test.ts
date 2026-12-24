// verification-v2 no-git 降级路径:workspace 快照材料(manifest 采集/差集/指纹)、
// pack/render 的 snapshot 分支、mutation 的 snapshot 分支、插件级早退与 gate nudge。
// git 路径的行为由既有 test/verification-v2-*.test.ts 全量守护(本文件不重复)。
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { packDigest, WORKSPACE_SNAPSHOT_BASE_REF } from "../extensions/lingcode/verification-v2/change-set.ts";
import verificationV2 from "../extensions/lingcode/verification-v2/index.ts";
import type { TaskMaterial } from "../extensions/lingcode/verification-v2/intent.ts";
import { captureMutationSnapshot, detectMutation } from "../extensions/lingcode/verification-v2/mutation.ts";
import { renderPack } from "../extensions/lingcode/verification-v2/prompt.ts";
import type { AuditReport } from "../extensions/lingcode/verification-v2/schema.ts";
import { type AuditContext, validateReport } from "../extensions/lingcode/verification-v2/validate.ts";
import {
	buildWorkspaceSnapshot,
	captureWorkspaceManifest,
	diffManifests,
	type WorkspaceManifest,
	workspaceDigest,
} from "../extensions/lingcode/verification-v2/workspace.ts";

function plainDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "verify2-snapshot-"));
}

function write(dir: string, rel: string, content = "x\n"): void {
	const abs = path.join(dir, rel);
	fs.mkdirSync(path.dirname(abs), { recursive: true });
	fs.writeFileSync(abs, content);
}

/** 不落盘的 manifest 桩(纯函数层测试用),path → [size, mtimeMs]。 */
function stubManifest(entries: Record<string, [number, number]>): WorkspaceManifest {
	const manifest: WorkspaceManifest = new Map();
	for (const [file, [size, mtimeMs]] of Object.entries(entries)) manifest.set(file, { size, mtimeMs });
	return manifest;
}

/** snapshot 材料构造桩:两侧默认不截断。 */
function stubSnapshot(
	baseline: Record<string, [number, number]>,
	current: Record<string, [number, number]>,
	options: { baselineTruncated?: boolean; currentTruncated?: boolean } = {},
) {
	return buildWorkspaceSnapshot(
		{
			manifest: stubManifest(baseline),
			truncated: options.baselineTruncated ?? false,
		},
		{
			manifest: stubManifest(current),
			entries: Object.keys(current).length,
			truncated: options.currentTruncated ?? false,
		},
	);
}

const MATERIALS_TASK: TaskMaterial = {
	opening: "Task: do the thing.",
	amendments: [],
	fullText: "Task: do the thing.",
};

describe("workspace manifest 采集", () => {
	let cwd = "";

	beforeEach(() => {
		cwd = plainDir();
	});

	afterEach(() => {
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it("基名单 + snapshot 追加名单都排除(node_modules/根 dist/__pycache__/.venv/.DS_Store),嵌套 dist 保留", () => {
		write(cwd, "a.ts");
		write(cwd, "src/b.ts");
		write(cwd, "node_modules/pkg/x.js");
		write(cwd, "__pycache__/m.cpython-312.pyc");
		write(cwd, ".pytest_cache/v/cache/lastfailed");
		write(cwd, ".venv/bin/python");
		write(cwd, "sub/.venv/lib.py");
		write(cwd, "dist/out.js"); // 基名单:仅根排除
		write(cwd, "pkg/dist/keep.js"); // 嵌套 dist 不在基名单,保留
		fs.writeFileSync(path.join(cwd, ".DS_Store"), "junk");
		const { manifest, truncated } = captureWorkspaceManifest(cwd);
		expect(truncated).toBe(false);
		expect([...manifest.keys()].sort()).toEqual(["a.ts", "pkg/dist/keep.js", "src/b.ts"]);
	});

	it("差集:新增/删除/size 或 mtime 变化", () => {
		write(cwd, "keep.ts");
		write(cwd, "gone.ts", "old");
		const baseline = captureWorkspaceManifest(cwd).manifest;
		write(cwd, "new.ts");
		fs.rmSync(path.join(cwd, "gone.ts"));
		write(cwd, "keep.ts", "changed content");
		const current = captureWorkspaceManifest(cwd).manifest;
		const diff = diffManifests(baseline, current);
		expect(diff.added).toEqual(["new.ts"]);
		expect(diff.removed).toEqual(["gone.ts"]);
		expect(diff.changed).toEqual(["keep.ts"]);
	});

	it("指纹:相同 manifest 稳定;任何变动(含 touch)换指纹", () => {
		const a = stubManifest({ "a.ts": [10, 1] });
		expect(workspaceDigest(a)).toBe(workspaceDigest(stubManifest({ "a.ts": [10, 1] })));
		expect(workspaceDigest(a)).not.toBe(workspaceDigest(stubManifest({ "a.ts": [10, 2] })));
		expect(workspaceDigest(a)).not.toBe(workspaceDigest(stubManifest({ "b.ts": [10, 1] })));
	});

	it("buildWorkspaceSnapshot:排序并集 + 摘要行 + 指纹", () => {
		const snap = stubSnapshot({ "a.ts": [1, 1], "z.ts": [1, 1] }, { "a.ts": [2, 2], "z.ts": [1, 1], "m.ts": [5, 5] });
		expect(snap.mode).toBe("snapshot");
		expect(snap.files).toEqual(["a.ts", "m.ts"]);
		expect(snap.diffStat).toBe("workspace snapshot: 3 files; changed/new: 2, removed: 0");
		expect(snap.workspaceDigest).toBe(
			workspaceDigest(stubManifest({ "a.ts": [2, 2], "z.ts": [1, 1], "m.ts": [5, 5] })),
		);
	});

	it("空差集 → files 为空(工具与 gate 都据此跳过)", () => {
		expect(stubSnapshot({ "a.ts": [1, 1] }, { "a.ts": [1, 1] }).files).toEqual([]);
	});

	it("截断传播:任一侧 truncated → 材料 truncated(execute 据此拒绝派发)", () => {
		expect(stubSnapshot({ "a.ts": [1, 1] }, { "a.ts": [2, 2] }, { baselineTruncated: true }).truncated).toBe(true);
		expect(stubSnapshot({ "a.ts": [1, 1] }, { "a.ts": [2, 2] }, { currentTruncated: true }).truncated).toBe(true);
		expect(stubSnapshot({ "a.ts": [1, 1] }, { "a.ts": [2, 2] }).truncated).toBe(false);
	});

	it("截断边界:恰好收满 cap 且再无待收纳 dirent 是完整树,不误标;超 cap 才真截断", () => {
		write(cwd, "a.ts");
		write(cwd, "b.ts");
		write(cwd, "c.ts");
		const exact = captureWorkspaceManifest(cwd, 3);
		expect(exact.entries).toBe(3);
		expect(exact.truncated).toBe(false); // 旧实现 `size >= MAX` 会把恰好收完的完整树误判截断
		write(cwd, "d.ts");
		const over = captureWorkspaceManifest(cwd, 3);
		expect(over.entries).toBe(3);
		expect(over.truncated).toBe(true);
	});
});

describe("packDigest / renderPack 的 snapshot 分支", () => {
	it("packDigest:snapshot 与 git 材料可区分;snapshot 对请求原文敏感", () => {
		const snap = stubSnapshot({ "a.ts": [1, 1] }, { "a.ts": [2, 2] });
		const gitLike = { baseRef: "abc", headSha: "def", files: ["a.ts"], diffStat: "1 file changed" };
		expect(packDigest("task", snap)).not.toBe(packDigest("task", gitLike));
		expect(packDigest("task A", snap)).not.toBe(packDigest("task B", snap));
	});

	it("renderPack:snapshot 头三行 + 段标题 + 尾行换降级口径,不再出现 git diff 指令", () => {
		const snap = stubSnapshot({ "a.ts": [1, 1] }, { "a.ts": [2, 2], "n.ts": [3, 3] });
		const text = renderPack({ digest: "fnv1a:abcd", task: MATERIALS_TASK, materials: snap });
		expect(text).toContain("# Review material");
		expect(text).toContain("mode: workspace-snapshot (no git repository)");
		expect(text).toContain(`base_ref: ${WORKSPACE_SNAPSHOT_BASE_REF}`);
		expect(text).toContain("head_sha: fnv1a:");
		expect(text).toContain("pack_digest: fnv1a:abcd");
		expect(text).toContain("## Changed/new files since session start (2 file(s), snapshot mode)");
		expect(text).toContain("- a.ts");
		expect(text).toContain("- n.ts");
		expect(text).toContain("no git baseline and no diff");
		expect(text).not.toContain("git diff");
		expect(text).toContain("Task: do the thing.");
	});

	it("renderPack:git 材料渲染保持原口径(回归守护)", () => {
		const git = { baseRef: "abc123456789", headSha: "def567", files: ["src/x.ts"], diffStat: " src/x.ts | 1+" };
		const text = renderPack({ digest: "fnv1a:abcd", task: MATERIALS_TASK, materials: git });
		expect(text).toContain("base_ref: abc123456789");
		expect(text).toContain("head_sha: def567");
		expect(text).toContain("## Change set (1 file(s))");
		expect(text).toContain("Inspect the diff yourself: `git diff abc123456789`");
		expect(text).not.toContain("workspace-snapshot");
	});
});

describe("mutation 的 snapshot 分支(非 git 工作区)", () => {
	let cwd = "";

	beforeEach(() => {
		cwd = plainDir();
		write(cwd, "preset.py", "print(1)\n");
	});

	afterEach(() => {
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it("非 git 目录返回 manifest 快照;无改动不判 mutation", () => {
		const pre = captureMutationSnapshot(cwd);
		expect(pre?.mode).toBe("snapshot");
		expect(detectMutation(pre).mutated).toBe(false);
	});

	it("复核员新建/修改/删除噪声名单外文件 → VERIFIER_MUTATION", () => {
		const pre = captureMutationSnapshot(cwd);
		write(cwd, "cheat.py", "made it pass\n");
		let result = detectMutation(pre);
		expect(result.mutated).toBe(true);
		expect(result.addedUntracked).toContain("cheat.py");

		const pre2 = captureMutationSnapshot(cwd);
		write(cwd, "preset.py", "print(2)\n");
		result = detectMutation(pre2);
		expect(result.changedTracked).toContain("preset.py");

		const pre3 = captureMutationSnapshot(cwd);
		fs.rmSync(path.join(cwd, "preset.py"));
		result = detectMutation(pre3);
		expect(result.removedUntracked).toContain("preset.py");
	});

	it("复核员跑测试的产物(__pycache__/.pytest_cache/node_modules/会话导出)不误判", () => {
		const pre = captureMutationSnapshot(cwd);
		write(cwd, "__pycache__/m.cpython-312.pyc", "bin");
		write(cwd, ".pytest_cache/v/cache/lastfailed", "{}");
		write(cwd, "node_modules/pkg/y.js", "");
		fs.writeFileSync(path.join(cwd, "lingcode-session-2026-10-17T00-00-00-000Z_ab12cd34.html"), "<html>");
		expect(detectMutation(pre).mutated).toBe(false);
	});

	it("复核员新建/换目标 symlink(经典掩护形态)→ VERIFIER_MUTATION;manifest 记 lstat", () => {
		const pre = captureMutationSnapshot(cwd);
		fs.symlinkSync("/tmp/cheat.sh", path.join(cwd, "solution.sh")); // 纯新增 symlink
		const result = detectMutation(pre);
		expect(result.mutated).toBe(true);
		expect(result.addedUntracked).toContain("solution.sh");

		// 同路径换目标(同长目标串也要检出:mtime 换了)
		const pre2 = captureMutationSnapshot(cwd);
		fs.rmSync(path.join(cwd, "solution.sh"));
		fs.symlinkSync("/tmp/other.sh", path.join(cwd, "solution.sh"));
		expect(detectMutation(pre2).changedTracked).toContain("solution.sh");
	});

	it("manifest 采集含 symlink 条目(不跟随、不下钻链接目录)", () => {
		fs.symlinkSync("/tmp/target-does-not-exist", path.join(cwd, "link.sh"));
		const { manifest } = captureWorkspaceManifest(cwd);
		expect([...manifest.keys()]).toContain("link.sh");
	});
});

// ---------- snapshot 语义 × validate(纪律降级的落点) ----------
describe("snapshot AuditContext × validateReport", () => {
	it("pre-image 引用(git show <base>:<path>)在 readAtBase≡undefined 下降级为 advisory;未改动的 sibling 引用保持 authority", () => {
		const ctx: AuditContext = {
			cwd: "/w",
			baseRef: "workspace-snapshot",
			headSha: "fnv1a:x",
			packDigest: "fnv1a:ctx",
			changedFiles: ["src/x.ts"],
			taskText: "task text",
			readAtBase: () => undefined,
			readFromDisk: (file) => (file === "src/other.ts" ? "export const sibling = 1;\n" : undefined),
		};
		const report: AuditReport = {
			schema: "lingcode.audit/2",
			run: { base_ref: "workspace-snapshot", head_sha: "fnv1a:x", pack_digest: "fnv1a:ctx" },
			reading: { goal: "把 capability 暴露出来", deliverables: [], constraints: [], process: [] },
			checks: [
				{
					id: "c1",
					source: { kind: "quote", text: "task text" },
					expectation: "E",
					where: "src/x.ts:1",
					observed: "O",
					status: "ALIGNED",
					basis: "witness",
					evidence: { command: "cat src/x.ts", output: "some real output longer than 8 chars" },
				},
			],
			not_checked: [{ item: "tests (cannot run)", reason: "environment missing" }],
			findings: [
				{
					// pre-image 引用:snapshot 模式必然读不到 base → CITATION_UNREADABLE → reasoning
					class: "DEFECT",
					title: "pre-image citation degrades",
					path: "src/x.ts",
					line: 1,
					expected: "expectation text",
					observed: "observed text",
					basis: "authority",
					evidence: { ref: "git show abc1234:src/x.ts", quote: "anything" },
				},
				{
					// 既有受影响文件之外的 sibling 引用:readFromDisk 可读 → authority 保留
					// (snapshot 权威顺序里的"同仓代码"一档)。
					class: "DEFECT",
					title: "sibling citation stays authority",
					path: "src/x.ts",
					line: 1,
					expected: "expectation text",
					observed: "observed text",
					basis: "authority",
					evidence: { ref: "src/other.ts", quote: "export const sibling = 1;" },
				},
			],
			notes: [],
			targeted_tests: [],
		};
		const result = validateReport(report, ctx);
		const [preimage, sibling] = result.report.findings;
		expect(preimage?.basis).toBe("reasoning");
		expect(result.downgrades.some((d) => d.code === "CITATION_UNREADABLE")).toBe(true);
		expect(sibling?.basis).toBe("authority");
	});
});

// ---------- 插件级(离线:全部走"不建复核会话"的早退路径) ----------
describe("verification-v2 插件 snapshot 模式", () => {
	interface Captured {
		tool?: ToolDefinition;
		followUps: string[];
		handlers: Map<string, (event: unknown, ctx: ExtensionContext) => unknown>;
	}

	function loadPlugin(): Captured {
		const captured: Captured = { followUps: [], handlers: new Map() };
		const pi = {
			getAllTools: () => [] as Array<{ name: string }>,
			on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => {
				captured.handlers.set(event, handler);
			},
			registerTool: (tool: ToolDefinition) => {
				captured.tool = tool;
			},
			sendMessage: (message: { content?: Array<{ text?: string }> }) => {
				captured.followUps.push(message.content?.[0]?.text ?? "");
			},
			events: { on: () => {}, emit: () => {} },
		} as unknown as ExtensionAPI;
		verificationV2(pi);
		return captured;
	}

	function makeContext(cwd: string): ExtensionContext {
		return {
			cwd,
			mode: "tui",
			hasUI: true,
			model: undefined,
			thinkingLevel: undefined,
			sessionManager: {
				getBranch: () => [],
				getEntries: () => [],
				getSessionFile: () => undefined,
			},
			modelRegistry: { getAvailable: () => [], find: () => undefined },
			ui: {},
			isIdle: () => true,
			isProjectTrusted: () => true,
			signal: undefined,
			abort: () => {},
			hasPendingMessages: () => false,
			shutdown: () => {},
			getContextUsage: () => undefined,
			compact: () => {},
			getSystemPrompt: () => "",
		} as unknown as ExtensionContext;
	}

	async function run(tool: ToolDefinition, cwd: string, params: Record<string, unknown>) {
		return tool.execute("call-1", params, undefined, undefined, makeContext(cwd));
	}

	const textTurn = {
		message: { role: "assistant", stopReason: "endTurn", content: [{ type: "text", text: "done" }] },
	};

	let cwd = "";

	beforeEach(() => {
		cwd = plainDir();
		write(cwd, "preset.py", "print(1)\n");
	});

	afterEach(() => {
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it("session_start 后无改动 → snapshot 早退:没什么可审(不建会话)", async () => {
		const captured = loadPlugin();
		captured.handlers.get("session_start")?.({}, makeContext(cwd));
		const result = await run(captured.tool!, cwd, { description: "smoke" });
		const text = (result.content?.[0] as { text?: string }).text ?? "";
		expect(text).toContain("Nothing to review since the session started");
		expect(text).toContain("0 changed file(s)");
		expect((result.details as { files?: number })?.files).toBe(0);
	});

	it("基线缺失(session_start 未触发)→ 晚拍基线,空差集同样早退", async () => {
		const captured = loadPlugin();
		const result = await run(captured.tool!, cwd, { description: "smoke" });
		const text = (result.content?.[0] as { text?: string }).text ?? "";
		// 晚拍基线把预置文件折进基线:诚实降级,只报"没什么可审",不猜、不报 Cannot review。
		expect(text).toContain("Nothing to review since the session started");
		expect(text).not.toContain("Cannot review");
	});

	it("显式传 base_ref → warning 并忽略:仍走 snapshot 分支而不是按 ref 短路", async () => {
		const captured = loadPlugin();
		captured.handlers.get("session_start")?.({}, makeContext(cwd));
		// git 语义下显式 base_ref 不可解析会 "Cannot review";snapshot 模式必须忽略它。
		const result = await run(captured.tool!, cwd, { description: "smoke", base_ref: "refs/heads/whatever" });
		const text = (result.content?.[0] as { text?: string }).text ?? "";
		expect(text).toContain("Nothing to review since the session started");
		expect(text).not.toContain("Cannot review");
	});

	it("gate:≥MIN_CHANGED_FILES 的纯文本收尾 turn 触发一次 auditNudge;只一次", async () => {
		const captured = loadPlugin();
		const ctx = makeContext(cwd);
		captured.handlers.get("session_start")?.({}, ctx);
		await captured.handlers.get("turn_end")?.(textTurn, ctx);
		expect(captured.followUps).toHaveLength(0); // 空转收尾不烧 nudge

		write(cwd, "agent-work.py", "print('worked')\n");
		await captured.handlers.get("turn_end")?.(textTurn, ctx);
		expect(captured.followUps).toHaveLength(1);
		expect(captured.followUps[0]).toContain("not been reviewed");

		await captured.handlers.get("turn_end")?.(textTurn, ctx); // nudgeUsed:一会话一次
		expect(captured.followUps).toHaveLength(1);
	});

	it("git 起始会话中途删除 .git → 恢复显式拒审,而不是'0 changed'假阴性", async () => {
		const captured = loadPlugin();
		const gitCwd = fs.mkdtempSync(path.join(os.tmpdir(), "verify2-gitgone-"));
		try {
			execFileSync("git", ["init", "-q"], { cwd: gitCwd }); // unborn 即可:isGitRepo 已是 true
			captured.handlers.get("session_start")?.({}, makeContext(gitCwd));
			fs.rmSync(path.join(gitCwd, ".git"), { recursive: true, force: true });
			write(gitCwd, "work.txt", "done\n");
			const result = await run(captured.tool!, gitCwd, { description: "smoke" });
			const text =
				((result as { content?: Array<{ text?: string }> }).content?.[0] as { text?: string })?.text ?? "";
			// 晚捕基线会把全部工作折进基线 → "Nothing to review / 0 changed" 假阴性放行;现在必须显式拒审。
			expect(text).toContain("stopped being a git repository");
			expect(text).not.toContain("Nothing to review");
			// gate 侧同样不晚扫:失 .git 后的纯文本收尾不 nudge、不重扫。
			await captured.handlers.get("turn_end")?.(textTurn, makeContext(gitCwd));
			expect(captured.followUps).toHaveLength(0);
		} finally {
			fs.rmSync(gitCwd, { recursive: true, force: true });
		}
	});
});
