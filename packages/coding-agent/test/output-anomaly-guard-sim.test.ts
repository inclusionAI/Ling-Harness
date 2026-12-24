/**
 * LingCode: output-anomaly-guard 状态机模拟测试 —— 直接驱动 guard 的 output_check 处理实例
 * (createOutputGuardHandler, 无需 ai 包), 验证 turn 边界 / 各情况计数 / 盲区修复 / toollike 重建与剥离。
 * 逻辑现居 extensions/lingcode/output-anomaly-guard/handler.ts,按实例(per-session)自管状态;
 * 日志经 opts.logger 注入断言(默认在 index.ts 传 logExtensionTelemetry)。
 */
import { describe, expect, it, vi } from "vitest";

import { createOutputGuardHandler } from "../extensions/lingcode/output-anomaly-guard/handler.ts";

function assistantMsg(content: any[], stopReason = "stop", responseId = "r"): any {
	return { role: "assistant", content, stopReason, responseId, timestamp: 0 };
}
const text = (t: string) => ({ type: "text", text: t });
const toolCall = () => ({ type: "toolCall", id: "tc", name: "Bash", arguments: {} });
// 构造一条命巨量重复的正文(>10000 字符 / >2000 词 / uniqueRatio 极低)
const REPEAT = "done ".repeat(5500);

/** 创建一个 handler 实例并返回驱动函数 check(message, messageLength), messageLength 默认恒定(同 turn)。 */
function useGuard() {
	const logger = vi.fn();
	const handler = createOutputGuardHandler({ sessionLabel: "test", logger });
	const check = (message: any, messageLength = 10) => handler(message, { messageLength });
	return { check, logger };
}

describe("output-anomaly-guard 状态机", () => {
	it("无 toolCall + toollike 命中 → guided(toollikeHint), 日志带 session 维度", () => {
		const { check, logger } = useGuard();
		const r = check(assistantMsg([text("[Tool call: bash]\nls -la")]));
		expect(r?.retry).toBe(true);
		expect(r?.retryHint).toContain("plain text");
		const logged = logger.mock.calls.map((c) => String(c[0]));
		expect(logged.some((s) => s.includes("toollike-guided"))).toBe(true);
		expect(logged.some((s) => s.includes("session=test"))).toBe(true);
	});

	it("无 toolCall 无退化 stop → accept(undefined); length 截断 → resume-guided(续写提示 + keepThinking)", () => {
		const { check } = useGuard();
		// stop + 无 toolCall + 无意图: 不再钝化重试(早停意图接管, 仅命中行动意图才重试)
		const rStop = check(assistantMsg([text("光说不做,没用工具")], "stop"));
		expect(rStop).toBeUndefined();
		// length 截断 + 无 toolCall: resume-guided(保留思考 + 续写提示, keepThinking), 非旧 silent 相同重采
		const rLen = check(assistantMsg([text("一段被截断的回答")], "length"));
		expect(rLen?.retry).toBe(true);
		expect(rLen?.retryHint).toContain("Output token limit hit");
		expect(rLen?.keepThinking).toBe(true);
	});

	it("有 toolCall 且无退化 → accept(undefined)", () => {
		const { check } = useGuard();
		const r = check(assistantMsg([text("done"), toolCall()]));
		expect(r).toBeUndefined();
	});

	it("有 toolCall + 巨量重复 → guided(repetitionHint)", () => {
		const { check } = useGuard();
		const r = check(assistantMsg([text(REPEAT), toolCall()]));
		expect(r?.retry).toBe(true);
		expect(r?.retryHint).toContain("repeats");
	});

	it("lengthMax=2: 同 turn 第 1/2 次 length-resume → retry; 第 3 次耗尽 accept", () => {
		const { check } = useGuard();
		const r1 = check(assistantMsg([text("一段被截断的回答")], "length"));
		expect(r1?.retry).toBe(true); // length-resume 1
		expect(r1?.keepThinking).toBe(true);
		const r2 = check(assistantMsg([text("又超长了")], "length")); // 同 turn, 第 2 次(未耗尽)
		expect(r2?.retry).toBe(true);
		expect(r2?.keepThinking).toBe(true);
		const r3 = check(assistantMsg([text("再超长")], "length")); // 第 3 次 → 耗尽 accept
		expect(r3).toBeUndefined();
	});

	it("turn 边界 messageLength 变 → 重置 length 预算", () => {
		const { check } = useGuard();
		expect(check(assistantMsg([text("一段被截断的回答")], "length"), 10)?.retry).toBe(true); // length 1
		expect(check(assistantMsg([text("又超长了")], "length"), 10)?.retry).toBe(true); // length 2
		expect(check(assistantMsg([text("再超长")], "length"), 10)).toBeUndefined(); // 3 → 耗尽
		const r4 = check(assistantMsg([text("再超长")], "length"), 100); // 新 turn → reset
		expect(r4?.retry).toBe(true); // length 又可用
		expect(r4?.keepThinking).toBe(true);
	});

	it("【盲区修复】toollike guided 后, 有 toolCall + 巨量重复 → rep guided(不再 accept 漏)", () => {
		const { check } = useGuard();
		// turn1: 无 toolCall + toollike → guided(toollike), toollikeUsed=1
		const r1 = check(assistantMsg([text("[Tool call: bash]\nls")]));
		expect(r1?.retry).toBe(true);
		expect(r1?.retryHint).toContain("plain text");
		// 同 turn: guided 重采产物有 toolCall + 巨量重复 → 应 rep guided, 不该直接 accept
		const r2 = check(assistantMsg([text(REPEAT), toolCall()]));
		expect(r2?.retry).toBe(true);
		expect(r2?.retryHint).toContain("repeats");
	});

	it("guided(toollike) 后, 有 toolCall 且无退化 → accept(真正纠正成功)", () => {
		const { check } = useGuard();
		check(assistantMsg([text("[Tool call: bash]\nls")])); // toollike guided
		const r2 = check(assistantMsg([text("好的,已用协议"), toolCall()]));
		expect(r2).toBeUndefined(); // 有 toolCall 无退化 → accept
	});

	it("error/aborted stopReason → 不重试不净化(undefined); 非 assistant 消息不处理", () => {
		const { check } = useGuard();
		const r = check(assistantMsg([text("[Tool call: bash]")], "error"));
		expect(r).toBeUndefined();
		expect(check({ role: "user", content: [text("hi")] })).toBeUndefined();
	});

	it("整行精确重复(有 toolCall)→ silent 兜底", () => {
		const { check } = useGuard();
		const line = "same line repeated again and again for testing";
		const repText = Array.from({ length: 15 }, () => line).join("\n");
		const r = check(assistantMsg([text(repText), toolCall()]));
		expect(r?.retry).toBe(true);
		expect(r?.retryHint).toBeUndefined(); // 整行重复 = silent(无 hint)
	});

	it("toollikeMax=2: 相同指纹二次 → 相似即停; 预算耗尽且无框架文本可剥 → 放行", () => {
		const { check } = useGuard();
		// 第 1 次 bracket 形 → guided 1/2
		expect(check(assistantMsg([text("[Tool call: bash]\nls")]))?.retry).toBe(true);
		// 相同内容二次 → 指纹相同 → 相似即停; bracket 形无 <tool_call> 框架可剥 → 放行(undefined)
		expect(check(assistantMsg([text("[Tool call: bash]\nls")]))).toBeUndefined();
		// 新 turn: 相异内容 → guided 1/2 (计数已重置)
		expect(check(assistantMsg([text("[Tool call: bash]\nls -la")]), 100)?.retry).toBe(true);
		// 同 turn 相异第二次 → guided 2/2
		expect(check(assistantMsg([text("[Tool call: bash]\ncat f")]), 100)?.retry).toBe(true);
		// 同 turn 第三次 → 预算耗尽, 无框架文本可剥 → 放行
		expect(check(assistantMsg([text("[Tool call: bash]\ndu -h")]), 100)).toBeUndefined();
	});

	it("早停: stop + 行动意图(stop, 以:结尾) → guided; prematureMax=1 同 turn 二次 → accept", () => {
		const { check } = useGuard();
		const r1 = check(assistantMsg([text("Let me check the file:")], "stop"));
		expect(r1?.retry).toBe(true);
		expect(r1?.retryHint).toBeTruthy();
		const r2 = check(assistantMsg([text("Let me run the tests")], "stop"));
		expect(r2).toBeUndefined(); // premature 耗尽
		// 新 turn(messageLength 100)重置
		const r3 = check(assistantMsg([text("我来检查一下日志:")], "stop"), 100);
		expect(r3?.retry).toBe(true); // premature 又可用
	});

	it("observe 模式(LINGCODE_OUTPUT_ANOMALY_OBSERVE=1): 命中只 log 不重试不净化", () => {
		const prev = process.env.LINGCODE_OUTPUT_ANOMALY_OBSERVE;
		process.env.LINGCODE_OUTPUT_ANOMALY_OBSERVE = "1";
		try {
			const { check, logger } = useGuard();
			const r = check(assistantMsg([text("[Tool call: bash]")]));
			expect(r).toBeUndefined(); // observe 不重试不净化
			const lines = logger.mock.calls.map((c) => String(c[0]));
			expect(lines.some((s) => s.includes("[output-anomaly][observe]"))).toBe(true);
		} finally {
			if (prev === undefined) delete process.env.LINGCODE_OUTPUT_ANOMALY_OBSERVE;
			else process.env.LINGCODE_OUTPUT_ANOMALY_OBSERVE = prev;
		}
	});
});

// 轨迹盲区回归(仅 toollike/think-only 面; 早停强化暂不迁移)。
describe("轨迹盲区回归(JSON 计划命令 / thinking 泄漏 / 空文本退化)", () => {
	// 构造 thinking 块
	const thinking = (t: string) => ({ type: "thinking", thinking: t });

	it('JSON 计划命令({"commands":[{keystrokes}]}) 无 toolCall → toollike guided', () => {
		const { check } = useGuard();
		const jsonPlan =
			'{\n  "analysis": "Rewrote the demo generator. Need to build it and check the output.",\n  "commands": [\n    {\n      "keystrokes": "cargo build --release --offline 2>&1 | head -20\\n./run-demo.sh\\ndiff expected/demo.txt actual/demo.txt\\n",\n      "timeout": 30\n    }\n  ]\n}';
		const r = check(assistantMsg([text(jsonPlan)]));
		expect(r?.retry).toBe(true);
		expect(r?.retryHint).toContain("plain text");
	});

	it("tool_call XML 泄漏进 thinking(text 空) → toollike guided", () => {
		const { check } = useGuard();
		// 伪 tool_call XML 泄漏进 thinking, text 空(检测面扫 text+thinking; 尖括号用 char 组装避免源码被吞)
		const LT = String.fromCharCode(60);
		const leaked = `... - /workspace/demo/notes.txt - sample encoding${LT}/tool_call${LT}`;
		const r = check(assistantMsg([thinking(leaked)]));
		expect(r?.retry).toBe(true);
		expect(r?.retryHint).toContain("plain text");
	});

	it("空文本 + 非空 thinking(无 tool_call 泄漏) → think-only guided(nudge)", () => {
		const { check } = useGuard();
		const r = check(assistantMsg([thinking("I need to restructure this more carefully.")]));
		expect(r?.retry).toBe(true);
		expect(r?.retryHint).toContain("no visible output");
	});
});
