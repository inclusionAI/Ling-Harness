import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// reset 经包名 import: 扩展以包名取 logger, 同一包名 reset 才作用于同一模块实例
// (worktree/symlink 环境下相对路径会得到第二个实例)。
import { _resetTelemetrySinkForTest } from "@earendil-works/pi-coding-agent";
import { describe, expect, test, vi } from "vitest";
import { createOutputGuardHandler } from "../extensions/lingcode/output-anomaly-guard/handler.ts";
import outputAnomalyGuard from "../extensions/lingcode/output-anomaly-guard/index.ts";

type Handler = (event: any) => any;

function loadGuard() {
	const handlers: Record<string, Handler> = {};
	const pi = {
		on: (event: string, handler: Handler) => {
			handlers[event] = handler;
		},
	};
	outputAnomalyGuard(pi);
	return {
		handlers,
		check: (message: any) => handlers.output_check?.({ type: "output_check", message }),
	};
}

function assistant(content: any[], stopReason = "stop"): any {
	return { role: "assistant", content, stopReason };
}
function text(t: string): any {
	return { type: "text", text: t };
}
function toolCall(name = "Bash"): any {
	return { type: "toolCall", id: "tc1", name, arguments: {} };
}
// think 开/闭标签: 用 chr 构造避免源码被吞
const TO = `${String.fromCharCode(60)}think${String.fromCharCode(62)}`;
const TC = `${String.fromCharCode(60)}/think${String.fromCharCode(62)}`;

describe("output-anomaly-guard 净化(换行/think 原地替换, 不重试)", () => {
	test("连续 7+ 换行压成单换行, 返回 {message} 替换(有 toolCall 不重试)", () => {
		const g = loadGuard();
		const r = g.check(assistant([text("a\n\n\n\n\n\n\nb"), toolCall()]));
		expect(r).toEqual({ message: expect.objectContaining({ content: expect.any(Array) }) });
		expect(r.message.content[0].text).toBe("a\nb");
		expect(r.retry).toBeUndefined();
	});

	test("2–6 个连续换行是正当排版 → 无改动, 返回 undefined", () => {
		const g = loadGuard();
		const r = g.check(assistant([text("a\n\n\nb"), toolCall()]));
		expect(r).toBeUndefined();
	});

	test("尾部换行不再 trim(6 个内不动; 7+ 压缩后保留单个)", () => {
		const g = loadGuard();
		expect(g.check(assistant([text("done\n\n\n"), toolCall()]))).toBeUndefined();
		const r = g.check(assistant([text("done\n\n\n\n\n\n\n"), toolCall()]));
		expect(r.message.content[0].text).toBe("done\n");
		expect(r.retry).toBeUndefined();
	});

	test("孤立 think 闭标签被剥离(无开标签), 配对保留", () => {
		const g = loadGuard();
		const r = g.check(assistant([text(`思${TC}续`), toolCall()]));
		expect(r.message.content[0].text).toBe("思续");
		expect(r.retry).toBeUndefined();
	});

	test("开闭 think 配对不被剥离 → 无改动, 返回 undefined", () => {
		const g = loadGuard();
		const r = g.check(assistant([text(`${TO}思${TC}结`), toolCall()]));
		// 配对保留, sanText===origText → 不净化(返回 undefined, 用原 finalMessage)
		expect(r).toBeUndefined();
	});

	test("无换行/think 异常 + 有 toolCall → undefined(不净化不重试)", () => {
		const g = loadGuard();
		const r = g.check(assistant([text("正常文本"), toolCall()]));
		expect(r).toBeUndefined();
	});

	test("toolCall 块不被净化改动", () => {
		const g = loadGuard();
		const r = g.check(assistant([text("a\n\n\n\n\n\n\nb"), toolCall("custom")]));
		expect(r.message.content.some((c: any) => c.type === "toolCall" && c.name === "custom")).toBe(true);
	});
});

describe("output-anomaly-guard 无 toolCall 分支(早停意图接管, 不再钝化重试)", () => {
	test("无 toolCall + 无行动意图(陈述句) → accept(undefined, 不重试不净化)", () => {
		const g = loadGuard();
		const r = g.check(assistant([text("我来分析一下")]));
		expect(r).toBeUndefined();
	});

	test("无 toolCall + 7+ 换行刷屏 + 无意图 → 净化放行({message}, 不重试)", () => {
		const g = loadGuard();
		const r = g.check(assistant([text("光说不做\n\n\n\n\n\n\n")]));
		expect(r.retry).toBeUndefined();
		expect(r.message).toBeDefined();
		expect(r.message.content[0].text).toBe("光说不做\n"); // 压缩为单换行, 不再 trim
	});

	test("无 toolCall + 阈值内换行 + 无意图 → 无改动(undefined)", () => {
		const g = loadGuard();
		const r = g.check(assistant([text("光说不做\n\n\n")]));
		expect(r).toBeUndefined();
	});

	test("无 toolCall + 孤立闭标签 + 无意图 → 净化放行({message}, 不重试)", () => {
		const g = loadGuard();
		const r = g.check(assistant([text(`思${TC}续\n\n\n`)]));
		expect(r.retry).toBeUndefined();
		expect(r.message).toBeDefined();
		expect(r.message.content[0].text).toBe(`思续\n\n\n`); // 只剥闭标签, 阈值内换行不动
	});
});

describe("output-anomaly-guard 早停未执行(stop + 行动意图)", () => {
	test("EN: 'Let me check the file:'(以 : 结尾) → guided retry", () => {
		const g = loadGuard();
		const r = g.check(assistant([text("Let me check the file:")]));
		expect(r.retry).toBe(true);
		expect(r.retryHint).toBeTruthy();
	});

	test("EN: 'Let me run the tests'(短于 240) → guided retry", () => {
		const g = loadGuard();
		const r = g.check(assistant([text("Let me run the tests")]));
		expect(r.retry).toBe(true);
	});

	test("EN: 尾部以意图从句收尾(无标点) → guided retry", () => {
		const g = loadGuard();
		const r = g.check(assistant([text("Here is some context. Now let me check the file output")]));
		expect(r.retry).toBe(true);
	});

	test("CN: '我来检查一下日志:'(中文意图 + : ) → guided retry", () => {
		const g = loadGuard();
		const r = g.check(assistant([text("我来检查一下日志:")]));
		expect(r.retry).toBe(true);
	});

	test("FP 护栏: 有行动意图但完成陈述句(≥240, 非 :/…, 尾非意图从句) → accept", () => {
		const g = loadGuard();
		const longComplete =
			"Lore ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. " +
			"Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris. Let me check the test output. The fix is ready and verified.";
		expect(longComplete.length).toBeGreaterThanOrEqual(240);
		const r = g.check(assistant([text(longComplete)]));
		expect(r).toBeUndefined();
	});

	test("length 截断不触发早停重试(早停仅 stop): length + 无 toolCall + 无意图 → 由 length-resume 续写重采(非早停分支)", () => {
		const g = loadGuard();
		const r = g.check(assistant([text("Let me check the results")], "length"));
		// length 分支: 无 toollike、无退化 → length-resume guided(保留 thinking + 续写提示, keepThinking), 非早停、非 silent 相同重采
		expect(r?.retry).toBe(true);
		expect(r?.retryHint).toBe(
			"Output token limit hit. Resume directly — no apology, no recap of what you were doing. Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces.",
		);
		expect(r?.keepThinking).toBe(true);
	});
});

describe("output-anomaly-guard 编码损坏(只扫 text+thinking)", () => {
	test("长文中偶发乱码 → 净化剥离 + 不重试(零 token, 剥后仍 ≥40 不判重度)", () => {
		const g = loadGuard();
		const body =
			"项目初始化完成,接下来导入核心模块并连接数据库,随后启动服务输出就绪日志,中间确认依赖就位,最后打印欢迎语以确认构建流程无误。";
		const bad = String.fromCharCode(0xfffd); // U+FFFD 替换字符
		const r = g.check(assistant([text(body.slice(0, 30) + bad + body.slice(30)), toolCall()]));
		expect(r?.retry).toBeUndefined();
		expect(r?.message).toBeDefined();
		expect(r.message.content[0].text).not.toContain(bad);
	});

	test("重度损坏(短文 ≥5 坏字符, has toolCall) → guided retry", () => {
		const g = loadGuard();
		const r = g.check(assistant([text("ï¿½ï¿½ï¿½ï¿½ï¿½"), toolCall()]));
		expect(r?.retry).toBe(true);
		expect(r?.retryHint).toBeTruthy();
	});
});

describe("output-anomaly-guard 重复字符刷屏(非空非词字符 ≥50, has toolCall)", () => {
	test("'*' 连续 60 次 → guided retry", () => {
		const g = loadGuard();
		const r = g.check(assistant([text("*".repeat(60)), toolCall()]));
		expect(r?.retry).toBe(true);
	});

	test("FP 护栏: '-' 连续 60 次不重试(分隔线/注释正当)", () => {
		const g = loadGuard();
		const r = g.check(assistant([text(`${"-".repeat(60)}\n以上为分隔`), toolCall()]));
		expect(r).toBeUndefined();
	});

	test("首个被豁免连跑(-×60)不遮蔽后续退化连跑(*×60) → guided retry(续扫修遮蔽)", () => {
		const g = loadGuard();
		const r = g.check(assistant([text(`${"-".repeat(60)}\n${"*".repeat(60)}`), toolCall()]));
		expect(r?.retry).toBe(true);
		expect(r?.retryHint).toBeDefined();
	});
});

describe("output-anomaly-guard 重试: 文本整行重复", () => {
	function repeated(line: string, n: number): string {
		return Array.from({ length: n }, () => line).join("\n");
	}

	test("同一行重复 51 次 → retry", () => {
		const g = loadGuard();
		const r = g.check(assistant([text(repeated("same line", 51)), toolCall()]));
		expect(r.retry).toBe(true);
	});

	test("同一行重复 11 次 → retry(刚过阈值)", () => {
		const g = loadGuard();
		const r = g.check(assistant([text(repeated("x".repeat(20), 11)), toolCall()]));
		expect(r.retry).toBe(true);
	});

	test("同一行重复 10 次 → 不重试(未过 >10 阈值)", () => {
		const g = loadGuard();
		const r = g.check(assistant([text(repeated("y", 10)), toolCall()]));
		expect(r).toBeUndefined();
	});

	test("重复 >10 但占比 <=20% → 不重试(避免正常列表误判)", () => {
		const short = repeated("a", 11);
		// 稀释串须是自然文本: unit-run 上线后, 单字符长连跑(旧填充 "Z".repeat(200))本身就是退化指纹, 会误触
		const other =
			"lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua enim minim veniam quis";
		const g = loadGuard();
		const r = g.check(assistant([text(`${short}\n${other}`), toolCall()]));
		expect(r).toBeUndefined();
	});
});

describe("output-anomaly-guard stopReason 跳过", () => {
	test("error/aborted 不重试不净化(有 toolCall)", () => {
		const g = loadGuard();
		for (const sr of ["error", "aborted"] as const) {
			const r = g.check(assistant([text("a\n\n\nb"), toolCall()], sr));
			expect(r).toBeUndefined();
		}
	});
});

describe("output-anomaly-guard 带正文的 length 走 resume-guided(保留思考 + 续写提示)", () => {
	function thinking(t: string): any {
		return { type: "thinking", thinking: t };
	}

	const RESUME_HINT =
		"Output token limit hit. Resume directly — no apology, no recap of what you were doing. Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces.";

	test("length + 无 toolCall → resume-guided retry(续写提示 + keepThinking, 非 silent 相同重采)", () => {
		const g = loadGuard();
		const r = g.check(assistant([text("一段被截断的回答")], "length"));
		expect(r?.retry).toBe(true);
		expect(r?.retryHint).toBe(RESUME_HINT);
		expect(r?.keepThinking).toBe(true);
	});

	test("length + 无 toolCall 含 thinking 块 → decision.message 原样保留 thinking(保留截断 assistant)", () => {
		const g = loadGuard();
		const r = g.check(assistant([text("Let me plan the implementation:"), thinking("...长设计思考...")], "length"));
		expect(r?.keepThinking).toBe(true);
		expect(r?.message).toBeDefined();
		// sanitizeMessage 只改 text 块, thinking 块保留 → 下轮 keepThinking 续写时能环带回
		expect(r?.message.content.some((b: any) => b.type === "thinking")).toBe(true);
	});

	test("length + 无 toolCall 有换行刷屏 → resume retry + 净化版 message(净化只作用于 text 块)", () => {
		const g = loadGuard();
		const r = g.check(assistant([text("a\n\n\n\n\n\n\nb"), thinking("思考")], "length"));
		expect(r?.retry).toBe(true);
		expect(r?.keepThinking).toBe(true);
		expect(r?.message).toBeDefined();
		expect(r?.message.content[0].text).toBe("a\nb"); // 连续 7+ 换行压成单换行
	});

	test("lengthMax=2: 同 turn 第 1/2 次 length → retry; 第 3 次耗尽 → accept(undefined)", () => {
		const g = loadGuard();
		// g.check 不传 messageLength → 默认 0 → 同 turn, lengthUsed 累计不重置
		for (let i = 0; i < 2; i++) {
			const r = g.check(assistant([text("又超长了")], "length"));
			expect(r?.retry).toBe(true);
			expect(r?.keepThinking).toBe(true);
		}
		const r3 = g.check(assistant([text("又超长了")], "length"));
		expect(r3?.retry).toBeUndefined(); // 耗尽 → accept(无净化改动 → undefined)
	});

	test("messageLength 变化(新 turn)→ lengthUsed 重置, 可再次 resume", () => {
		const g = loadGuard();
		// 直接调用 handler 传 messageLength, 模拟 runLoop 每 turn 递增 context.messages.length
		const call = (msg: any, len: number) =>
			g.handlers.output_check?.({ type: "output_check", message: msg, messageLength: len });
		call(assistant([text("超长")], "length"), 5);
		call(assistant([text("超长")], "length"), 5);
		expect(call(assistant([text("超长")], "length"), 5)?.retry).toBeUndefined(); // turn A 耗尽
		const rb = call(assistant([text("超长")], "length"), 6); // turn B: len 变 → 重置
		expect(rb?.retry).toBe(true);
		expect(rb?.keepThinking).toBe(true);
	});

	test("length + 有 toolCall + 正常文本 → 不重试不净化(undefined)", () => {
		const g = loadGuard();
		const r = g.check(assistant([text("正常文本"), toolCall()], "length"));
		expect(r).toBeUndefined();
	});

	test("length + 有 toolCall + 7+ 换行刷屏 → 净化放行({message}, 不重试)", () => {
		const g = loadGuard();
		const r = g.check(assistant([text("a\n\n\n\n\n\n\nb"), toolCall()], "length"));
		expect(r?.retry).toBeUndefined();
		expect(r?.message).toBeDefined();
		expect(r?.message.content[0].text).toBe("a\nb"); // 与 stop+有toolCall 一致
	});
});

describe("output-anomaly-guard thinking-only length(正文空 + 思考吃满预算)走专门策略", () => {
	function thinking(t: string): any {
		return { type: "thinking", thinking: t };
	}
	// 典型形态: content 只有 thinking 块、正文为空、stopReason=length。
	function thinkingOnlyLength(): any {
		return assistant([thinking("x".repeat(4000))], "length");
	}

	test("正文为空 + 有 thinking → 不保留思考(keepThinking 不设) + 停思考提示", () => {
		const g = loadGuard();
		const r = g.check(thinkingOnlyLength());
		expect(r?.retry).toBe(true);
		expect(r?.keepThinking).toBeUndefined();
		expect(r?.retryHint).toContain("no visible output");
		expect(r?.retryHint).toContain("Stop reasoning");
	});

	test("第 2 次重采用更硬的措辞(与第 1 次不同 → body 不同, 不是重复请求)", () => {
		const g = loadGuard();
		const r1 = g.check(thinkingOnlyLength());
		const r2 = g.check(thinkingOnlyLength());
		expect(r2?.retry).toBe(true);
		expect(r2?.keepThinking).toBeUndefined();
		expect(r2?.retryHint).not.toBe(r1?.retryHint);
		expect(r2?.retryHint).toContain("Do not keep thinking");
	});

	test("length 耗尽后仍无可视输出 → 关思考直出兜底轮(thinkingOff + 请求级语义, 不动 length 预算)", () => {
		const g = loadGuard();
		g.check(thinkingOnlyLength());
		g.check(thinkingOnlyLength());
		const r3 = g.check(thinkingOnlyLength());
		expect(r3?.retry).toBe(true);
		expect(r3?.keepThinking).toBeUndefined(); // 不回灌截断思考
		expect(r3?.thinkingOff).toBe(true); // agent-loop 该次请求 reasoning=undefined
		expect(r3?.retryHint).toContain("Reasoning is disabled");
	});

	test('兜底轮再超长(第 4 次)→ 不裸 accept: 占位提交(保 thinking + "(no content)" 尾块)且落遥测', () => {
		const dir = mkdtempSync(join(tmpdir(), "lingcode-guard-length-"));
		const sink = join(dir, "telemetry.log");
		_resetTelemetrySinkForTest(sink);
		try {
			const g = loadGuard();
			g.check(thinkingOnlyLength());
			g.check(thinkingOnlyLength());
			g.check(thinkingOnlyLength()); // 第 3 次: thinking-off 兜底轮
			const r4 = g.check(thinkingOnlyLength()); // 第 4 次: 兜底轮也耗尽 → 终局占位
			expect(r4?.retry).toBeUndefined();
			// 无可视输出的终局改占位提交, 不裸 accept 纯 thinking
			expect(r4?.message).toBeDefined();
			expect(r4?.message.content[0].type).toBe("thinking"); // thinking 块保留(供上下文)
			expect(r4?.message.content.at(-1)).toEqual({ type: "text", text: "(no content)" }); // 尾块防尾挂 thinking/整条丢弃
			const log = readFileSync(sink, "utf8");
			expect(log).toContain("length-thinking-off");
			expect(log).toContain("length-exhausted-placeholder");
			expect(log).toContain("thinkingOnly=true"); // 第 1/2 次重采的日志标注该形态
		} finally {
			_resetTelemetrySinkForTest();
		}
	});

	test("空壳 length(无 text 无 thinking)预算耗尽 → 同先走关思考兜底轮, 再耗尽才占位(不裸 accept)", () => {
		const g = loadGuard();
		g.check(assistant([], "length"));
		g.check(assistant([], "length"));
		expect(g.check(assistant([], "length"))?.thinkingOff).toBe(true); // 空壳同样无可见输出 → 兜底轮
		const r4 = g.check(assistant([], "length"));
		expect(r4?.retry).toBeUndefined();
		expect(r4?.message?.content).toEqual([{ type: "text", text: "(no content)" }]);
	});

	test("有正文的 length 预算耗尽 → 仍原样 accept(不占位, 交 _checkCompaction 接力)", () => {
		const g = loadGuard();
		const truncated = () => assistant([text("Let me plan"), thinking("思考")], "length");
		g.check(truncated());
		g.check(truncated());
		expect(g.check(truncated())).toBeUndefined();
	});

	test("带正文的 length 不受影响 → 仍走 keepThinking 续写(有正文的截断留给 resume)", () => {
		const g = loadGuard();
		const r = g.check(assistant([text("Let me plan"), thinking("思考")], "length"));
		expect(r?.keepThinking).toBe(true);
		expect(r?.retryHint).toContain("Resume directly");
	});

	test("有正文的 length 耗尽不发关思考轮(兜底轮只对无可视输出形态)", () => {
		const g = loadGuard();
		const truncated = () => assistant([text("Let me plan"), thinking("思考")], "length");
		g.check(truncated());
		g.check(truncated());
		const r3 = g.check(truncated());
		expect(r3?.thinkingOff).toBeUndefined();
		expect(r3).toBeUndefined(); // 既有语义不变: 有正文耗尽原样 accept, 交 _checkCompaction 接力
	});

	test("关思考兜底轮计数随 turn 边界重置(每 turn ≤1, 与 lengthUsed 同清)", () => {
		const g = loadGuard();
		const call = (msg: any, len: number) =>
			g.handlers.output_check?.({ type: "output_check", message: msg, messageLength: len });
		call(thinkingOnlyLength(), 5);
		call(thinkingOnlyLength(), 5);
		expect(call(thinkingOnlyLength(), 5)?.thinkingOff).toBe(true); // turn A: 第 3 次兜底轮
		expect(call(thinkingOnlyLength(), 5)?.retry).toBeUndefined(); // turn A: 兜底耗尽 → 占位
		const turnB = call(thinkingOnlyLength(), 6); // turn B: 计数全部重置
		expect(turnB?.retry).toBe(true);
		expect(turnB?.thinkingOff).toBeUndefined(); // 重置后回到"停思考"hint 轮, 不直接跳兜底
		expect(call(thinkingOnlyLength(), 6)?.thinkingOff).toBeUndefined(); // turn B 第 2 次: 仍为 hint 轮
		const turnB3 = call(thinkingOnlyLength(), 6); // turn B 第 3 次: 计数确已重置 → 再次到达兜底轮
		expect(turnB3?.retry).toBe(true);
		expect(turnB3?.thinkingOff).toBe(true);
	});

	test("budgets.lengthThinkingOff 可覆写(独立预算语义, 非硬编码 1): 2 → 第 4 次仍兜底, 第 5 次占位", () => {
		const g = createOutputGuardHandler({ budgets: { lengthThinkingOff: 2 } });
		const call = (msg: any) => g(msg, { messageLength: 1 });
		call(thinkingOnlyLength());
		call(thinkingOnlyLength());
		expect(call(thinkingOnlyLength())?.thinkingOff).toBe(true); // 兜底 1/2
		expect(call(thinkingOnlyLength())?.thinkingOff).toBe(true); // 兜底 2/2
		expect(call(thinkingOnlyLength())?.retry).toBeUndefined(); // 耗尽 → 占位
	});
});

describe("output-anomaly-guard 日志带退化条目 responseId", () => {
	test("[output-anomaly] 命中时日志落扩展遥测文件(含 responseId, 不进 stderr)", () => {
		const g = loadGuard();
		// 日志改走 logExtensionTelemetry → 默认落 ~/.lingcode/logs/...(不进终端); 注入临时文件读取验证。
		// 同步 check 后文件已有内容(writeSync 直写), 拦 process.stderr 确认未回流终端。
		const dir = mkdtempSync(join(tmpdir(), "lc-anomaly-"));
		const file = join(dir, "telemetry.log");
		_resetTelemetrySinkForTest(file);
		const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			g.check({ ...assistant([text("[Tool call: bash]")]), responseId: "degen-trace-1" });
			expect(errSpy.mock.calls.some((c) => String(c[0]).includes("[output-anomaly]"))).toBe(false); // 不冒终端
			const logged = readFileSync(file, "utf-8");
			expect(logged).toMatch(/\[output-anomaly\].*responseId=degen-trace-1/);
		} finally {
			errSpy.mockRestore();
			_resetTelemetrySinkForTest(); // 清 override + 关 fd, 不影响后续 case
		}
	});
});

describe("output-anomaly-guard reasoning 整行重复重试", () => {
	function thinking(t: string): any {
		return { type: "thinking", thinking: t };
	}
	function repeated(line: string, n: number): string {
		return Array.from({ length: n }, () => line).join("\n");
	}

	test("reasoning(thinking) 同行重复 >10 且占比>20% → retry(即使有 toolCall)", () => {
		const g = loadGuard();
		const r = g.check(assistant([thinking(repeated("我应该停下来想想", 51)), toolCall()]));
		expect(r?.retry).toBe(true);
	});

	test("reasoning 重复但 text 正常且有 toolCall → 仍 retry(reasoning 整行重复独立于 toolCall)", () => {
		const g = loadGuard();
		const r = g.check(assistant([text("正常回答"), thinking(repeated("PERMANENTLY.", 51)), toolCall()]));
		expect(r?.retry).toBe(true);
	});

	test("reasoning 重复≤10 次或占比低 → 不重试", () => {
		const g = loadGuard();
		// 重复 10 次(未过 >10)
		const r1 = g.check(assistant([thinking(repeated("x".repeat(20), 10)), toolCall()]));
		expect(r1?.retry).toBeUndefined();
		// 重复 >10 但被大量其他内容稀释(占比<20%, 验证修正版 repeatedLineRatio 不误判)
		const short = repeated("a", 11);
		// 稀释串须是自然文本: unit-run 上线后, 单字符长连跑(旧填充 "Z".repeat(200))本身就是退化指纹, 会误触
		const other =
			"lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua enim minim veniam quis";
		const r2 = g.check(assistant([thinking(`${short}\n${other}`), toolCall()]));
		expect(r2?.retry).toBeUndefined();
	});

	test("顶层 reasoning_content 兜底(无 thinking 块) → 重复也 retry", () => {
		const g = loadGuard();
		const msg = { ...assistant([toolCall()]), reasoning_content: repeated("PERMANENTLY.", 51) };
		const r = g.check(msg);
		expect(r?.retry).toBe(true);
	});

	test("reasoning 整行重复与 line-r2 共享 silentMax=1 → 同 turn 第 2 次耗尽, 不再无限静默重采(预存 bug 修复)", () => {
		const g = loadGuard();
		// g.check 不传 messageLength → 默认 0 → 同 turn; reasoning 整行重复走 has-toolCall 分支的整行重复兜底(silent)
		const mk = () => assistant([thinking(repeated("PERMANENTLY.", 51)), toolCall()]);
		const r1 = g.check(mk());
		expect(r1?.retry).toBe(true); // 第 1 次: silentUsed 0→1
		const r2 = g.check(mk()); // 同 turn, silentUsed 已满
		expect(r2?.retry).toBeUndefined(); // 第 2 次: 耗尽 accept —— 修复前不查预算 → 仍 retry(无限静默重采)
		const r3 = g.check(mk());
		expect(r3?.retry).toBeUndefined();
	});
});

describe("output-anomaly-guard ratio 修正回归 + reasoning 不净化", () => {
	function repeated(line: string, n: number): string {
		return Array.from({ length: n }, () => line).join("\n");
	}

	// 钉住 repeatedLineRatio 修正: 短口号行重复次数最多(占比低) + 长句重复占比高 → 必须触发。
	// 旧算法取"最多次行"算占比会被短行遮蔽漏判(case1: 0.077); 新算法取占比最大重复行 → 触发。
	test("短行重复最多 + 长句占比高 → retry(钉 ratio 修正, 旧算法会漏判)", () => {
		const g = loadGuard();
		const short = repeated("a", 50); // 50 次短行(占比 ~7%)
		const long = repeated("b".repeat(30), 20); // 20 次长行(占比 ~83%)
		const r = g.check(assistant([text(`${short}\n${long}`), toolCall()]));
		expect(r?.retry).toBe(true);
	});

	// 钉住 reasoning 只检测不净化: 整行重复命中返回的 message 里 thinking 块原样保留(连续换行未被压)。
	test("reasoning 整行重复命中 → 返回 message 的 thinking 块不被净化(连续换行保留)", () => {
		const g = loadGuard();
		const thinkText = Array.from({ length: 51 }, () => "PERMANENTLY.").join("\n\n\n");
		const r = g.check(assistant([{ type: "thinking", thinking: thinkText }, toolCall()]));
		expect(r?.retry).toBe(true);
		const tk = r?.message?.content?.find((b: any) => b.type === "thinking");
		expect(tk?.thinking).toContain("\n\n"); // 未被 sanitize 压换行
	});
});

describe("output-anomaly-guard 文本态工具调用(stopReason=toolUse 主信号 + tool_call 标签兜底)", () => {
	// 尖括号用 char 构造, 与 guard 同(避免源码/测试里裸尖括号标签)
	const LT = String.fromCharCode(60);
	const GT = String.fromCharCode(62);
	function tag(name: string, closing = false): string {
		return `${LT}${closing ? "/" : ""}${name}${GT}`;
	}

	test("sr=toolUse 且无结构化块(纯文本) → guided retry(主信号, 近零误报)", () => {
		const g = loadGuard();
		const r = g.check(assistant([text("Let me explore the key files in parallel:")], "toolUse"));
		expect(r?.retry).toBe(true);
		expect(r?.retryHint).toBeTruthy();
	});

	test("sr=toolUse + thinking+text(仍无 toolCall) → guided retry", () => {
		const g = loadGuard();
		const r = g.check(assistant([{ type: "thinking", thinking: "plan" }, text("I will read src/x.ts")], "toolUse"));
		expect(r?.retry).toBe(true);
		expect(r?.retryHint).toBeTruthy();
	});

	test("sr=stop + tool_call 闭合标签 → guided retry(文本形态兜底, HF/hermes 形)", () => {
		const g = loadGuard();
		const body = `${tag("tool_call")}\n{"name":"Bash","arguments":{"command":"ls"}}\n${tag("tool_call", true)}`;
		const r = g.check(assistant([text(body)], "stop"));
		expect(r?.retry).toBe(true);
		expect(r?.retryHint).toBeTruthy();
	});

	test("FP 降误报: sr=stop + invoke/parameter/antml:invoke 等已移除宽 XML → 不再命中 → accept", () => {
		const g = loadGuard();
		const body = `${tag("invoke", true)} ${tag("parameter")}cmd${tag("parameter", true)} ${LT}antml:invoke name="Bash"${GT}cmd${LT}/antml:invoke${GT}`;
		const r = g.check(assistant([text(body)], "stop"));
		expect(r).toBeUndefined();
	});

	test("sr=stop + [Tool call: bash] 方括号 → guided retry(原信号保留)", () => {
		const g = loadGuard();
		const r = g.check(assistant([text("[Tool call: bash]")]));
		expect(r?.retry).toBe(true);
	});

	test("FP 护栏: sr=stop 正常陈述句含 'parameter'/'function' 词(无尖括号标签) → accept", () => {
		const g = loadGuard();
		const r = g.check(assistant([text("The function takes a parameter named count and returns the result.")]));
		expect(r).toBeUndefined();
	});

	test("toollikeMax=2: 同 turn 第 1/2 次相异 toollike(sr=toolUse 无结构化块) → guided; 第 3 次耗尽 → 放行", () => {
		const g = loadGuard();
		// g.check 不传 messageLength → 默认 0 → 同 turn, toollikeUsed 累计不重置
		const r1 = g.check(assistant([text("re-issue toolcall one")], "toolUse"));
		expect(r1?.retry).toBe(true);
		const r2 = g.check(assistant([text("re-issue toolcall two")], "toolUse"));
		expect(r2?.retry).toBe(true); // 内容不同(指纹相异) → 吃第二次预算
		const r3 = g.check(assistant([text("re-issue toolcall three")], "toolUse"));
		// 预算耗尽且正文无 <tool_call> 框架可剥 → 放行(undefined)
		expect(r3).toBeUndefined();
	});

	test("sr=toolUse + 完整 <tool_call>Write 框架 → 确定性重建为结构化 toolCall(优先于 guided, 不占预算)", () => {
		const g = loadGuard();
		const body = `${tag("tool_call")}Write\n${tag("arg_key")}file_path${tag("arg_key", true)}\n${tag("arg_value")}/tmp/x.ts${tag("arg_value", true)}${tag("arg_key")}content${tag("arg_key", true)}\n${tag("arg_value")}console.log(1)${tag("arg_value", true)}\n${tag("tool_call", true)}`;
		const r = g.check(assistant([text(body)], "toolUse"));
		expect(r?.retry).toBeUndefined();
		const rebuilt = r?.message?.content.find((c: any) => c.type === "toolCall");
		expect(rebuilt?.name).toBe("Write");
		expect(rebuilt?.arguments).toEqual({ file_path: "/tmp/x.ts", content: "console.log(1)" });
	});

	test("guided retry 原样复发(逐字节相同的不可解析 tool_call 框架) → 相似即停剥离提交, 不再二次泄漏", () => {
		const g = loadGuard();
		// JSON 形框架(无 arg_key/arg_value)不可解析 → 第一次 guided
		const body = `${tag("tool_call")}\n{"name":"Bash","arguments":{"command":"ls"}}\n${tag("tool_call", true)}`;
		const r1 = g.check(assistant([text(body)], "stop"));
		expect(r1?.retry).toBe(true);
		// 相同内容再入 → 指纹相同 → 剥离兜底(retry 只会原样复发)
		const r2 = g.check(assistant([text(body)], "stop"));
		expect(r2?.retry).toBeUndefined();
		expect(r2?.message?.content[0].text).not.toContain(tag("tool_call"));
	});
});

describe("output-anomaly-guard think-only 空输出(nudge 阶梯)", () => {
	function thinking(t: string): any {
		return { type: "thinking", thinking: t };
	}

	// 线索文案原文, 一字不改
	const NUDGE_HINT =
		"[Your previous response had no visible output. Please continue and produce a user-visible response.]";

	test("stop + 无 text 仅 thinking → guided retry(nudge 文案一字不改, 非 keepThinking 路径)", () => {
		const g = loadGuard();
		const r = g.check(assistant([thinking("内部推演了一堆")]));
		expect(r?.retry).toBe(true);
		expect(r?.retryHint).toBe(NUDGE_HINT);
		expect(r?.keepThinking).toBeUndefined();
	});

	test("stop + 纯空响应(无 text 无 thinking) → 同路 guided(谓词只看无可视输出)", () => {
		const g = loadGuard();
		const r = g.check(assistant([]));
		expect(r?.retry).toBe(true);
		expect(r?.retryHint).toBe(NUDGE_HINT);
	});

	test("stop + 空白 text(仅换行) + thinking → guided(空白不算可视输出)", () => {
		const g = loadGuard();
		const r = g.check(assistant([text("\n\n"), thinking("推演")]));
		expect(r?.retry).toBe(true);
	});

	test("阶梯: 第 1 次 guided → 第 2 次 silent(无 hint) → 第 3 次 placeholder(保 thinking + (no content) 尾块)", () => {
		const g = loadGuard();
		const mk = () => assistant([thinking("推演")]);
		const r1 = g.check(mk());
		expect(r1?.retry).toBe(true);
		expect(r1?.retryHint).toBe(NUDGE_HINT);
		const r2 = g.check(mk());
		expect(r2?.retry).toBe(true);
		expect(r2?.retryHint).toBeUndefined(); // think-only-silent: 共享 silent 预算
		const r3 = g.check(mk());
		expect(r3?.retry).toBeUndefined(); // 终局: accept(带占位 message 提交)
		const content = r3?.message?.content;
		expect(content?.some((c: any) => c.type === "thinking")).toBe(true); // thinking 块保留
		const last = content?.[content.length - 1];
		expect(last?.type).toBe("text");
		expect(last?.text).toBe("(no content)"); // 尾块: 不尾挂 thinking
	});

	test("FP 护栏: 正常陈述句不触发; sr=toolUse 仍走文本态工具调用; sr=length 仍走 resume(keepThinking)", () => {
		const g = loadGuard();
		expect(g.check(assistant([text("分析完成,结论如下。")]))).toBeUndefined();
		const a01 = g.check(assistant([thinking("x")], "toolUse"));
		expect(a01?.retry).toBe(true);
		expect(a01?.retryHint).not.toBe(NUDGE_HINT); // toollike hint, 非 nudge
		const len = g.check(assistant([text("被截断")], "length"));
		expect(len?.keepThinking).toBe(true);
	});

	test("新 turn(messageLength 变化) → thinkingOnly/silent 预算重置, 可重新 nudge", () => {
		const g = loadGuard();
		const call = (msg: any, len: number) =>
			g.handlers.output_check?.({ type: "output_check", message: msg, messageLength: len });
		const mk = () => assistant([thinking("推演")]);
		expect(call(mk(), 5)?.retryHint).toBe(NUDGE_HINT); // turn A: guided
		expect(call(mk(), 5)?.retryHint).toBeUndefined(); // turn A: silent
		const r3 = call(mk(), 5);
		expect(r3?.message?.content[r3.message.content.length - 1]?.text).toBe("(no content)"); // turn A: 终局
		const rb = call(mk(), 6); // turn B: len 变 → 重置
		expect(rb?.retry).toBe(true);
		expect(rb?.retryHint).toBe(NUDGE_HINT);
	});
});

describe("output-anomaly-guard no-toolCall 分支检测面补齐(编码重度/reasoning 整行重复, 仅 sr=stop)", () => {
	function thinking(t: string): any {
		return { type: "thinking", thinking: t };
	}
	function repeated(line: string, n: number): string {
		return Array.from({ length: n }, () => line).join("\n");
	}

	test("stop + 无 toolCall + reasoning 整行重复(>10 且占比>20%) → silent retry(此前仅在 has-toolCall 分支检测)", () => {
		const g = loadGuard();
		const r = g.check(assistant([thinking(repeated("我应该停下来想想", 51)), text("结论如上。")]));
		expect(r?.retry).toBe(true);
		expect(r?.retryHint).toBeUndefined(); // silent
	});

	test("stop + 无 toolCall + 重度编码损坏(残留可视 text) → guided retry(encoding hint)", () => {
		const g = loadGuard();
		const bad = String.fromCharCode(0xfffd);
		const r = g.check(assistant([text(`ok${bad.repeat(6)}`)]));
		expect(r?.retry).toBe(true);
		expect(r?.retryHint).toBeTruthy();
	});

	test("stop + 无 toolCall + reasoning 重复未过阈值(≤10) → accept(undefined)", () => {
		const g = loadGuard();
		const r = g.check(assistant([thinking(repeated("x".repeat(20), 10)), text("结论。")]));
		expect(r).toBeUndefined();
	});

	test("FP 护栏: thinking 重复但占比被稀释(<20%) → accept(undefined)", () => {
		const g = loadGuard();
		const short = repeated("a", 11);
		// 稀释串须是自然文本: unit-run 上线后, 单字符长连跑(旧填充 "Z".repeat(200))本身就是退化指纹, 会误触
		const other =
			"lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua enim minim veniam quis";
		const r = g.check(assistant([thinking(`${short}\n${other}`), text("结论如上。")]));
		expect(r).toBeUndefined();
	});
});

describe("output-anomaly-guard unit-run 单元连跑(退化输出的常见指纹)", () => {
	function thinking(t: string): any {
		return { type: "thinking", thinking: t };
	}

	test("has toolCall + thinking 内 ' —' 空白分隔连跑 ≥50 → silent retry(行内形态, 行级整行重复抓不到)", () => {
		const g = loadGuard();
		const spam = " —".repeat(200); // 400 字符, 单元 " —"(空格+em-dash)并入重复
		const r = g.check(assistant([text("正常回答"), thinking(`分析 ${spam} 分析`), toolCall()]));
		expect(r?.retry).toBe(true);
		expect(r?.retryHint).toBeUndefined(); // silent, 无 hint
	});

	test("no-toolCall + thinking 内 em-dash 连续 ≥100 → silent(检测面补齐验证)", () => {
		const g = loadGuard();
		const r = g.check(assistant([thinking(`推演 ${"—".repeat(120)} 继续`), text("结论如上。")]));
		expect(r?.retry).toBe(true);
		expect(r?.retryHint).toBeUndefined();
	});

	test("no-toolCall + text 内单字符连跑 ≥100 → silent", () => {
		const g = loadGuard();
		const r = g.check(assistant([text(`前情提要 ${"a".repeat(150)} 后续`)]));
		expect(r?.retry).toBe(true);
	});

	test("首个短连跑(<100)不遮蔽后续 ≥100 连跑 → silent(a×99 + | + —×120, 续扫修遮蔽)", () => {
		const g = loadGuard();
		const r = g.check(assistant([text(`排比 ${"a".repeat(99)}|${"—".repeat(120)} 终`)]));
		expect(r?.retry).toBe(true);
		expect(r?.retryHint).toBeUndefined(); // unit-run-silent
	});

	test("预算: 同 turn 第 2 次 unit-run → silent 共享预算耗尽 → accept(undefined)", () => {
		const g = loadGuard();
		const mk = () => assistant([text("正常回答"), thinking(`推演 ${"—".repeat(120)} 收束`), toolCall()]);
		const r1 = g.check(mk());
		expect(r1?.retry).toBe(true);
		const r2 = g.check(mk());
		expect(r2).toBeUndefined(); // unit-run-exhausted → 无决策
	});

	test("FP 护栏: 正当分隔线(30 连字符×3 行, has toolCall) → accept(连跑 <100 不触发)", () => {
		const g = loadGuard();
		const r = g.check(assistant([text(`${"-".repeat(30)}\n${"-".repeat(30)}\n${"-".repeat(30)}`), toolCall()]));
		expect(r).toBeUndefined();
	});

	test("FP 护栏: 少量 em-dash 装饰(×10, 连跑 20 字符) → accept", () => {
		const g = loadGuard();
		const r = g.check(
			assistant([text("正常回答"), thinking(`要点 — 要点二 — 要点三 ${" —".repeat(10)} 完`), toolCall()]),
		);
		expect(r).toBeUndefined();
	});
});

// 盲区补齐(仅 toollike 面; 早停强化与其检测有 verification 交互, 暂不迁移)。
describe("output-anomaly-guard 盲区补齐(JSON 计划命令 / thinking 泄漏伪调用)", () => {
	function thinking(t: string): any {
		return { type: "thinking", thinking: t };
	}

	test("sr=toolUse + JSON 计划命令文本(无结构化块) → toollike guided retry", () => {
		const g = loadGuard();
		const body = 'Plan:\n{"commands": [{"keystrokes": "ls -la"}]}';
		const r = g.check(assistant([text(body)], "toolUse"));
		expect(r?.retry).toBe(true);
		expect(r?.retryHint).toBeTruthy();
	});

	test("sr=stop + JSON 计划命令写成文本 → guided retry(文本形态兜底)", () => {
		const g = loadGuard();
		const r = g.check(assistant([text('{"command": "make build"}')]));
		expect(r?.retry).toBe(true);
	});

	test("toollike 伪调用标记泄漏进 thinking(text 正常) → guided retry(检索面扫 text+thinking)", () => {
		const g = loadGuard();
		const LT = String.fromCharCode(60);
		const r = g.check(assistant([text("思考中。"), thinking(`${LT}tool_call${LT}\n{"name":"Bash"}`)]));
		expect(r?.retry).toBe(true);
	});

	test("FP 护栏: 正文正当 JSON(键名非 commands/keystrokes) → 不误报。stop 正常收尾 → accept", () => {
		const g = loadGuard();
		const r = g.check(assistant([text('配置项写入 {"options": {"build": true}}, 收工。')]));
		expect(r).toBeUndefined();
	});

	test("FP 护栏(误报收紧): 散文引出的 commands/keystrokes JSON 示例(非 { 开场) → accept; 同键开场门只认开场 JSON 文档", () => {
		const g = loadGuard();
		const r = g.check(
			assistant([
				text(
					'用法示例: 请求体形如 {"commands": [{"keystrokes": "ls -la"}]}, 按帧发送即可。以上是对 keystrokes 协议的说明, 供参考。',
				),
			]),
		);
		expect(r).toBeUndefined();
	});

	test("FP 护栏: 弱意图(let me)+ 完成句 + 长正文 → 沿用严格尾判不新增", () => {
		const g = loadGuard();
		const long = "分析如下。".repeat(120); // >240 字符, 弱意图且非尾判形状 → accept
		const r = g.check(assistant([text(`结果没有问题。${long}Let me describe the outcome clearly.`)]));
		expect(r).toBeUndefined();
	});
});
