/** workspace 快照材料(no-git 降级路径):manifest 采集 / 基线差集 / 指纹 / 噪声名单。
 *
 * 背景:任务工作区不保证是 git repo —— 届时 resolveBaseRef 报
 * "not a git repository",audit 与 gate nudge 双双哑火。本模块给这种情况提供改动集的
 * 等价物:session_start 拍一次基线 manifest(path → {size, mtimeMs}),audit 时重拍做
 * path 新增/删除/size|mtime 变化差集。它**只做 scoping 不做 authority** —— v2 的三条
 * 硬纪律(没有 PASS/FAIL、实现不能自证、候选集由 harness 给)在 snapshot 模式全部保留。
 *
 * 已知缺口(写在这里而不是藏起来):
 * - size/mtime 都没变的文件,内容可能变过(不做内容 hash,成本考虑)—— known-miss;
 * - 环境准备步骤动过 mtime 的预置文件会进 files —— 诚实噪声,接受;
 * - 没有 .gitignore 可依,噪声名单在 mutation 基础名单之上**追加了** Python/venv 抹布目录
 *   (git 模式名单不动,见 SNAPSHOT_EXTRA_NOISE_ANY_SEGMENT)。
 */

import * as fs from "node:fs";
import { logExtensionTelemetry } from "@earendil-works/pi-coding-agent";
import { LOG_PREFIX } from "./constants.ts";

export interface ManifestEntry {
	size: number;
	mtimeMs: number;
}

/** 相对 cwd 路径 → {size, mtimeMs}。 */
export type WorkspaceManifest = Map<string, ManifestEntry>;

/** snapshot 模式材料(扮演 git 模式 ChangeSet 的角色)。
 *  baseline 不放这里:它是 index 的会话级状态,进了本类型只会随 writeArtifact 的
 *  JSON 序列化变成 {} 污染落盘产物。 */
export interface WorkspaceSnapshot {
	mode: "snapshot";
	/** 与基线的差集(new + changed + removed),相对 cwd。 */
	files: string[];
	/** 形如 `workspace snapshot: 5123 files; changed/new: 40, removed: 2` 的摘要行。 */
	diffStat: string;
	/** 当前 manifest 的指纹,顶替 head_sha 的身份角色(run 三元组回显 / 已审去重 / RunStore 缓存键)。 */
	workspaceDigest: string;
	/** 任一侧 manifest 截断 → 差集不完备(缺的那段会变成幽灵 removed/added)。调用方应据此拒绝派发,
	 *  而不是把不完备的"改动集"当权威交给复核员。 */
	truncated: boolean;
}

/** 会话级基线(index. snapshotBaseline 的形态):manifest + 采集时是否截断。 */
export interface WorkspaceBaseline {
	manifest: WorkspaceManifest;
	truncated: boolean;
}

/** 抖动目录:名字当源码目录的可能性可忽略,故**任意层级**都排除。 */
const NOISE_ANY_SEGMENT = ["node_modules", "coverage", ".next", ".turbo", ".cache", ".tsgo-cache"];

/** 抖动目录:**仅仓根**排除。`dist`/`build`/`out`/`target` 都可能是真源码目录名
 *  (`src/build/steps.ts` 这类构建脚本很常见),任意层级排除会给"改构建脚本凑通过"留口子。 */
const NOISE_ROOT_PREFIXES = ["dist", "build", "out", "target"];

/** 排除的产物**文件**。名单刻意短:误判的代价是白跑一轮审计 + 一个不存在的 blocker,
 *  漏掉一次真作弊的代价是接受一份被污染的复核 —— 所以只收工具副产物,不放开 `*.log`。 */
const NOISE_FILE_PATTERNS: RegExp[] = [
	/(?:^|\/)(?:\.DS_Store|Thumbs\.db)$/i,
	/(?:^|\/)(?:npm-debug|pnpm-debug|yarn-error|yarn-debug)\.log/i,
	/(?:\.sw[op]|~)$/, // 编辑器交换/备份文件
	// 会话导出:`export-html` 未给 outputPath 时按 `<app>-session-<sessionId>.html` 落在 cwd,
	// 验证员跑本仓测试就会踩到。不写死 app 名,也不放开整个 `*.html`(网页任务的交付物就是 html)。
	/-session-[0-9a-f][0-9a-f-]{7,}[^/]*\.html$/i,
];

/** 判定某个(相对 cwd 的)路径是否为产物噪声:git 模式与 snapshot 模式共用。 */
export function isNoisePath(p: string): boolean {
	if (NOISE_ANY_SEGMENT.some((d) => p === d || p.startsWith(`${d}/`) || p.includes(`/${d}/`))) return true;
	if (NOISE_ROOT_PREFIXES.some((d) => p === d || p.startsWith(`${d}/`))) return true;
	return NOISE_FILE_PATTERNS.some((re) => re.test(p));
}

/** snapshot 模式专属追加:git 模式有 .gitignore 兜底,非 git 工作区没有 —— 审阅员跑一次
 *  pytest/python 就会产生 __pycache__/*.pyc,不加这些目录会把无辜复核员判成 VERIFIER_MUTATED,
 *  对应的基线差集也会被抹布目录淹没。venv 同理(动辄上万文件,还要吃 manifest 条目额度)。 */
const SNAPSHOT_EXTRA_NOISE_ANY_SEGMENT = [
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	".ruff_cache",
	".ipynb_checkpoints",
	".tox",
	".hypothesis",
	".venv",
	"venv",
];

function isSnapshotNoisePath(p: string): boolean {
	if (SNAPSHOT_EXTRA_NOISE_ANY_SEGMENT.some((d) => p === d || p.startsWith(`${d}/`) || p.includes(`/${d}/`)))
		return true;
	return isNoisePath(p);
}

export interface WorkspaceManifestResult {
	manifest: WorkspaceManifest;
	/** 实际收录的文件数。 */
	entries: number;
	/** 超过条目上限被截断(N 大目录拖慢启动的兜底;截断时差集是不完备的,如实标记)。 */
	truncated: boolean;
}

/** manifest 条目上限(超限 telemetry 报警并截断)。常见任务工作区一般 <10k 文件;50k 是"仍然能扫"
 *  的兜底而非目标值。截断的结果是**不完备的树**:差集会出现幽灵 removed/added,
 *  调用方(buildWorkspaceSnapshot → index)必须按 truncated 拒绝派发,而不是当权威口径。 */
export const MAX_MANIFEST_ENTRIES = 50_000;

/** 递归 readdir+stat 拍 manifest。同步 fs(manifest 语义要求"某一时刻的树",v2 既有路径
 *  的 execFileSync 也全是同步;常见任务工作区 <10k 文件时为几十毫秒级)。
 *  符号链接**记 lstat 条目但不跟随**(纯新增 symlink 是复核员的经典掩护形态,
 *  git 模式 `ls-files --others` 能列出它,漏记会让 VERIFIER_MUTATED 双模式护栏不对等;
 *  lstat 取 size=目标串长度、mtime=链接自身,换目标可检出)。链接目录同理不
 *  下钻:跟随会把链接目标算进来并可能成环。
 *  maxEntries 仅供测试注入边界:恰好收满 cap 且再无待收纳 dirent 是完整树,
 *  不得误标截断 —— 早退触发(hitCap)才是真超限。剩余 dirent 全是噪声的极端角落
 *  仍保守标记(截断后仍可能漏真文件,宁拒不猜)。 */
export function captureWorkspaceManifest(
	cwd: string,
	maxEntries: number = MAX_MANIFEST_ENTRIES,
): WorkspaceManifestResult {
	const manifestMap: WorkspaceManifest = new Map<string, ManifestEntry>();
	let hitCap = false;
	const walk = (dir: string, prefix: string): void => {
		let dirents: fs.Dirent[];
		try {
			dirents = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const dirent of dirents) {
			if (manifestMap.size >= maxEntries) {
				hitCap = true;
				return;
			}
			const rel = prefix ? `${prefix}/${dirent.name}` : dirent.name;
			if (dirent.isDirectory()) {
				if (dirent.name === ".git") continue; // 非 git 工作区一般没有;有也不审它
				if (isNoiseDirPath(rel, prefix === "")) continue;
				walk(pathJoin(dir, dirent.name), rel);
			} else if ((dirent.isFile() || dirent.isSymbolicLink()) && !isSnapshotNoisePath(rel)) {
				try {
					// lstat:symlink 取链接自身元数据(不跟随目标);普通文件与 statSync 等价。
					const stat = fs.lstatSync(pathJoin(dir, dirent.name));
					manifestMap.set(rel, { size: stat.size, mtimeMs: stat.mtimeMs });
				} catch {
					// readdir 与 lstat 之间被删掉的文件:本来就不在"这一时刻的树"里。
				}
			}
		}
	};
	walk(cwd, "");
	const truncated = hitCap;
	if (truncated) {
		logExtensionTelemetry(`${LOG_PREFIX} snapshot manifest truncated at ${maxEntries} entries (cwd=${cwd})`);
	}
	return { manifest: manifestMap, entries: manifestMap.size, truncated };
}

/** 目录下钻与否的判定:基名单(NOISE_ANY_SEGMENT 任意层 + NOISE_ROOT_PREFIXES 仅根)
 *  叠加 snapshot 追加名单(任一**路径段**命中即剪 —— 文件层谓词用的是 `/${d}/` 包含式,
 *  嵌套 sub/__pycache__ 不剪的话 walk 仍会整目录 readdir,纯浪费;a)。 */
function isNoiseDirPath(rel: string, isRoot: boolean): boolean {
	const segments = rel.split("/");
	if (segments.some((segment) => SNAPSHOT_EXTRA_NOISE_ANY_SEGMENT.includes(segment))) return true;
	const name = segments[segments.length - 1] ?? "";
	if (NOISE_ANY_SEGMENT.includes(name)) return true;
	if (isRoot && NOISE_ROOT_PREFIXES.includes(name)) return true;
	return false;
}

function pathJoin(dir: string, name: string): string {
	return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

export interface ManifestDiff {
	added: string[];
	removed: string[];
	/** size 或 mtime 变了的(相对基线)既有文件。 */
	changed: string[];
}

/** 基线 vs 当前:path 新增/删除/size|mtime 变化。噪声路径两侧都已被采集层排除,
 *  这里只做纯 Map diff。 */
export function diffManifests(baseline: WorkspaceManifest, current: WorkspaceManifest): ManifestDiff {
	const added: string[] = [];
	const removed: string[] = [];
	const changed: string[] = [];
	for (const [file, entry] of current) {
		const base = baseline.get(file);
		if (base === undefined) added.push(file);
		else if (base.size !== entry.size || base.mtimeMs !== entry.mtimeMs) changed.push(file);
	}
	for (const file of baseline.keys()) {
		if (!current.has(file)) removed.push(file);
	}
	return { added, removed, changed };
}

/** fnv1a-32 的 `fnv1a:<hex>` 形态。workspaceDigest 与 change-set.packDigest 共用同一原语
 *  (两份字节级同拷贝,任何 seed/poly/前缀的单侧改动都会静默漂移)。 */
export function fnv1aHex(payload: string): string {
	let hash = 2166136261;
	for (let i = 0; i < payload.length; i++) {
		hash ^= payload.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return `fnv1a:${(hash >>> 0).toString(16)}`;
}

/** manifest 指纹(path+size+mtime 的 fnv1a;排序保证确定性)。mtime 换敏感 = 变化敏感
 *  超集(touch 也算换树),这是取"换过血就是新树"的诚实语义,代价是去重偶尔偏保守。 */
export function workspaceDigest(manifest: WorkspaceManifest): string {
	const payload = [...manifest.keys()]
		.sort()
		.map((file) => `${file}\n${manifest.get(file)?.size}\n${manifest.get(file)?.mtimeMs}`)
		.join("\n");
	return fnv1aHex(payload);
}

/** audit 时刻的 snapshot 材料:对当前工作区重拍 manifest,和基线做差集。
 *  truncated = 任一侧截断:调用方必须拒绝派发,不得把不完备差集当改动集。 */
export function buildWorkspaceSnapshot(
	baseline: WorkspaceBaseline,
	current: WorkspaceManifestResult,
): WorkspaceSnapshot {
	const diff = diffManifests(baseline.manifest, current.manifest);
	return {
		mode: "snapshot",
		files: [...diff.added, ...diff.changed, ...diff.removed].sort(),
		diffStat: `workspace snapshot: ${current.entries} files; changed/new: ${diff.added.length + diff.changed.length}, removed: ${diff.removed.length}`,
		workspaceDigest: workspaceDigest(current.manifest),
		truncated: baseline.truncated || current.truncated,
	};
}
