// repeat-guard(重复行为守卫)单测 —— 纯函数表驱动 + fake pi 端到端(事件流→注入/埋点)。
// 独立于主链 output-anomaly-guard.test.ts(主链检测面与其用例同文件维护; 本文件只辖 repeat-guard, 不混放)。

import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	appendHarnessBullet,
	attachRepeatGuard,
	buildBlockedReflection,
	buildBlockReason,
	buildFuseReason,
	buildReadOnlyFollowUp,
	buildRepeatCall,
	buildRepeatFollowUp,
	buildRuleAFollowUp,
	buildRuleBFollowUp,
	buildTemplateFollowUp,
	buildTimeoutFollowUp,
	decideRepeat,
	defaultRepeatGuardLogger,
	extractOutputText,
	isBashToolName,
	isProgressToolName,
	isTimeoutResult,
	isWhitelistedCommand,
	normalizeCommand,
	normalizeOutputForFingerprint,
	outputFingerprint,
	parseEscalateAt,
	parseEscalateAtDetailed,
	REPEAT_GUARD_REMINDER_BULLET,
	shouldBlockAttempt,
	tailRunLength,
	templateizeCommand,
	wrapSystemReminder,
} from "../extensions/lingcode/output-anomaly-guard/repeat-guard.ts";
import { _resetTelemetrySinkForTest } from "../src/core/output-guard.ts";
import { stashRepeatGuardEnv } from "./repeat-guard-env.ts";

const T = {
	consec: 3,
	count: 8,
	maxInjects: 4,
	timeoutAt: 2,
	escalateAt: [32, 128],
	maxEscalations: 2,
	blockAt: 3,
	blockMax: 8,
	maxReflects: 2,
};

function stats(partial: Partial<Parameters<typeof decideRepeat>[0]>) {
	return {
		consecutive: 0,
		streakUniform: true,
		count: 0,
		tailUniform: false,
		segmentFired: false,
		ruleAFiredSegments: 0,
		ruleBFired: false,
		escalationsFired: 0,
		...partial,
	};
}

describe("repeat-guard 纯函数", () => {
	it.each([
		["Bash", true], // PascalCase(真实事件值)
		["bash", true], // 历史名防御
		["Read", false],
		["Edit", false],
		[undefined, false],
	])("isBashToolName(%j) → %s", (name, want) => {
		expect(isBashToolName(name)).toBe(want);
	});

	it.each([
		["ls   -la\n/workspace", "ls -la /workspace"], // 空白压缩
		["  ./compile.sh  ", "./compile.sh"],
	])("normalizeCommand(%j) → %j", (cmd, want) => {
		expect(normalizeCommand(cmd as string)).toBe(want as string);
	});

	it.each([
		["git status", true],
		["git log --oneline -5", true],
		["git add -A && git commit -m x", true], // 分段全白
		["git diff && ls", false], // 夹非白段
		["./compile.sh", false],
		["", false],
	])("isWhitelistedCommand(%j) → %s", (cmd, want) => {
		expect(isWhitelistedCommand(cmd as string)).toBe(want as boolean);
	});

	// ── 参数化重复归一 ───────────────────────────────────────

	it.each([
		// 折叠: 含非数字字符的 token 折所有数字段
		[
			"cat > /tmp/setcheck116.go <<'EOF' x EOF; go run /tmp/setcheck116.go",
			"cat > /tmp/setcheck#.go <<'EOF' x EOF; go run /tmp/setcheck#.go",
		],
		["head -50 file", "head -# file"], // 附着数字选项
		["--limit=100 x", "--limit=# x"],
		["cd /tmp/graphtest && cat > wc101.yml <<'EOF' x", "cd /tmp/graphtest && cat > wc#.yml <<'EOF' x"],
		[
			"npx vitest run x > /tmp/mine10b.log 2>&1; grep y /tmp/mine10b.log",
			"npx vitest run x > /tmp/mine#b.log 2>&1; grep y /tmp/mine#b.log",
		],
		// 折叠: 纯数字 token 紧跟选项形/sleep
		["head -n 50 file", "head -n # file"],
		["sleep 5", "sleep #"],
		["sleep 5 && ls -la", "sleep # && ls -la"],
		// 不折: 位置参数 / 引号字面量 / 重定向 / 无数字 / sleep 前的裸数字
		["./migrate.sh 4", "./migrate.sh 4"],
		["timeout 280 npm run build", "timeout 280 npm run build"],
		["sed -n '10,20p' file", "sed -n '10,20p' file"],
		['python -c "print(x[3])"', 'python -c "print(x[3])"'],
		["npx tsc --noEmit 2>&1 | head -40", "npx tsc --noEmit 2>&1 | head -#"],
		["ls -la", "ls -la"],
		["", ""],
	])("templateizeCommand(%j) → %j", (cmd, want) => {
		expect(templateizeCommand(cmd as string)).toBe(want as string);
		// 幂等: 折叠结果再过一次不变(模板 key 自身可再入本函数)
		expect(templateizeCommand(templateizeCommand(cmd as string))).toBe(templateizeCommand(cmd as string));
	});

	it("templateizeCommand: 2>&1 重定向保持原样(含尾随分隔符)", () => {
		expect(templateizeCommand("cmd 2>&1")).toBe("cmd 2>&1");
		expect(templateizeCommand("cmd 2>&1; tail -3")).toBe("cmd 2>&1; tail -#");
		expect(templateizeCommand("cmd 2> /tmp/x1.log")).toBe("cmd 2> /tmp/x#.log");
	});

	it("buildRepeatCall(Bash): 模板 key + 具体展示; 关折叠退回具体命令; 白名单/非法输入 null", () => {
		const a = buildRepeatCall("Bash", {
			command: "cat > /tmp/setcheck116.go <<'EOF' x EOF; go run /tmp/setcheck116.go",
		});
		const b = buildRepeatCall("Bash", {
			command: "cat > /tmp/setcheck117.go <<'EOF' x EOF; go run /tmp/setcheck117.go",
		});
		expect(a?.axis).toBe("bash");
		expect(a?.match).toBe("template");
		expect(a?.key).toBe(b?.key); // 参数化重复归一到同一 key
		expect(a?.display).toContain("setcheck116.go"); // 展示仍是具体调用
		expect(a?.args).toEqual({ command: a?.display }); // 短命令不截断
		// 无易变 token: key = 具体命令, match=exact(与旧行为一致)
		const exact = buildRepeatCall("Bash", { command: "ls   -la\n/tmp" });
		expect(exact?.match).toBe("exact");
		expect(exact?.key).toBe("bash:ls -la /tmp");
		expect(buildRepeatCall("Bash", { command: "ls -la" }, { templating: false })?.key).toBe("bash:ls -la");
		expect(buildRepeatCall("Bash", { command: "git status" })).toBeNull(); // 白名单
		expect(buildRepeatCall("Bash", {})).toBeNull();
		expect(buildRepeatCall("Bash", undefined)).toBeNull();
	});

	it("buildRepeatCall(只读): 白名单实参归一 + 别名一致 + 未知 key 不串 + 非白名单 null", () => {
		const read = buildRepeatCall("Read", { file_path: "/app/env/envValues.go", offset: 19, limit: 25 });
		expect(read?.axis).toBe("readonly");
		expect(read?.tool).toBe("Read");
		expect(read?.match).toBe("readonly");
		expect(read?.display).toBe("file_path=/app/env/envValues.go limit=25 offset=19");
		expect(read?.args).toEqual({ file_path: "/app/env/envValues.go", limit: 25, offset: 19 });
		// 双端一致: tool_call 是校验后实参(file_path), tool_execution_start 是原始实参(可能是 path 别名)
		const alias = buildRepeatCall("Read", { path: "/app/env/envValues.go", offset: 19, limit: 25 });
		expect(alias?.key).toBe(read?.key);
		// 未知 key(原始实参里的杂项)不参与 key
		expect(buildRepeatCall("Read", { file_path: "/app/env/envValues.go", offset: 19, limit: 25, junk: 1 })?.key).toBe(
			read?.key,
		);
		// 不同区间 = 不同 key; 缺 file_path = 不计数
		expect(buildRepeatCall("Read", { file_path: "/app/env/envValues.go", offset: 20, limit: 25 })?.key).not.toBe(
			read?.key,
		);
		expect(buildRepeatCall("Read", { offset: 19 })).toBeNull();
		// 其它只读工具同样计数; Edit/Write 永不计数(写操作不阻断)
		expect(buildRepeatCall("grep", { pattern: "foo", path: "/app" })?.tool).toBe("grep");
		expect(buildRepeatCall("ls", { path: "/app" })?.key).toBe('readonly:ls:[["path","/app"]]');
		expect(buildRepeatCall("Edit", { file_path: "x", old_string: "a", new_string: "b" })).toBeNull();
		expect(buildRepeatCall("Write", { file_path: "x", content: "y" })).toBeNull();
		// 回滚开关: readonly=off 时只读轴整体不计数
		expect(buildRepeatCall("Read", { file_path: "/a.go" }, { readonly: false })).toBeNull();
	});

	it("buildRepeatCall(只读): 空实参/大小写归一/类型不归一的边界口径", () => {
		// ls 不带实参是合法形态: key 稳定 + display 用占位短语(文案不留空反引号)
		const ls = buildRepeatCall("ls", {});
		expect(ls?.key).toBe("readonly:ls:[]");
		expect(ls?.display).toBe("(default arguments)");
		expect(ls?.args).toEqual({});
		// 工具名大小写不敏感(key 归一), 展示名取规范名
		expect(buildRepeatCall("READ", { file_path: "/a.go" })?.key).toBe(
			buildRepeatCall("read", { file_path: "/a.go" })?.key,
		);
		expect(buildRepeatCall("READ", { file_path: "/a.go" })?.tool).toBe("Read");
		// 已接受口径: 数字字符串与数字视为不同 key —— 保守优先, 只影响合并不影响安全
		expect(buildRepeatCall("Read", { file_path: "/a.go", offset: "19" })?.key).not.toBe(
			buildRepeatCall("Read", { file_path: "/a.go", offset: 19 })?.key,
		);
	});

	it("buildRepeatCall: 超长实参截断(展示 80 / args 300)", () => {
		const long = `echo ${"x".repeat(400)}`;
		const call = buildRepeatCall("Bash", { command: long });
		expect((call?.display ?? "").length).toBe(81); // 80 + 省略号
		expect(String(call?.args.command).length).toBe(301);
		expect(String(call?.args.command).endsWith("…")).toBe(true);
	});

	it("outputFingerprint: 换行压缩 + 全量定长摘要(非前缀截断)", () => {
		expect(outputFingerprint("a\n\n\n\n\n\nb")).toBe(outputFingerprint("a\n\nb"));
		expect(outputFingerprint("a\n\nb")).not.toBe(outputFingerprint("a b"));
		// 指纹参与执行准入, 不能只看前 512 字节 —— 前 512 相同/之后分叉必须判为"不重复"。
		const head = "x".repeat(600);
		expect(outputFingerprint(`${head}A`)).not.toBe(outputFingerprint(`${head}B`));
		// 定长(双 32 位摘要 + 长度), 与输出体量无关
		expect(outputFingerprint("y".repeat(100000)).length).toBeLessThan(24);
	});

	// ── 易变片段归一(硬闸配套) ─────────────────────────────────────

	it("normalizeOutputForFingerprint: 时间戳/耗时/hex id 归一(含 npm 下划线形态)", () => {
		// 归一形态逐字锁定(占位符): 只动易变片段, 其余字节保持
		expect(normalizeOutputForFingerprint("done at 2026-09-22T22:21:11.861Z in 1.23s")).toBe("done at <ts> in <dur>");
		expect(normalizeOutputForFingerprint("2026-09-22 22:21:11 start")).toBe("<ts> start");
		expect(normalizeOutputForFingerprint("id=deadbeefcafe1234")).toBe("id=<id>");
		// 典型形态: npm debug 日志路径里只有时间戳在变 → 归一后必须同指纹(整条路径不归一)
		const a =
			"npm error A complete log of this run can be found in: /root/.npm/_logs/2026-09-22T22_21_11_861Z-debug-0.log";
		const b =
			"npm error A complete log of this run can be found in: /root/.npm/_logs/2026-09-23T09_03_44_120Z-debug-0.log";
		expect(outputFingerprint(a)).toBe(outputFingerprint(b));
		// ISO 时间戳 / 耗时 / hex id
		expect(outputFingerprint("done at 2026-09-22T22:21:11.861Z")).toBe(
			outputFingerprint("done at 2026-09-23T01:02:03.000Z"),
		);
		expect(outputFingerprint("ok in 1.23s")).toBe(outputFingerprint("ok in 9.87s"));
		expect(outputFingerprint("id=deadbeefcafe1234")).toBe(outputFingerprint("id=0123456789abcdef"));
	});

	it("normalizeOutputForFingerprint: 承载状态的内容不归一(收窄口径)", () => {
		// 小数: 覆盖率/版本号/速率 —— 曾被 \b\d+\.\d+\b 抹平
		expect(outputFingerprint("coverage 85.5%")).not.toBe(outputFingerprint("coverage 72.1%"));
		expect(outputFingerprint("version 1.2.0 installed")).not.toBe(outputFingerprint("version 1.10.0 installed"));
		// 纯数字 ≥8 位: 字节数/计数 —— 曾被 [0-9a-f]{8,} 抹平
		expect(outputFingerprint("size 10485760 bytes")).not.toBe(outputFingerprint("size 20971520 bytes"));
		// 整条临时路径: 不同文件 —— 曾被 /tmp/... 规则抹平
		expect(outputFingerprint("see /tmp/a/report.html")).not.toBe(outputFingerprint("see /tmp/a/other.html"));
		// 用例数/退出码/行号
		expect(outputFingerprint("3 passed")).not.toBe(outputFingerprint("4 passed"));
		expect(outputFingerprint("exit: 127")).not.toBe(outputFingerprint("exit: 1"));
		expect(outputFingerprint("error TS5058: line 12")).not.toBe(outputFingerprint("error TS5058: line 13"));
	});

	it("tailRunLength: 尾部连续相同数(硬闸 reason 的计数轴)", () => {
		expect(tailRunLength([])).toBe(0);
		expect(tailRunLength(["x"])).toBe(1);
		expect(tailRunLength(["a", "b", "b", "b"])).toBe(3);
		expect(tailRunLength(["b", "b", "a"])).toBe(1);
	});

	it("shouldBlockAttempt: 前 blockAt-1 次归一后一致才成立; 输出在变不成立; 0/1=关", () => {
		const st = (count: number, tail: string[]) => ({ count, tail });
		expect(shouldBlockAttempt(st(2, ["x", "x"]), 3)).toBe(true); // 第 3 次尝试: 前 2 次同为 x
		expect(shouldBlockAttempt(st(2, ["x", "y"]), 3)).toBe(false); // 前 2 次不同 → 不算零信息重复
		expect(shouldBlockAttempt(st(1, ["x"]), 3)).toBe(false); // 只执行过 1 次
		expect(shouldBlockAttempt(st(3, ["x", "y", "x"]), 3)).toBe(false); // 只看最近 blockAt-1 次
		expect(shouldBlockAttempt(st(3, ["y", "x", "x"]), 3)).toBe(true);
		expect(shouldBlockAttempt(st(2, ["x", "x"]), 0)).toBe(false); // 0 = 关闭硬闸
		expect(shouldBlockAttempt(st(0, []), 1)).toBe(false); // 1 = 非法(否则首次调用即被拒)
		expect(shouldBlockAttempt(st(3, ["x", "x", "x"]), 4)).toBe(true); // blockAt=4: 前 3 次一致
		expect(shouldBlockAttempt(st(2, ["x", "x"]), 4)).toBe(false);
	});

	it("文案 block/fuse: JSON payload(结构化阻断) + 未执行事实 + 继续任务出口; 熔断两档措辞", () => {
		const info = {
			tool: "Bash",
			match: "exact" as const,
			args: { command: "npx tsc --noEmit" },
			count: 5,
			blockedTimes: 1,
		};
		const block = JSON.parse(buildBlockReason(info)) as Record<string, unknown>;
		expect(block.error).toBe("DUPLICATE_CALL_BLOCKED");
		expect(block.tool).toBe("Bash");
		expect(block.match).toBe("exact");
		expect(block.args).toEqual({ command: "npx tsc --noEmit" });
		expect(block.count).toBe(5);
		expect(block.blocked_times).toBe(1);
		expect(block.stopping).toBeUndefined();
		const instruction = String(block.instruction);
		expect(instruction).toContain("This call was not executed");
		expect(instruction).toContain("5 times in a row");
		expect(instruction).toContain("Do not resend it with the same arguments");
		expect(instruction).toContain("continue the task with a different action");
		// 单数形态(BLOCK_AT=2 可达)
		expect(
			String((JSON.parse(buildBlockReason({ ...info, count: 1 })) as { instruction: string }).instruction),
		).toContain("1 time in a row");
		// 文案出口原则: 不引导"停下报告"
		for (const banned of ["report the blocker", "and stop", "stop repeating", "Stop and reflect"]) {
			expect(instruction).not.toContain(banned);
		}
		// 通用性防回退锁:提醒文案必须任务无关(负面词表)
		for (const banned of ["compile", "executable", "pair", "PASS/FAIL", "benchmark"]) {
			expect(instruction).not.toContain(banned);
		}

		const fuse = JSON.parse(buildFuseReason({ ...info, blockedTimes: 8 })) as Record<string, unknown>;
		expect(fuse.stopping).toBe(false);
		expect(String(fuse.instruction)).toContain("blocked 8 times in a row with no change in output");
		// 首次熔断只承诺"再发将停止"(terminate 是整批一致语义, 混批时不生效, 不能先宣称已停止)
		expect(String(fuse.instruction)).toContain("If it is sent again unchanged, this run will be stopped.");
		expect(String(fuse.instruction)).not.toContain("is being stopped now");
		const aborting = JSON.parse(buildFuseReason({ ...info, blockedTimes: 9 }, true)) as Record<string, unknown>;
		expect(aborting.stopping).toBe(true);
		expect(String(aborting.instruction)).toContain("This run is being stopped now.");
	});

	it("文案 match=template/readonly: 事实不宣称'同一命令'; 出口同'继续任务'", () => {
		const templated = buildRepeatFollowUp("template", "streak", 3, "cat > /tmp/setcheck4.go <<'EOF' … EOF", "Bash");
		expect(templated).toContain("differ only in volatile arguments");
		expect(templated).toContain("3 times in the current streak");
		expect(templated).toContain("change the approach");
		const templatedSession = buildRepeatFollowUp("template", "session", 32, "head -# f", "Bash");
		expect(templatedSession).toContain("matches 32 runs in this session");
		const readStreak = buildRepeatFollowUp("readonly", "streak", 3, "file_path=/app/a.go offset=19 limit=25", "Read");
		expect(readStreak).toContain("`Read` call");
		expect(readStreak).toContain("returned identical content 3 times in the current streak");
		expect(readStreak).toContain("repeating it will not produce new information");
		expect(readStreak).toContain("a different file, a different range, or a different tool");
		const readSession = buildReadOnlyFollowUp(8, "grep", "pattern=foo path=/app", "session");
		expect(readSession).toContain("8 times in this session");
		// block instruction 的只读档带工具名(复核: 不再固定写 "read call", grep/find/ls 同样精确)
		const grepBlock = JSON.parse(
			buildBlockReason({ tool: "grep", match: "readonly", args: { pattern: "foo" }, count: 2, blockedTimes: 1 }),
		) as { instruction: string };
		expect(grepBlock.instruction).toContain("the same grep call has already returned identical output");
		expect(grepBlock.instruction).not.toContain("read call");
		const lsBlock = JSON.parse(
			buildBlockReason({ tool: "ls", match: "readonly", args: {}, count: 3, blockedTimes: 1 }),
		) as { instruction: string };
		expect(lsBlock.instruction).toContain("the same ls call has already returned identical output");
		// exact 档逐字复用既有两条(零回归)
		expect(buildRepeatFollowUp("exact", "streak", 3, "ls -la")).toBe(buildRuleAFollowUp(3, "ls -la"));
		expect(buildRepeatFollowUp("exact", "session", 8, "ls -la")).toBe(buildRuleBFollowUp(8, "ls -la"));
		expect(buildTemplateFollowUp(3, "x", "streak")).toContain("x");
		// 通用性防回退锁:新增两条同样不得出现行为特化词
		for (const banned of ["loop script", "PASS/FAIL", "parameter matrix", "compile", "executable", "test"]) {
			expect(templated).not.toContain(banned);
			expect(readStreak).not.toContain(banned);
		}
	});

	it("阻断后二次提醒: 反思 + 换做法继续任务; 不含'停下报告'引导", () => {
		const text = buildBlockedReflection();
		expect(text).toContain("You sent the same call again after it was blocked");
		expect(text).toContain("continue the task with a different action");
		for (const banned of ["report the blocker", "and stop", "stop repeating", "Stop and reflect"]) {
			expect(text).not.toContain(banned);
		}
	});

	it("isProgressToolName: Edit/Write(大小写不敏感) 才算进展", () => {
		expect(isProgressToolName("Edit")).toBe(true);
		expect(isProgressToolName("write")).toBe(true);
		expect(isProgressToolName("Bash")).toBe(false);
		expect(isProgressToolName(undefined)).toBe(false);
	});

	it("extractOutputText 真实事件形态(content 块, 无数字 exitCode)", () => {
		expect(extractOutputText({ content: [{ type: "text", text: "ok" }] })).toBe("ok");
		expect(extractOutputText("raw")).toBe("raw");
		expect(extractOutputText({ content: [{ type: "other" }] })).toBe("");
	});

	it("decideRepeat: 连发 ≥3 且段内输出一致 → rule-a", () => {
		expect(decideRepeat(stats({ consecutive: 3, streakUniform: true, count: 3 }), 0, 0, T)).toBe("a");
	});
	it("decideRepeat: 连发但输出变化 → 不 fire(慢性迭代不算零信息)", () => {
		expect(decideRepeat(stats({ consecutive: 5, streakUniform: false, count: 5 }), 0, 0, T)).toBe(null);
	});
	it("decideRepeat: 全 run ≥8 且近 3 次一致 → rule-b", () => {
		expect(decideRepeat(stats({ count: 8, tailUniform: true, consecutive: 1 }), 0, 0, T)).toBe("b");
	});
	it("decideRepeat: rule-b 近 3 次不一致 → 不 fire", () => {
		expect(decideRepeat(stats({ count: 12, tailUniform: false, consecutive: 1 }), 0, 0, T)).toBe(null);
	});
	it("decideRepeat: rule-a 优先于 rule-b(同时满足只发 a)", () => {
		expect(decideRepeat(stats({ consecutive: 3, count: 8, tailUniform: true }), 0, 0, T)).toBe("a");
	});
	it("decideRepeat: 同段已 fire → 段内静默(segmentFired)", () => {
		expect(decideRepeat(stats({ consecutive: 6, segmentFired: true }), 0, 0, T)).toBe(null);
	});
	it("decideRepeat: 每命令 rule-a 至多 2 段", () => {
		expect(decideRepeat(stats({ consecutive: 3, ruleAFiredSegments: 2 }), 0, 0, T)).toBe(null);
	});
	it("decideRepeat: rule-b 每命令一次", () => {
		expect(decideRepeat(stats({ count: 20, tailUniform: true, ruleBFired: true }), 0, 0, T)).toBe(null);
	});
	it("decideRepeat: run 注入软上限只压 a/b", () => {
		expect(decideRepeat(stats({ consecutive: 3 }), 4, 0, T)).toBe(null);
		expect(decideRepeat(stats({ count: 8, tailUniform: true }), 4, 0, T)).toBe(null);
	});

	// ── rule-c 阶梯升级 ─────────────────────────────────────

	it("decideRepeat: count 达 32 / 128 且近 3 次一致 → rule-c 逐档", () => {
		const c1 = stats({ count: 32, tailUniform: true, ruleBFired: true, escalationsFired: 0 });
		expect(decideRepeat(c1, 4, 0, T)).toBe("c");
		const c2 = stats({ count: 128, tailUniform: true, ruleBFired: true, escalationsFired: 1 });
		expect(decideRepeat(c2, 4, 0, T)).toBe("c");
	});
	it("decideRepeat: rule-c 不受 maxInjects 约束(预算烧尽仍升档)", () => {
		expect(decideRepeat(stats({ count: 32, tailUniform: true, ruleBFired: true }), 99, 0, T)).toBe("c");
	});
	it("decideRepeat: rule-c 阶段推进后不再回声(escalationsFired)", () => {
		expect(
			decideRepeat(stats({ count: 32, tailUniform: true, ruleBFired: true, escalationsFired: 1 }), 0, 0, T),
		).toBe(null);
	});
	it("decideRepeat: rule-c 近 3 次不一致 → 不 fire", () => {
		expect(decideRepeat(stats({ count: 40, tailUniform: false }), 0, 0, T)).toBe(null);
	});
	it("decideRepeat: rule-c run 独立预算耗尽 → 不 fire", () => {
		expect(decideRepeat(stats({ count: 200, tailUniform: true, ruleBFired: true }), 0, T.maxEscalations, T)).toBe(
			null,
		);
	});
	it("decideRepeat: escalateAt 空(关档) → rule-c 永不 fire", () => {
		expect(
			decideRepeat(stats({ count: 500, tailUniform: true, ruleBFired: true }), 0, 0, { ...T, escalateAt: [] }),
		).toBe(null);
	});

	it("parseEscalateAt: 默认 32/128; 空串关档; 非法项丢弃; 升序去重; 严格整数", () => {
		expect(parseEscalateAt(undefined)).toEqual([32, 128]);
		expect(parseEscalateAt("")).toEqual([]);
		expect(parseEscalateAt(" , ")).toEqual([]);
		expect(parseEscalateAt("50")).toEqual([50]);
		expect(parseEscalateAt("128,32")).toEqual([32, 128]);
		expect(parseEscalateAt("32,32,abc,-5,0")).toEqual([32]);
		// 严格: parseInt("3O")=3 / "32;128"=32 这类部分解析不再放行。
		expect(parseEscalateAt("128,3O")).toEqual([128]);
		expect(parseEscalateAt("32;128")).toEqual([]);
		expect(parseEscalateAt("0,32")).toEqual([32]);
		expect(parseEscalateAtDetailed("128,3O").invalid).toEqual(["3O"]);
		expect(parseEscalateAtDetailed("32;128").invalid).toEqual(["32;128"]);
	});

	it("isTimeoutResult 只认工具层超时文案(rule-timeout 增补)", () => {
		// ms 对齐后的秒级可读形态
		expect(
			isTimeoutResult({ content: [{ type: "text", text: "Command timed out after 2m 0s" }], isError: true }),
		).toBe(true);
		expect(isTimeoutResult("Command timed out after 5s")).toBe(true);
		expect(isTimeoutResult("Command timed out after 1h 0m 0s")).toBe(true);
		expect(isTimeoutResult("Command timed out after 1d 0h 0m")).toBe(true);
		expect(isTimeoutResult("Command timed out after ?")).toBe(true); // 残缺形态照认
		// 旧秒制文案(历史结果/自定义 ops)仍识别
		expect(isTimeoutResult("Command timed out after 600 seconds")).toBe(true);
		expect(isTimeoutResult("Command timed out after undefined seconds")).toBe(true); // 旧文案 bug 形态也识别(过渡期)
		expect(isTimeoutResult("bash: command not found")).toBe(false);
		expect(isTimeoutResult(null)).toBe(false);
		// 修正: 尾部锚定 —— 失败输出中段引用该字面量(修超时测试时, 期望文案混进失败输出)不误计。
		expect(isTimeoutResult('assert log "Command timed out after 600 seconds" present\nexit 1')).toBe(false);
		expect(isTimeoutResult("Command timed out after 600 seconds  ")).toBe(true); // 尾随空白容忍
		expect(isTimeoutResult("Command timed out after 5s trailing")).toBe(false);
	});

	it("buildTimeoutFollowUp 序数: 2→second / 3→third / 其余 nth(修正)", () => {
		expect(buildTimeoutFollowUp(2)).toContain("second execution timeout");
		expect(buildTimeoutFollowUp(3)).toContain("third execution timeout");
		expect(buildTimeoutFollowUp(4)).toContain("4th execution timeout");
	});

	it("文案 rule-timeout: N 次超时事实 + 两个普适出口(时限内完成/不同步等待); 无任务特化词", () => {
		const s = buildTimeoutFollowUp(2);
		expect(s).toContain("execution timeout in this session");
		expect(s).toContain("finish within the limit"); // 出口一
		expect(s).toContain("background"); // 出口二(异步化)
		for (const banned of ["compile", "executable", "pair", "case", "PASS/FAIL"]) {
			expect(s).not.toContain(banned);
		}
	});

	it("wrapSystemReminder: 开/闭标签各占一行", () => {
		expect(wrapSystemReminder("hello")).toBe("<system-reminder>\nhello\n</system-reminder>");
	});

	it("文案: 次数+无新信息事实+两个普适出口; 无行为特化词(通用化修订)", () => {
		expect(buildRuleAFollowUp(3, "ls -la")).toContain("run 3 times in the current streak with identical output");
		expect(buildRuleAFollowUp(3, "ls -la")).toContain("identical output");
		expect(buildRuleAFollowUp(3, "ls -la")).toContain("take the current output as your answer"); // 出口一: 接受继续
		expect(buildRuleAFollowUp(3, "ls -la")).toContain("change the approach"); // 出口二: 改变做法
		// rule-a 也点名命令, 长上下文/压缩后 "this command" 不再指代不明。
		expect(buildRuleAFollowUp(3, "grep -rn foo")).toContain("grep -rn foo");
		expect(buildRuleBFollowUp(8, "ls -la")).toContain("ls -la");
		expect(buildRuleBFollowUp(8, "ls -la")).toContain("8 times in this session");
		expect(buildRuleBFollowUp(8, "ls -la")).toContain("Accept the current output as your answer");
		// 刻意不出现的任务特化词(通用性防回退锁:文案必须任务无关)
		for (const banned of ["loop script", "PASS/FAIL", "parameter matrix", "compile", "executable", "test"]) {
			expect(buildRuleAFollowUp(3, "x")).not.toContain(banned);
			expect(buildRuleBFollowUp(8, "x")).not.toContain(banned);
		}
	});
});

// ── 端到端(fake pi; 事件流 → 埋点/注入) ────────────────────────────────────────

interface FakeApi {
	on: (e: string, h: (e: any, c?: any) => any) => void;
	sendMessage: (c: any, o: any) => void;
}

function makeFakePi() {
	const handlers = new Map<string, (e: any) => any>();
	const sends: Array<{ content: string; customType: string; options: { deliverAs?: string; triggerTurn?: boolean } }> =
		[];
	const logs: string[] = [];
	const pi = {
		on: (e: string, h: (e: any) => any) => handlers.set(e, h),
		sendMessage: (
			c: { customType: string; content: Array<{ text?: string }> },
			o: { deliverAs?: string; triggerTurn?: boolean },
		) => {
			sends.push({ customType: c.customType, content: c.content?.[0]?.text ?? "", options: o });
		},
	} as FakeApi;
	return {
		pi,
		emit: (e: string, ev: any) => handlers.get(e)?.(ev),
		sends,
		logger: (l: string) => logs.push(l),
		logs,
	};
}

function bashEvent(pi: ReturnType<typeof makeFakePi>, id: string, cmd: string, output: string) {
	pi.emit("tool_execution_start", { toolName: "Bash", toolCallId: id, args: { command: cmd } });
	pi.emit("tool_execution_end", {
		toolName: "Bash",
		toolCallId: id,
		result: { content: [{ type: "text", text: output }] },
	});
}

/** 硬闸探测: 真实 tool_call 事件形态(字段名 input, 见 types.ts ToolCallEventBase), 返回 handler 的 block 结果。 */
function attemptCall(pi: ReturnType<typeof makeFakePi>, id: string, cmd: string) {
	return pi.emit("tool_call", { toolName: "Bash", toolCallId: id, input: { command: cmd } });
}

/** 只读工具事件(真实形态: tool_call 用 input, start/end 用 args/result)。 */
function readEvent(
	pi: ReturnType<typeof makeFakePi>,
	id: string,
	input: Record<string, unknown>,
	output: string,
	isError = false,
) {
	pi.emit("tool_execution_start", { toolName: "Read", toolCallId: id, args: input });
	pi.emit("tool_execution_end", {
		toolName: "Read",
		toolCallId: id,
		result: { content: [{ type: "text", text: output }] },
		isError,
	});
}

/** 只读硬闸探测(Read)。 */
function attemptRead(pi: ReturnType<typeof makeFakePi>, id: string, input: Record<string, unknown>) {
	return pi.emit("tool_call", { toolName: "Read", toolCallId: id, input });
}

/** 解析 block/fuse 的 JSON reason。 */
function parseReason(reason: unknown): Record<string, any> {
	return JSON.parse(String(reason)) as Record<string, any>;
}

describe("repeat-guard attach(端到端)", () => {
	let restoreEnv: () => void;
	beforeEach(() => {
		restoreEnv = stashRepeatGuardEnv();
	});
	afterEach(() => {
		restoreEnv();
	});

	it("连发 3 次同输出 → rule-a 注入一次(第 3 次 end 时); 第 4 次不再注入(同段静默)", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		bashEvent(f, "1", "ls -la", "out");
		bashEvent(f, "2", "ls -la", "out");
		bashEvent(f, "3", "ls -la", "out");
		bashEvent(f, "4", "ls -la", "out");
		expect(f.sends.length).toBe(1);
		expect(f.sends[0].customType).toBe("repeatGuard:consecutive-duplicate");
		expect(f.sends[0].content).toContain("run 3 times in the current streak with identical output");
		expect(f.logs.filter((l) => l.includes("rule=consecutive")).length).toBe(1);
	});

	it("注入选项 = steer + triggerTurn(模型持续吐 toolCall 时下一次 LLM 调用前送达)", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		bashEvent(f, "1", "ls -la", "x");
		bashEvent(f, "2", "ls -la", "x");
		bashEvent(f, "3", "ls -la", "x");
		expect(f.sends).toHaveLength(1);
		// followUp 只在内层循环退出(无 toolCall)时 drain, 重复循环场景永不送达 → 必须 steer。
		expect(f.sends[0].options).toEqual({ deliverAs: "steer", triggerTurn: true });
	});

	it("注入文案 = <system-reminder> 包裹(四条规则同一形态)", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		bashEvent(f, "1", "ls -la", "x");
		bashEvent(f, "2", "ls -la", "x");
		bashEvent(f, "3", "ls -la", "x");
		expect(f.sends[0].content).toBe(`${wrapSystemReminder(buildRuleAFollowUp(3, "ls -la"))}`);
		// 包裹形态: 首行开标签 + 换行, 末行闭标签。
		expect(f.sends[0].content.startsWith("<system-reminder>\n")).toBe(true);
		expect(f.sends[0].content.endsWith("\n</system-reminder>")).toBe(true);
	});

	it("rule-c: 同命令同输出 40 次 → a(3) → b(8) → c(32, 独立预算; 第 4 次不因 maxInjects=4 静音)", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		for (let i = 1; i <= 40; i++) bashEvent(f, `${i}`, "grep -rn foo", "same");
		// a@3 + b@8 = runInjects 打满 4? 否: a/b 共 2 次, runInjects=2 < 4; c@32 走独立预算。
		expect(f.sends.map((s) => s.customType)).toEqual([
			"repeatGuard:consecutive-duplicate",
			"repeatGuard:repeated-command",
			"repeatGuard:escalation",
		]);
		expect(f.logs.some((l) => l.includes("rule=escalation stage=0"))).toBe(true);
		expect(f.sends[2].content).toContain("32 times in this session");
	});

	it("rule-c: 200 次同输出 → 追加 stage=1(128); 且阶梯不连档", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		for (let i = 1; i <= 200; i++) bashEvent(f, `${i}`, "grep -rn foo", "same");
		const escalations = f.logs.filter((l) => l.includes("rule=escalation"));
		expect(escalations.map((l) => l.match(/stage=(\d+)/)?.[1])).toEqual(["0", "1"]);
		expect(f.sends.filter((s) => s.customType === "repeatGuard:escalation")).toHaveLength(2);
	});

	it("rule-c: run 独立预算 maxEscalations=1 → 只升一档", () => {
		process.env.LINGCODE_REPEAT_GUARD_MAX_ESCALATIONS = "1";
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		for (let i = 1; i <= 200; i++) bashEvent(f, `${i}`, "grep -rn foo", "same");
		expect(f.sends.filter((s) => s.customType === "repeatGuard:escalation")).toHaveLength(1);
		expect(f.logs.filter((l) => l.includes("rule=escalation")).length).toBe(1);
	});

	it("rule-c: ESCALATE_AT 空串 → 关档(a/b 照常)", () => {
		process.env.LINGCODE_REPEAT_GUARD_ESCALATE_AT = "";
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		for (let i = 1; i <= 40; i++) bashEvent(f, `${i}`, "grep -rn foo", "same");
		expect(f.sends.some((s) => s.customType === "repeatGuard:escalation")).toBe(false);
		expect(f.sends.some((s) => s.customType === "repeatGuard:consecutive-duplicate")).toBe(true);
	});

	it("rule-c: 输出在变(近 3 次不一致) → 不升级", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		for (let i = 1; i <= 40; i++) bashEvent(f, `${i}`, "grep -rn foo", `out-${i}`);
		expect(f.sends.some((s) => s.customType === "repeatGuard:escalation")).toBe(false);
	});

	it("rule-c: tailUniform 晚成立(32..127 输出在变) → 只发最深档, 不吞阶", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		// count 1..130 输出每次不同(tailUniform 不成立); 131..135 锁死一致 —— 首次可升级时 count 已跨 32 与 128。
		for (let i = 1; i <= 130; i++) bashEvent(f, `v${i}`, "grep -rn foo", `out-${i}`);
		for (let i = 131; i <= 135; i++) bashEvent(f, `s${i}`, "grep -rn foo", "same");
		const escalations = f.logs.filter((l) => l.includes("rule=escalation"));
		expect(escalations).toHaveLength(1);
		expect(escalations[0]).toContain("stage=1"); // 最深可达档, 不是 stage=0 之后静音
		expect(f.sends.filter((s) => s.customType === "repeatGuard:escalation")).toHaveLength(1);
	});

	it("白名单透明: ls / git status 交替仍在第 3 次计入执行时 fire, 但文案不宣称相邻(修正)", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		bashEvent(f, "1", "ls -la", "same");
		bashEvent(f, "2", "git status", "clean");
		bashEvent(f, "3", "ls -la", "same");
		bashEvent(f, "4", "git status", "clean");
		bashEvent(f, "5", "ls -la", "same");
		// 断段修法会把早期提醒推迟到第 8 次(rule-b) —— 认定矫枉过正, 改为保留透明语义 + 只修措辞。
		expect(f.sends.filter((s) => s.customType === "repeatGuard:consecutive-duplicate")).toHaveLength(1);
		expect(f.sends[0].content).toContain("run 3 times in the current streak with identical output");
		expect(f.sends[0].content).not.toContain("in a row");
	});

	it("rule-a 计数轴: 段断后重启计数, 文案声明为 current streak 而非 run 总数", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		// ls×2 → pwd(断段) → ls×3: 第 3 次 end 时 consecutive=3, run 总数 count=5
		bashEvent(f, "1", "ls -la", "same");
		bashEvent(f, "2", "ls -la", "same");
		bashEvent(f, "3", "pwd", "here");
		bashEvent(f, "4", "ls -la", "same");
		bashEvent(f, "5", "ls -la", "same");
		bashEvent(f, "6", "ls -la", "same");
		expect(f.sends).toHaveLength(1);
		expect(f.sends[0].content).toContain("run 3 times in the current streak");
		expect(f.sends[0].content).not.toContain("run 5 times"); // 不冒充 run 总数
	});

	it("ESCALATE_AT 含非法项 → 装载期显式告警, 不静默", () => {
		process.env.LINGCODE_REPEAT_GUARD_ESCALATE_AT = "128,3O";
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		const warn = f.logs.find((l) => l.includes("warn") && l.includes("ESCALATE_AT"));
		expect(warn).toBeDefined();
		expect(warn).toContain("3O");
		expect(warn).toContain("[128]"); // 生效值也一并打出
	});

	it('ESCALATE_AT 非空但无有效档位(" , ,") → 关档并告警', () => {
		process.env.LINGCODE_REPEAT_GUARD_ESCALATE_AT = " , ,";
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		const warn = f.logs.find((l) => l.includes("warn") && l.includes("rule-c disabled"));
		expect(warn).toBeDefined();
	});

	it("ESCALATE_AT 空串 = 有意关档, 不告警(文档口径)", () => {
		process.env.LINGCODE_REPEAT_GUARD_ESCALATE_AT = "";
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		expect(f.logs.filter((l) => l.includes("warn") && l.includes("ESCALATE_AT"))).toHaveLength(0);
	});

	it("数值 env 同族硬化: COUNT='1O' 不再解析成 1, 回落默认 8 并告警", () => {
		process.env.LINGCODE_REPEAT_GUARD_COUNT = "1O";
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		expect(f.logs.some((l) => l.includes("warn invalid numeric env") && l.includes("1O"))).toBe(true);
		for (let i = 1; i <= 7; i++) bashEvent(f, `${i}`, "ls -la", "same");
		expect(f.sends.some((s) => s.customType === "repeatGuard:repeated-command")).toBe(false);
		bashEvent(f, "8", "ls -la", "same"); // 默认阈值 8: 第 8 次才 fire
		expect(f.sends.filter((s) => s.customType === "repeatGuard:repeated-command")).toHaveLength(1);
	});

	it("delivered 埋点: 注入消息 message_start 时补一行; 其他 custom 不触", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		// 未注入前, 任何 custom 消息都不该被误认
		f.emit("message_start", { message: { role: "custom", customType: "other-plugin" } });
		expect(f.logs.filter((l) => l.includes("delivered"))).toHaveLength(0);
		bashEvent(f, "1", "ls -la", "x");
		bashEvent(f, "2", "ls -la", "x");
		bashEvent(f, "3", "ls -la", "x");
		expect(f.sends).toHaveLength(1);
		// 模拟 agent-loop 在 turn 边界把 steer 消息 push 进 context 时的 message_start
		f.emit("message_start", {
			message: { role: "custom", customType: "repeatGuard:consecutive-duplicate" },
		});
		expect(f.logs.filter((l) => l.includes("delivered")).length).toBe(1);
		expect(f.logs.find((l) => l.includes("delivered"))).toContain("customType=repeatGuard:consecutive-duplicate");
	});

	it("before_agent_start 注入循环控制条款(无 Harness 段退回末尾; 幂等; 无 systemPrompt 不动)", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		const r1 = f.emit("before_agent_start", { systemPrompt: "BASE" });
		expect(r1?.systemPrompt).toBe(`BASE\n- ${REPEAT_GUARD_REMINDER_BULLET}`);
		const r2 = f.emit("before_agent_start", { systemPrompt: r1?.systemPrompt });
		expect(r2).toBe(undefined); // 已含条款 → 不再追加
		const r3 = f.emit("before_agent_start", {});
		expect(r3).toBe(undefined); // 无 systemPrompt → 不动
	});

	it("连发但输出在变 → 不注入(慢性迭代豁免)", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		bashEvent(f, "1", "cargo build", "fail v1");
		bashEvent(f, "2", "cargo build", "fail v2");
		bashEvent(f, "3", "cargo build", "fail v3");
		expect(f.sends.length).toBe(0);
	});

	it("全 run 8 次近 3 次输出一致 → rule-b(第 8 次 end 时)", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		for (let i = 1; i <= 8; i++) bashEvent(f, `${i}`, "ls /workspace/", `same ${i <= 5 ? `v${i}` : "v6"}`);
		expect(f.sends.length).toBe(1);
		expect(f.sends[0].customType).toBe("repeatGuard:repeated-command");
		expect(f.sends[0].content).toContain("8 times");
	});

	it("git 白名单不计数", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		for (let i = 1; i <= 10; i++) bashEvent(f, `${i}`, "git add -A && git commit -m wip", "ok");
		expect(f.sends.length).toBe(0);
		expect(f.logs.filter((l) => l.includes("fire"))).toHaveLength(0);
	});

	it("observe 模式: 埋点打、注入不打", () => {
		process.env.LINGCODE_REPEAT_GUARD_OBSERVE = "1";
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		bashEvent(f, "1", "ls -la", "x");
		bashEvent(f, "2", "ls -la", "x");
		bashEvent(f, "3", "ls -la", "x");
		expect(f.sends.length).toBe(0);
		expect(f.logs.some((l) => l.includes("rule=consecutive"))).toBe(true);
	});

	it("LINGCODE_REPEAT_GUARD=off → 零事件处理零注入", () => {
		process.env.LINGCODE_REPEAT_GUARD = "off";
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		bashEvent(f, "1", "ls -la", "x");
		bashEvent(f, "2", "ls -la", "x");
		bashEvent(f, "3", "ls -la", "x");
		expect(f.sends.length).toBe(0);
		expect(f.logs.filter((l) => l.includes("fire"))).toHaveLength(0);
	});

	it("rule-timeout: 第 2 次超时 fire 一次; 第 3 次不再; 白名单命令超时也计入(烧墙钟无豁免)", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		const timeoutResult = { content: [{ type: "text", text: "Command timed out after 600 seconds" }] };
		const fire = (id: string, cmd: string) => {
			f.emit("tool_execution_start", { toolName: "Bash", toolCallId: id, args: { command: cmd } });
			f.emit("tool_execution_end", { toolName: "Bash", toolCallId: id, result: timeoutResult, isError: true });
		};
		fire("1", "git status"); // 白名单命令超时 —— 不豁免
		fire("2", "long-params-A"); // 变参异命令超时 —— run 级计数不问命令
		fire("3", "long-params-B");
		expect(f.sends.length).toBe(1);
		expect(f.sends[0].customType).toBe("repeatGuard:repeated-timeout");
		expect(f.sends[0].content).toContain("execution timeout");
		expect(f.logs.filter((l) => l.includes("rule=timeout")).length).toBe(1);
	});

	it("rule-timeout: 普通失败(isError 非 timeout 文案)不计数", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		for (const id of ["1", "2", "3"]) {
			f.emit("tool_execution_start", { toolName: "Bash", toolCallId: id, args: { command: `x ${id}` } });
			f.emit("tool_execution_end", {
				toolName: "Bash",
				toolCallId: id,
				result: { content: [{ type: "text", text: `error ${id}` }] },
				isError: true,
			});
		}
		expect(f.sends.filter((s) => s.customType === "repeatGuard:repeated-timeout").length).toBe(0);
	});

	it("before_agent_start 复位 run 级状态", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		bashEvent(f, "1", "ls -la", "x");
		bashEvent(f, "2", "ls -la", "x");
		bashEvent(f, "3", "ls -la", "x"); // fire 1 次
		expect(f.sends.length).toBe(1);
		bashEvent(f, "4", "ls -la", "x"); // 同段延续, 段已 fire → 静默
		expect(f.sends.length).toBe(1);
		f.emit("before_agent_start", {}); // 新 run: 计数全部清空
		bashEvent(f, "5", "ls -la", "x");
		bashEvent(f, "6", "ls -la", "x");
		expect(f.sends.length).toBe(1); // 新 run 只到 2 次, 未达 3 次阈值
		bashEvent(f, "7", "ls -la", "x"); // 新 run 第 3 次 → 再 fire
		expect(f.sends.length).toBe(2);
	});

	// ── 补测: attach 面边界 ────────────────────────────────────────────

	it("rule-a 两段封顶: 第 1/2 段各 fire 一次, 第 3 段静默(ruleAFiredSegments<2, e2e)", () => {
		process.env.LINGCODE_REPEAT_GUARD_COUNT = "100"; // 压高 rule-b, 本用例只看 rule-a 封顶
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		const seg = (ids: string[]) => {
			for (const id of ids) bashEvent(f, id, "ls -la", "x");
		};
		seg(["1", "2", "3"]); // 段一: fire
		bashEvent(f, "b", "echo hi", "y"); // 断段(其他命令)
		seg(["4", "5", "6"]); // 段二: fire(共 2 段)
		bashEvent(f, "b2", "echo hi", "y");
		seg(["7", "8", "9"]); // 段三: ruleAFiredSegments=2 → 静默
		expect(f.sends.filter((s) => s.customType === "repeatGuard:consecutive-duplicate")).toHaveLength(2);
		expect(f.logs.filter((l) => l.includes("rule=consecutive"))).toHaveLength(2);
	});

	it("maxInjects 软上限: 不同命令各自连发, 烧穿上限后全静默(e2e)", () => {
		process.env.LINGCODE_REPEAT_GUARD_MAX = "2";
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		for (const cmd of ["cmd-a", "cmd-b", "cmd-c"]) {
			for (const id of ["1", "2", "3"]) bashEvent(f, `${cmd}:${id}`, cmd, "same");
		}
		expect(f.sends).toHaveLength(2); // cmd-a/cmd-b 各 fire 一次后 runInjects=2, cmd-c 静默
		expect(f.logs.filter((l) => l.includes("fire"))).toHaveLength(2);
	});

	it("孤儿 end(无对应 start)→ no-op 不崩不计数", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		f.emit("tool_execution_end", {
			toolName: "Bash",
			toolCallId: "ghost",
			result: { content: [{ type: "text", text: "out" }] },
			isError: false,
		});
		f.emit("tool_execution_end", {
			toolName: "Bash",
			toolCallId: "ghost2",
			result: { content: [{ type: "text", text: "Command timed out after 600 seconds" }] },
			isError: true,
		});
		expect(f.sends).toHaveLength(0);
		// 后续正常序列不受污染: 3 次同输出照常 fire 恰一次
		bashEvent(f, "1", "ls -la", "x");
		bashEvent(f, "2", "ls -la", "x");
		bashEvent(f, "3", "ls -la", "x");
		expect(f.sends).toHaveLength(1);
	});

	it("非计数工具(Edit/Write)与缺实参的 Read 同形事件不计数", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		// Read 缺 file_path(非法/不完整实参) → buildRepeatCall 返回 null → 不计数(白名单要求可归一实参)
		for (const id of ["1", "2", "3"]) {
			f.emit("tool_execution_start", { toolName: "Read", toolCallId: id, args: { command: "same" } });
			f.emit("tool_execution_end", {
				toolName: "Read",
				toolCallId: id,
				result: { content: [{ type: "text", text: "same" }] },
				isError: false,
			});
		}
		// Edit/Write 永不计数(写操作不阻断; 只作为"进展"复位信号)
		for (const id of ["4", "5", "6"]) {
			f.emit("tool_execution_start", { toolName: "Edit", toolCallId: id, args: { file_path: "x.ts" } });
			f.emit("tool_execution_end", { toolName: "Edit", toolCallId: id, result: { content: [] }, isError: false });
		}
		expect(f.sends).toHaveLength(0);
		expect(f.logs.filter((l) => l.includes("fire"))).toHaveLength(0);
		expect(f.logs.filter((l) => l.includes("block "))).toHaveLength(0);
	});

	it("并行乱序 end(两命令完成交错)→ 断段保守, 不 fire", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		// 同一并行 batch 里两个任务完成序交错: lastKey 每次都变, consecutive 各自保持 1 → 连发永远组不成段
		const order: Array<[string, string]> = [
			["1", "cmd-a"],
			["2", "cmd-b"],
			["3", "cmd-a"],
			["4", "cmd-b"],
			["5", "cmd-a"],
		];
		for (const [id, cmd] of order) bashEvent(f, id, cmd, "out");
		expect(f.sends).toHaveLength(0);
		expect(f.logs.filter((l) => l.includes("fire"))).toHaveLength(0);
	});

	// ── 硬闸: 第 3 次重复调用执行前 block + 熔断 ────────────────────

	it("硬闸: 第 4 次同命令同输出 → block(前 3 次放行); 被 block 不执行不改计数", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		for (const id of ["1", "2", "3"]) {
			expect(attemptCall(f, id, "npx tsc --noEmit")).toBe(undefined); // 前 3 次尝试放行(默认 BLOCK_AT=4)
			bashEvent(f, id, "npx tsc --noEmit", "error TS5058");
		}
		const r = attemptCall(f, "4", "npx tsc --noEmit"); // 第 4 次: 前 3 次同输出 → block
		expect(r?.block).toBe(true);
		expect(r?.terminate).toBeUndefined();
		const payload = parseReason(r?.reason);
		expect(payload.error).toBe("DUPLICATE_CALL_BLOCKED");
		expect(payload.tool).toBe("Bash");
		expect(payload.match).toBe("exact");
		expect(payload.count).toBe(3);
		expect(payload.blocked_times).toBe(1);
		expect(payload.args).toEqual({ command: "npx tsc --noEmit" });
		expect(String(payload.instruction)).toContain("the same call has already produced identical output 3 times");
		expect(
			f.logs.some((l) => l.includes("block cmd_head=") && l.includes("executed=3") && l.includes("identical=3")),
		).toBe(true);
		// 被 block 无执行结果 → count 保持 3: 再试仍 block(计数继续累加)
		const r2 = attemptCall(f, "5", "npx tsc --noEmit");
		expect(r2?.block).toBe(true);
		expect(f.logs.filter((l) => l.includes("block cmd_head=")).length).toBe(2);
	});

	it("硬闸: 同命令被 block 第 8 次 → block+terminate(熔断后持续 terminate)", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		for (const id of ["1", "2", "3"]) bashEvent(f, id, "pwd && pwd && pwd", "/app");
		const results = Array.from({ length: 10 }, (_, i) => attemptCall(f, `b${i}`, "pwd && pwd && pwd"));
		expect(results.slice(0, 7).every((r) => r?.block === true && r?.terminate === undefined)).toBe(true);
		expect(results[7]?.terminate).toBe(true); // 第 8 次 block = 熔断档
		expect(String(parseReason(results[7]?.reason).instruction)).toContain("blocked 8 times in a row");
		expect(parseReason(results[7]?.reason).stopping).toBe(false);
		expect(results[8]?.terminate).toBe(true); // 熔断后每次都给 terminate(内层循环需整批结果都带)
		expect(f.logs.filter((l) => l.includes("fuse cmd_head=")).length).toBeGreaterThanOrEqual(1);
		expect(f.logs.filter((l) => l.includes("block cmd_head=")).length).toBe(7);
	});

	it("硬闸: 成功的 Edit/Write = 有进展 → block 计数清零(失败编辑不算)", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		for (const id of ["1", "2", "3"]) bashEvent(f, id, "cmd", "same");
		expect(attemptCall(f, "b1", "cmd")?.block).toBe(true);
		expect(attemptCall(f, "b2", "cmd")?.block).toBe(true);
		// 失败编辑: 不复活
		f.emit("tool_execution_end", { toolName: "Edit", toolCallId: "e1", result: { content: [] }, isError: true });
		expect(attemptCall(f, "b3", "cmd")?.block).toBe(true);
		// 成功写: 复位 → 同命令重新放行(编辑后的验证跑不被拦), 且窗口重开(要再攒 3 次同输出才重新拦)
		f.emit("tool_execution_end", { toolName: "Write", toolCallId: "w1", result: { content: [] }, isError: false });
		expect(attemptCall(f, "b4", "cmd")).toBe(undefined);
		for (const id of ["4", "5"]) {
			bashEvent(f, id, "cmd", "same");
			expect(attemptCall(f, `b-${id}`, "cmd")).toBe(undefined); // 窗口内只 1/2 次历史 → 不拦
		}
		bashEvent(f, "6", "cmd", "same");
		expect(attemptCall(f, "b6", "cmd")?.block).toBe(true); // 又攒满 3 次 → 重新拦
	});

	it("硬闸: 输出只差时间戳/npm 日志路径 → 仍判重复并 block(典型形态)", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		const npm = (ts: string) =>
			`npm error 403\nnpm error A complete log of this run can be found in: /root/.npm/_logs/${ts}-debug-0.log`;
		bashEvent(f, "1", "npx vitest run", npm("2026-09-22T22_21_11_861Z"));
		bashEvent(f, "2", "npx vitest run", npm("2026-09-23T09_03_44_120Z"));
		bashEvent(f, "3", "npx vitest run", npm("2026-09-23T11_11_22_451Z"));
		expect(attemptCall(f, "4", "npx vitest run")?.block).toBe(true);
	});

	it("硬闸: 输出在变 → 不 block(防误伤)", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		bashEvent(f, "1", "cargo build", "fail v1");
		bashEvent(f, "2", "cargo build", "fail v2");
		bashEvent(f, "3", "cargo build", "fail v3");
		expect(attemptCall(f, "4", "cargo build")).toBe(undefined);
	});

	it("硬闸: 命令空白差异归一后同 key; 白名单(git status)不 block", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		bashEvent(f, "1", "ls   -la", "same");
		bashEvent(f, "2", "ls -la", "same");
		bashEvent(f, "3", "ls  -la", "same");
		expect(attemptCall(f, "4", "ls -la")?.block).toBe(true);
		for (let i = 1; i <= 5; i++) bashEvent(f, `g${i}`, "git status", "clean");
		expect(attemptCall(f, "g6", "git status")).toBe(undefined);
	});

	it("硬闸: 事件字段用 input(真实 tool_call 形态); 非法/缺失输入不 block", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		for (const id of ["1", "2", "3"]) bashEvent(f, id, "cmd", "same");
		expect(f.emit("tool_call", { toolName: "Bash", toolCallId: "a1", args: { command: "cmd" } })).toBe(undefined);
		expect(f.emit("tool_call", { toolName: "Bash", toolCallId: "a2", input: {} })).toBe(undefined);
		expect(f.emit("tool_call", { toolName: "Read", toolCallId: "a3", input: { command: "cmd" } })).toBe(undefined);
		expect(attemptCall(f, "a4", "cmd")?.block).toBe(true); // 正确字段形态才拦
	});

	it("硬闸 observe: block 埋点照打、不返回 block(离线审计误伤)", () => {
		process.env.LINGCODE_REPEAT_GUARD_OBSERVE = "1";
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		for (const id of ["1", "2", "3"]) bashEvent(f, id, "cmd", "same");
		expect(attemptCall(f, "4", "cmd")).toBe(undefined);
		expect(f.logs.some((l) => l.includes("block cmd_head="))).toBe(true);
	});

	it("硬闸 BLOCK_AT=0 → 整体关(提醒照旧, 无 block)", () => {
		process.env.LINGCODE_REPEAT_GUARD_BLOCK_AT = "0";
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		bashEvent(f, "1", "cmd", "same");
		bashEvent(f, "2", "cmd", "same");
		expect(attemptCall(f, "3", "cmd")).toBe(undefined);
		bashEvent(f, "3", "cmd", "same"); // 第 3 次 end: rule-a 照常 fire
		expect(f.logs.filter((l) => l.includes("block cmd_head=")).length).toBe(0);
		expect(f.sends.filter((s) => s.customType === "repeatGuard:consecutive-duplicate")).toHaveLength(1);
	});

	it("硬闸 BLOCK_MAX 可调: BLOCK_MAX=2 → 第 2 次 block 即熔断", () => {
		process.env.LINGCODE_REPEAT_GUARD_BLOCK_MAX = "2";
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		for (const id of ["1", "2", "3"]) bashEvent(f, id, "cmd", "same");
		expect(attemptCall(f, "b1", "cmd")?.terminate).toBeUndefined();
		expect(attemptCall(f, "b2", "cmd")?.terminate).toBe(true);
	});

	it("硬闸: BLOCK_AT 可提前到 3(多一次提醒机会不要, 换更早止血)", () => {
		process.env.LINGCODE_REPEAT_GUARD_BLOCK_AT = "3";
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		bashEvent(f, "1", "cmd", "same");
		bashEvent(f, "2", "cmd", "same");
		expect(attemptCall(f, "b1", "cmd")?.block).toBe(true);
		expect(f.logs.find((l) => l.includes("block cmd_head="))).toContain("executed=2");
	});

	it("硬闸: BLOCK_AT=1 是非法值 → 告警并回落默认 4(否则首次调用即被拒, 等于关掉全部 Bash)", () => {
		process.env.LINGCODE_REPEAT_GUARD_BLOCK_AT = "1";
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		expect(f.logs.some((l) => l.includes("warn invalid numeric env") && l.includes("BLOCK_AT"))).toBe(true);
		expect(attemptCall(f, "b0", "cmd")).toBe(undefined); // 首次调用绝不能被拦
		for (const id of ["1", "2", "3"]) bashEvent(f, id, "cmd", "same");
		expect(attemptCall(f, "b1", "cmd")?.block).toBe(true); // 回落 4: 仍按第 4 次拦
	});

	it("硬闸 reason 的次数 = 同输出次数(不是总执行次数); 回归锁", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		// 输出 A,B,B,B: 总执行 4 次, 但尾部同输出只 3 次 → 第 5 次尝试被拦, reason 写 3
		bashEvent(f, "1", "cmd", "A");
		bashEvent(f, "2", "cmd", "B");
		bashEvent(f, "3", "cmd", "B");
		bashEvent(f, "4", "cmd", "B");
		const r = attemptCall(f, "b1", "cmd");
		expect(r?.block).toBe(true);
		expect(String(parseReason(r?.reason).instruction)).toContain(
			"the same call has already produced identical output 3 times",
		);
		expect(f.logs.find((l) => l.includes("block cmd_head="))).toContain("identical=3");
	});

	it("硬闸: 成功编辑后提醒通道复活(段状态随窗口一起重启)", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		bashEvent(f, "1", "cmd", "same");
		bashEvent(f, "2", "cmd", "same");
		bashEvent(f, "3", "cmd", "same"); // rule-a fire #1
		bashEvent(f, "4", "cmd", "same"); // 同段静默
		expect(f.sends).toHaveLength(1);
		// 成功编辑(有进展) → 段状态重启, 不是"永久静默"
		f.emit("tool_execution_end", { toolName: "Edit", toolCallId: "e1", result: { content: [] }, isError: false });
		bashEvent(f, "5", "cmd", "same");
		bashEvent(f, "6", "cmd", "same");
		bashEvent(f, "7", "cmd", "same"); // 新段第 3 次 → 再 fire
		expect(f.sends.filter((s) => s.customType === "repeatGuard:consecutive-duplicate")).toHaveLength(2);
	});

	it("硬闸与提醒并存: block 后同命令不再产生新 fire(end 不再发生)", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		bashEvent(f, "1", "cmd", "same");
		bashEvent(f, "2", "cmd", "same");
		bashEvent(f, "3", "cmd", "same"); // rule-a 在第 3 次执行时照常 fire(硬闸只从第 4 次尝试起拦)
		const fires = f.logs.filter((l) => l.includes("fire")).length;
		attemptCall(f, "b1", "cmd");
		attemptCall(f, "b2", "cmd");
		expect(f.logs.filter((l) => l.includes("fire")).length).toBe(fires);
	});

	// ── 参数化重复: 同模板不同参数 → 同一 key ─────────────────

	/** 典型形态: 只改临时脚本编号。 */
	const setcheck = (n: number) => `cat > /tmp/setcheck${n}.go <<'EOF' package main EOF; go run /tmp/setcheck${n}.go`;

	it("同模板不同参数(递增临时文件名)第 4 次尝试 → block(match=template)", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		for (const n of [1, 2, 3]) {
			expect(attemptCall(f, `a${n}`, setcheck(n))).toBe(undefined);
			bashEvent(f, `${n}`, setcheck(n), "define parent: <nil>");
		}
		const r = attemptCall(f, "a4", setcheck(4));
		expect(r?.block).toBe(true);
		const payload = parseReason(r?.reason);
		expect(payload.match).toBe("template");
		// 展示与 args 回显具体调用(不是模板占位符)
		expect(String(payload.args.command)).toContain("/tmp/setcheck4.go");
		expect(String(payload.args.command)).not.toContain("#");
		expect(String(payload.instruction)).toContain("the same command with different volatile arguments");
		expect(f.logs.some((l) => l.includes("block cmd_head=") && l.includes("tool=Bash match=template"))).toBe(true);
	});

	it("折叠命中时提醒文案走 template 档(不宣称'同一命令'); 变体仅 2 次不 block", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		for (const n of [1, 2, 3]) bashEvent(f, `${n}`, setcheck(n), "same output");
		expect(f.sends).toHaveLength(1);
		expect(f.sends[0].content).toContain("differ only in volatile arguments");
		expect(f.sends[0].content).toContain("setcheck3.go"); // 展示具体命令
		// 另一模板: 只 2 次 → 不提醒也不 block
		const before = f.sends.length;
		bashEvent(f, "h1", "head -20 f", "x");
		bashEvent(f, "h2", "head -30 f", "x");
		expect(f.sends.length).toBe(before);
		expect(attemptCall(f, "h3", "head -40 f")).toBe(undefined);
	});

	it("同模板但输出在变 → 不 block(防误伤口径不放宽)", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		bashEvent(f, "1", setcheck(1), "out v1");
		bashEvent(f, "2", setcheck(2), "out v2");
		bashEvent(f, "3", setcheck(3), "out v3");
		expect(attemptCall(f, "a4", setcheck(4))).toBe(undefined);
	});

	it("LINGCODE_REPEAT_GUARD_TEMPLATE=0 → 退回具体命令(同模板不同参数不再合并)", () => {
		process.env.LINGCODE_REPEAT_GUARD_TEMPLATE = "0";
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		for (const n of [1, 2, 3]) bashEvent(f, `${n}`, setcheck(n), "same output");
		expect(attemptCall(f, "a4", setcheck(4))).toBe(undefined); // 具体命令各 1 次 → 不拦
		bashEvent(f, "4", setcheck(4), "same output");
		expect(attemptCall(f, "a5", setcheck(4))).toBe(undefined); // 具体命令只 2 次 → 仍不拦
	});

	// ── 只读同参重复 ─────────────────────────────────────────

	const READ_ARGS = { file_path: "/app/env/envValues.go", offset: 19, limit: 25 };

	it("同参 Read 3 次 → rule-a(readonly 文案); 第 4 次尝试 → block; 不同区间不 fire", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		for (const id of ["1", "2", "3"]) readEvent(f, id, READ_ARGS, "line19\nline20");
		expect(f.sends).toHaveLength(1);
		expect(f.sends[0].customType).toBe("repeatGuard:consecutive-duplicate");
		expect(f.sends[0].content).toContain("`Read` call");
		expect(f.sends[0].content).toContain("returned identical content 3 times in the current streak");
		// 不同 offset = 不同 key → 不提醒
		readEvent(f, "4", { ...READ_ARGS, offset: 20 }, "line20\nline21");
		expect(f.sends).toHaveLength(1);
		const r = attemptRead(f, "a5", READ_ARGS);
		expect(r?.block).toBe(true);
		const payload = parseReason(r?.reason);
		expect(payload.tool).toBe("Read");
		expect(payload.match).toBe("readonly");
		expect(payload.args).toEqual(READ_ARGS);
		expect(payload.count).toBe(3);
		expect(String(payload.instruction)).toContain("the same Read call has already returned identical output");
		expect(f.logs.some((l) => l.includes("block cmd_head=") && l.includes("tool=Read match=readonly"))).toBe(true);
	});

	it("别名与未知实参不影响 key(tool_call 校验后实参 vs start 原始实参)", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		// start 侧是原始实参(可能是 path 别名 + 杂项 key); tool_call 侧是校验后的 file_path
		readEvent(f, "1", { path: READ_ARGS.file_path, offset: 19, limit: 25, junk: 1 }, "same");
		readEvent(f, "2", READ_ARGS, "same");
		readEvent(f, "3", READ_ARGS, "same");
		expect(attemptRead(f, "a4", READ_ARGS)?.block).toBe(true);
	});

	it("文件内容变化/成功编辑 → 不 block 且计数复位", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		readEvent(f, "1", READ_ARGS, "v1");
		readEvent(f, "2", READ_ARGS, "v2");
		readEvent(f, "3", READ_ARGS, "v3");
		expect(attemptRead(f, "a4", READ_ARGS)).toBe(undefined); // 输出在变 → 不算零信息
		// 成功编辑 = 进展 → 窗口重启
		readEvent(f, "4", READ_ARGS, "v4");
		f.emit("tool_execution_end", { toolName: "Edit", toolCallId: "e1", result: { content: [] }, isError: false });
		readEvent(f, "5", READ_ARGS, "v4");
		expect(attemptRead(f, "a6", READ_ARGS)).toBe(undefined); // 复位后只 1 次历史
	});

	it("段判定按轴分桶 —— Bash↔Read 交替时两边各自组段(不被对方打断)", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		for (const n of [1, 2, 3]) {
			bashEvent(f, `b${n}`, "ls -la", "same");
			readEvent(f, `r${n}`, READ_ARGS, "same");
		}
		// 两边都在第 3 次时 fire(若共用一个 lastKey, 交替会让两边段长永远为 1)
		expect(f.sends.filter((s) => s.customType === "repeatGuard:consecutive-duplicate")).toHaveLength(2);
		expect(f.sends.some((s) => s.content.includes("run 3 times in the current streak"))).toBe(true);
		expect(f.sends.some((s) => s.content.includes("returned identical content 3 times"))).toBe(true);
	});

	it("LINGCODE_REPEAT_GUARD_READONLY=0 → 只读轴整体不计数(Edit/Write 本就永不计数)", () => {
		process.env.LINGCODE_REPEAT_GUARD_READONLY = "0";
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		for (const id of ["1", "2", "3"]) readEvent(f, id, READ_ARGS, "same");
		expect(f.sends).toHaveLength(0);
		expect(attemptRead(f, "a4", READ_ARGS)).toBe(undefined);
	});

	// ── 阻断后二次提醒 ─────────────────────────────────────────────

	it("二次提醒: 同一 key 第 2 次被 block → 注入反思提醒一次; 每 key 一次 + run 上限", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		for (const id of ["1", "2", "3"]) bashEvent(f, id, "cmd-a", "same");
		expect(attemptCall(f, "b1", "cmd-a")?.block).toBe(true);
		expect(f.sends.filter((s) => s.customType === "repeatGuard:blocked-repeat-reflect")).toHaveLength(0);
		expect(attemptCall(f, "b2", "cmd-a")?.block).toBe(true); // 第 2 次 block → 反思
		const reflects = f.sends.filter((s) => s.customType === "repeatGuard:blocked-repeat-reflect");
		expect(reflects).toHaveLength(1);
		expect(reflects[0].content).toContain("You sent the same call again after it was blocked");
		expect(reflects[0].content).toContain("continue the task with a different action");
		expect(reflects[0].content).not.toContain("report the blocker");
		expect(reflects[0].options).toEqual({ deliverAs: "steer", triggerTurn: true });
		expect(attemptCall(f, "b3", "cmd-a")?.block).toBe(true);
		expect(f.sends.filter((s) => s.customType === "repeatGuard:blocked-repeat-reflect")).toHaveLength(1); // 每 key 一次
		expect(f.logs.some((l) => l.includes("reflect tool=Bash match=exact"))).toBe(true);
	});

	it("二次提醒: MAX_REFLECTS=0 → 关; 默认 2 → run 级上限", () => {
		process.env.LINGCODE_REPEAT_GUARD_MAX_REFLECTS = "0";
		const off = makeFakePi();
		attachRepeatGuard(off.pi, off.logger);
		for (const id of ["1", "2", "3"]) bashEvent(off, id, "cmd-a", "same");
		attemptCall(off, "b1", "cmd-a");
		attemptCall(off, "b2", "cmd-a");
		expect(off.sends.filter((s) => s.customType === "repeatGuard:blocked-repeat-reflect")).toHaveLength(0);

		delete process.env.LINGCODE_REPEAT_GUARD_MAX_REFLECTS;
		const on = makeFakePi();
		attachRepeatGuard(on.pi, on.logger);
		for (const cmd of ["cmd-a", "cmd-b", "cmd-c"]) {
			for (const id of [`${cmd}-1`, `${cmd}-2`, `${cmd}-3`]) bashEvent(on, id, cmd, "same");
			attemptCall(on, `${cmd}-b1`, cmd);
			attemptCall(on, `${cmd}-b2`, cmd);
		}
		// 三个 key 各触发一次, 但 run 级上限 2 → 只注入 2 条
		expect(on.sends.filter((s) => s.customType === "repeatGuard:blocked-repeat-reflect")).toHaveLength(2);
	});

	it("二次提醒: MAX_REFLECTS 非法值(-1) → 告警并回落默认 2", () => {
		process.env.LINGCODE_REPEAT_GUARD_MAX_REFLECTS = "-1";
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		expect(f.logs.some((l) => l.includes("warn invalid numeric env") && l.includes("MAX_REFLECTS"))).toBe(true);
		for (const id of ["1", "2", "3"]) bashEvent(f, id, "cmd-a", "same");
		attemptCall(f, "b1", "cmd-a");
		attemptCall(f, "b2", "cmd-a");
		expect(f.sends.filter((s) => s.customType === "repeatGuard:blocked-repeat-reflect")).toHaveLength(1);
	});

	// ── 系统提示词:Harness 段末追加循环控制(: System reminders 声明段废除) ─────────────

	it("Harness 段末注入循环控制 bullet; 幂等; observe/off 不注入", () => {
		const f = makeFakePi();
		attachRepeatGuard(f.pi, f.logger);
		const base =
			"You are an assistant.\n\n# Harness\n - bullet one\n - bullet two\n\nWrite code that matches the surrounding code.";
		const r1 = f.emit("before_agent_start", { systemPrompt: base });
		expect(r1.systemPrompt).toBe(
			"You are an assistant.\n\n# Harness\n - bullet one\n - bullet two\n - " +
				REPEAT_GUARD_REMINDER_BULLET +
				"\n\nWrite code that matches the surrounding code.",
		);
		expect(r1.systemPrompt).not.toContain("System reminders:"); // 声明段已废, 不再产生
		expect(r1.systemPrompt).toContain("continue the task with a different action");
		expect(r1.systemPrompt).not.toContain("report the blocker");
		// 幂等: 已注入的 prompt 再过一次不变
		expect(f.emit("before_agent_start", { systemPrompt: r1.systemPrompt })).toBe(undefined);

		process.env.LINGCODE_REPEAT_GUARD_OBSERVE = "1";
		const ob = makeFakePi();
		attachRepeatGuard(ob.pi, ob.logger);
		expect(ob.emit("before_agent_start", { systemPrompt: base })).toBe(undefined);
		delete process.env.LINGCODE_REPEAT_GUARD_OBSERVE;

		process.env.LINGCODE_REPEAT_GUARD = "off";
		const off = makeFakePi();
		attachRepeatGuard(off.pi, off.logger);
		expect(off.emit("before_agent_start", { systemPrompt: base })).toBe(undefined);
	});

	it("默认埋点通道: stderr 重定向(CI)→ logRawStderrLine; 交互 TUI → 遥测文件, 不用启动第一行污染终端", () => {
		const errSpy = () => vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const wroteStderr = (spy: ReturnType<typeof errSpy>, marker: string) =>
			spy.mock.calls.some((c) => String(c[0]).includes(marker));
		try {
			// isTTY=false: CI/日志采集 stderr, 必须照旧可见
			const s1 = errSpy();
			defaultRepeatGuardLogger("[repeat-guard] loaded (piped)", false);
			expect(wroteStderr(s1, "[repeat-guard] loaded (piped)\n")).toBe(true);

			// isTTY=true: 人看的终端 → 遥测文件, 终端一行都不收
			const dir = mkdtempSync(join(tmpdir(), "lc-repeat-guard-logger-"));
			const file = join(dir, "telemetry.log");
			_resetTelemetrySinkForTest(file);
			const s2 = errSpy();
			defaultRepeatGuardLogger("[repeat-guard] loaded (tty)", true);
			// 用唯一 marker: vi.spyOn 对同一对象返回已挂的 spy, s1 的调用会留在 s2 上
			expect(wroteStderr(s2, "[repeat-guard] loaded (tty)")).toBe(false);
			expect(readFileSync(file, "utf-8")).toContain("[repeat-guard] loaded (tty)\n");
		} finally {
			vi.restoreAllMocks();
			_resetTelemetrySinkForTest();
		}
	});

	it("appendHarnessBullet: 段内无 bullet → 紧贴标题; 段缺失 → 末尾裸追加", () => {
		// 段存在但当前没有 bullet 行 → 作为第一条 bullet 插在标题后
		expect(appendHarnessBullet("# Harness\n\nwrite prose", "B")).toBe("# Harness\n - B\n\nwrite prose");
		// 段缺失(异常 base) → 条款"每 run 必在"义务优先于排版, 末尾追加
		expect(appendHarnessBullet("BASE without harness header", "B")).toBe("BASE without harness header\n- B");
	});
});
