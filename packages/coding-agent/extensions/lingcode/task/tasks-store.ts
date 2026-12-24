/**
 * tasks-store.ts — V2 task 插件的内存 state(TaskRecord CRUD + 依赖图 + 环检测)。
 *
 * 设计:
 * - 内存存储取代盘持久化(状态是会话级的,由会话转录重建,不需要跨会话文件);reconstructState 由 index.ts 复放序列。
 * - blocks/blockedBy 双向镜像 + `detectCycle` DFS 环检测;防模型建循环依赖卡死。
 * - owner 字段保留 schema(不约束),单 agent 不用 swarm claim。
 * - metadata merge(null key=删),cap 提醒(32KB,内存退化时不强制)。
 * - 高水位 nextId = max(现有 id, HWM) + 1(防轮内复用, 轮内
 *   删除不回用); 清轮时归零 HWM, 新轮 ID 从 1 重开
 *   (另一可选口径是水位跨轮递增, 其动机是多进程/团队共享任务文件, 单 agent
 *   内存 store 无此场景; 见 highWaterMark 头注)。
 * - 本文件独立维护 state,不 import 其它插件模块。
 */

export type TaskStatus = "pending" | "in_progress" | "completed" | "deleted";

export interface TaskRecord {
	id: string;
	subject: string;
	description: string;
	activeForm?: string;
	status: TaskStatus;
	owner?: string;
	completedAt?: number; // 转 completed 的时刻(纯内存,30s flash 置顶排序用;replay 不设,重载后归入旧完成)
	blocks: string[]; // 本任务阻塞的 id 列表
	blockedBy: string[]; // 阻塞本任务的 id 列表
	metadata?: Record<string, unknown>;
}

/** 单 agent 无 team,全局 task list 一个就够;reconstructState 时 clear。 */
const tasks = new Map<string, TaskRecord>();

/**
 * 高水位(id 分配用 nextId = max(现有 id, HWM) + 1,防轮内 id 复用):
 * 单任务删除(updateTask/replayUpdate deleted)前先抬水位,
 * 轮内删除的 id 不回用。
 * 两处刻意的口径(id 可见载体为 TaskList/TaskCreate 工具结果,
 * 口径"清空后从 1"):
 * 1) resetTaskList(5s 收起窗清轮, 回放侧 taskRoundReset entry)清表
 *    同时归零 HWM, 新轮 ID 从 1 重开;
 * 2) 手动全删空(updateTask/replayUpdate deleted 后 tasks 为空)同视为
 *    清轮归零。
 */
let highWaterMark = 0;

/**
 * 轮代数:每次清轮(resetTaskList)自增。session ≠ round(5s 清轮 / 手动全删空
 * 都会在一轮中途清表),index 侧 per-round 计数(verification nudge 去重、
 * reMark 埋点)靠此代数复位,不能只在 reconstructState 里按 session 重置。
 */
let roundGeneration = 0;

/** 当前轮代数(index 侧在 TaskUpdate 入口比对,变化即复位 per-round 计数)。 */
export function getRoundGeneration(): number {
	return roundGeneration;
}

function bumpHighWater(idStr: string): void {
	const n = Number.parseInt(idStr, 10);
	if (!Number.isNaN(n) && n > highWaterMark) highWaterMark = n;
}

/**
 * 行内归一:newline/控制字符会撑爆面板单行(一个任务占多行,行数预算失效)。
 * 只归一 subject/activeForm(面板/TaskGet 单行渲染的字段),description 是
 * TaskGet 多行字段,保留原样。导出供 index 侧 TaskUpdate diff 比较用:
 * 存储值是归一后的,入参须同口径比较,否则含空白 run 的同值重发永远判"已变更"。
 */
export function normalizeInline(text: string): string {
	return text.replace(/\s+/g, " ");
}

/** 详细记录(含 deleted 占位供 reconstruct 回放);list 时过滤。 */
export function getAllTasks(): TaskRecord[] {
	return [...tasks.values()];
}

export function getTask(id: string): TaskRecord | undefined {
	const t = tasks.get(id);
	// deleted 占位不对外可见(reconstruct 期间已 delete)
	return t && t.status !== "deleted" ? t : undefined;
}

/** nextId: max(现有 id, highWaterMark) + 1。 */
export function nextId(): string {
	let max = highWaterMark;
	for (const t of tasks.values()) {
		const n = Number.parseInt(t.id, 10);
		if (!Number.isNaN(n) && n > max) max = n;
	}
	return String(max + 1);
}

export function createTask(input: {
	subject: string;
	description: string;
	activeForm?: string;
	owner?: string;
	metadata?: Record<string, unknown>;
}): string {
	const id = nextId();
	const task: TaskRecord = {
		id,
		subject: normalizeInline(input.subject),
		description: input.description,
		activeForm: input.activeForm !== undefined ? normalizeInline(input.activeForm) : undefined,
		status: "pending",
		owner: input.owner,
		blocks: [],
		blockedBy: [],
		metadata: input.metadata,
	};
	tasks.set(id, task);
	bumpHighWater(id);
	return id;
}

export type TaskUpdateInput = Partial<{
	subject: string;
	description: string;
	activeForm: string;
	owner: string;
	status: TaskStatus;
	metadata: Record<string, unknown>;
	addBlocks: string[];
	addBlockedBy: string[];
}>;

export type TaskUpdateError = { error: string };

/** detectCycle:addBlocks/addBlockedBy 后沿 blocks 边 DFS,若回路到 taskId 即环。 */
export function detectCycle(taskId: string, addBlocks: string[], addBlockedBy: string[]): string[] | null {
	// 构建邻接:taskId --blocks--> X; X.blockedBy Y (即 Y --blocks--> X)。统一用 blocks 邻接。
	const adjacency = new Map<string, Set<string>>();
	const edge = (from: string, to: string) => {
		if (!adjacency.has(from)) adjacency.set(from, new Set());
		adjacency.get(from)!.add(to);
	};
	for (const t of tasks.values()) {
		for (const b of t.blocks) edge(t.id, b);
	}
	// 新增边(addBlocks 即 taskId→X;addBlockedBy 即 X→taskId,等价 X.blocks taskId)
	for (const id of addBlocks) edge(taskId, id);
	for (const id of addBlockedBy) edge(id, taskId);

	// DFS from taskId;若回到 taskId 即有环,返回回路路径(头尾 taskId)。
	const path: string[] = [taskId];
	const visited = new Set<string>([taskId]);
	const walk = (cur: string): string[] | null => {
		const nexts = adjacency.get(cur);
		if (!nexts) return null;
		for (const next of nexts) {
			if (next === taskId) return [...path, taskId];
			if (visited.has(next)) continue;
			visited.add(next);
			path.push(next);
			const found = walk(next);
			if (found) return found;
			path.pop();
		}
		return null;
	};
	return walk(taskId);
}

/** blockTask 双向镜像:A.blocks=[B] 意味 B.blockedBy=[A],反之亦然。 */
function mirrorBlock(blockerId: string, blockedId: string): void {
	const blocker = tasks.get(blockerId);
	const blocked = tasks.get(blockedId);
	if (blocker && !blocker.blocks.includes(blockedId)) blocker.blocks.push(blockedId);
	if (blocked && !blocked.blockedBy.includes(blockerId)) blocked.blockedBy.push(blockerId);
}

function applyMetadata(task: TaskRecord, meta: Record<string, unknown>): void {
	if (!task.metadata) task.metadata = {};
	for (const [k, v] of Object.entries(meta)) {
		if (v === null) {
			delete task.metadata[k];
		} else {
			task.metadata[k] = v;
		}
	}
}

/**
 * 字段 apply(updateTask / replayUpdate 共用)。故意不在这里的分歧:环检测、
 * completed 状态守卫、completedAt 计时、依赖镜像 —— 回放侧不重复这些,留在
 * 各自调用点。
 */
function applyFields(task: TaskRecord, input: TaskUpdateInput): void {
	if (input.subject !== undefined) task.subject = normalizeInline(input.subject);
	if (input.description !== undefined) task.description = input.description;
	if (input.activeForm !== undefined) task.activeForm = normalizeInline(input.activeForm);
	if (input.owner !== undefined) task.owner = input.owner;
	if (input.metadata !== undefined) applyMetadata(task, input.metadata);
}

/**
 * deleted 是 action(从 Map 删除占位,updateTask / replayUpdate 共用):
 * 先抬水位(轮内不回用),全删空视为手动清空一轮 → resetTaskList(归零 HWM,
 * 新列表从 1 重开;与 highWaterMark 头注的口径一致)。
 */
function deleteTaskEntry(id: string): void {
	bumpHighWater(id);
	tasks.delete(id);
	if (tasks.size === 0) resetTaskList();
}

/** updateTask:增量应用字段 + 状态机 + 依赖镜像 + 环检测;deleted 是 action(从 Map 删除占位)。 */
export function updateTask(id: string, input: TaskUpdateInput): TaskRecord | TaskUpdateError {
	const task = tasks.get(id);
	if (!task || task.status === "deleted") return { error: `Task #${id} not found` };

	// 环检测先(addBlocks/addBlockedBy 时)
	if (input.addBlocks?.length || input.addBlockedBy?.length) {
		const cycle = detectCycle(id, input.addBlocks ?? [], input.addBlockedBy ?? []);
		if (cycle) {
			return { error: `Detected dependency cycle: ${cycle.map((c) => `#${c}`).join(" -> ")}. Update rejected.` };
		}
	}

	applyFields(task, input);

	// 依赖镜像(完成后不镜像,防 completed task 永久 block 依赖)
	if (input.addBlocks?.length && input.status !== "completed") {
		for (const blockedId of input.addBlocks) {
			if (blockedId === id) continue;
			mirrorBlock(id, blockedId);
		}
	}
	if (input.addBlockedBy?.length) {
		for (const blockerId of input.addBlockedBy) {
			if (blockerId === id) continue;
			mirrorBlock(blockerId, id);
		}
	}

	// 状态转换
	if (input.status !== undefined) {
		if (input.status === "deleted") {
			deleteTaskEntry(id);
			return { id, subject: task.subject, status: "deleted" } as unknown as TaskRecord;
		}
		const prev = task.status;
		task.status = input.status;
		// completedAt 纯内存计时,面板 30s flash 排序用(见 panel.ts)
		if (task.status === "completed" && prev !== "completed") task.completedAt = Date.now();
		if (task.status !== "completed") task.completedAt = undefined;
		// completed 解锁依赖(blockedBy 清空本 id,blocks 中含本 id 的 blocktask 去 id)
		if (input.status === "completed" && prev !== "completed") {
			for (const b of task.blocks) {
				const dep = tasks.get(b);
				if (dep) dep.blockedBy = dep.blockedBy.filter((x) => x !== id);
			}
			task.blocks = [];
		}
	}

	return task;
}

/** listTasks:过滤(status/blockedBy)+ 排除 deleted + 依赖项过滤已 completed。 */
export function listTasks(filter?: { status?: TaskStatus; blockedBy?: string }): TaskRecord[] {
	const resolved = new Set([...tasks.values()].filter((t) => t.status === "completed").map((t) => t.id));
	return [...tasks.values()]
		.filter((t) => t.status !== "deleted")
		.filter((t) => (filter?.status ? t.status === filter.status : true))
		.filter((t) => (filter?.blockedBy ? t.id === filter.blockedBy || t.blockedBy.includes(filter.blockedBy) : true))
		.map((t) => ({
			...t,
			// blockedBy 过滤掉已 completed 依赖
			blockedBy: t.blockedBy.filter((id) => !resolved.has(id)),
		}));
}

/** 全部完成(用于 verification nudge 触发判断)。 */
export function isAllCompleted(minCount: number): boolean {
	const active = [...tasks.values()].filter((t) => t.status !== "deleted");
	return active.length >= minCount && active.every((t) => t.status === "completed");
}

/**
 * 清表,单一实现,
 * 三条入口共用: session 重建(session_start / session_tree)、5s 全完成
 * 收起窗到期(index.ts 清轮 timer)、手动全删空(deleteTaskEntry);回放侧
 * 消费 `taskRoundReset` CustomEntry 也走这里。
 *
 * - 同时归零 HWM: 新轮 TaskCreate 的 ID 从 1 重开(见
 *   highWaterMark 头注)。
 * - 轮代数自增: session ≠ round —— 一个 session 内会多次清轮, index 侧
 *   per-round 计数(verification nudge / reMark)据此复位。
 *
 * reconstruct 不逐消息镜像"5s 全完成清表"(那是 UI-hook 层的时钟行为, 逐消息
 * 镜像会把"清表后 reopen"的合法序列吞掉、恢复态发散); live 的清表由 index.ts
 * 以 `taskRoundReset` CustomEntry 记录在 session 分支里, 回放到该 entry 时调
 * 这里的 resetTaskList —— CustomEntry 在 getBranch 里按写入顺序出现, 恢复态与
 * live session 收敛。
 */
export function resetTaskList(): void {
	tasks.clear();
	highWaterMark = 0;
	roundGeneration++;
}
export function replayCreate(id: string, task: Omit<TaskRecord, "id">): void {
	tasks.set(id, {
		id,
		subject: normalizeInline(task.subject),
		description: task.description,
		activeForm: task.activeForm !== undefined ? normalizeInline(task.activeForm) : undefined,
		status: task.status,
		owner: task.owner,
		blocks: task.blocks,
		blockedBy: task.blockedBy,
		metadata: task.metadata,
	});
	bumpHighWater(id);
}
export function replayUpdate(id: string, input: TaskUpdateInput): void {
	// 重建期不需要再检环(原始写入已检);直接 apply 状态/字段,不重复 mirror
	const task = tasks.get(id);
	if (!task) return;
	applyFields(task, input);
	if (input.addBlocks?.length) for (const b of input.addBlocks) if (b !== id) mirrorBlock(id, b);
	if (input.addBlockedBy?.length) for (const b of input.addBlockedBy) if (b !== id) mirrorBlock(b, id);
	if (input.status === "deleted") {
		// 全删空同样清轮归零(无需 taskRoundReset entry —— delete 是 tool
		// 调用, 记录本身随 transcript 回放)
		deleteTaskEntry(id);
		return;
	}
	if (input.status !== undefined) {
		const prev = task.status;
		task.status = input.status;
		if (input.status === "completed" && prev !== "completed") {
			for (const b of task.blocks) {
				const dep = tasks.get(b);
				if (dep) dep.blockedBy = dep.blockedBy.filter((x) => x !== id);
			}
			task.blocks = [];
		}
	}
}
