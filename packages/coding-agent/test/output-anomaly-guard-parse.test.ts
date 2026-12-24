/**
 * LingCode: output-anomaly-guard 字面量 tool-call 框架解析/重建/剥离单测。
 * 覆盖 Hermes 形 <tool_call>Name + <arg_key>/<arg_value> 对, 标记间夹 \n; 截断(无闭合/值未终结)不可重建。
 */
import { describe, expect, it } from "vitest";
import { createOutputGuardHandler } from "../extensions/lingcode/output-anomaly-guard/handler.ts";
import {
	hasLiteralToolCallFramework,
	type ParsedLiteralToolCall,
	parseLiteralToolCalls,
	stripLiteralToolCallFrameworks,
} from "../extensions/lingcode/output-anomaly-guard/parse.ts";

const LT = String.fromCharCode(60);
const GT = String.fromCharCode(62);
const OT = `${LT}tool_call${GT}`;
const CT = `${LT}/tool_call${GT}`;

function msg(content: any[], stopReason = "toolUse"): any {
	return { role: "assistant", content, stopReason, responseId: "resp-1", timestamp: 0 };
}
const text = (t: string) => ({ type: "text", text: t });

describe("parseLiteralToolCalls", () => {
	it("解析 Hermes 形 Write 双参数(标记间夹 \\n)", () => {
		const body =
			`${OT}Write\n${LT}arg_key${GT}file_path${LT}/arg_key${GT}\n${LT}arg_value${GT}/tmp/probe.ts${LT}/arg_value${GT}` +
			`${LT}arg_key${GT}content${LT}/arg_key${GT}\n${LT}arg_value${GT}import { x } from "./y";\nconsole.log(x);${LT}/arg_value${GT}\n${CT}`;
		const { remainder, calls } = parseLiteralToolCalls(body);
		expect(remainder).toBe("");
		expect(calls).toEqual([
			{
				name: "Write",
				args: { file_path: "/tmp/probe.ts", content: 'import { x } from "./y";\nconsole.log(x);' },
				complete: true,
			},
		]);
	});

	it("JSON 形参数值解析为对象(结构化参数), 字符串值保留原样", () => {
		const body = `${OT}Bash${LT}arg_key${GT}command${LT}/arg_key${GT}${LT}arg_value${GT}ls -la${LT}/arg_value${GT}${LT}arg_key${GT}meta${LT}/arg_key${GT}${LT}arg_value${GT}{"a":1}${LT}/arg_value${GT}${CT}`;
		const { calls } = parseLiteralToolCalls(body);
		expect(calls[0]?.complete).toBe(true);
		expect(calls[0]?.args).toEqual({ command: "ls -la", meta: { a: 1 } });
	});

	it("框架前的普通文本保留为 remainder", () => {
		const body = `All 30 pass. Now writing the probe.\n${OT}Bash${LT}arg_key${GT}command${LT}/arg_key${GT}${LT}arg_value${GT}ls${LT}/arg_value${GT}${CT}`;
		const { remainder, calls } = parseLiteralToolCalls(body);
		expect(remainder).toBe("All 30 pass. Now writing the probe.");
		expect(calls).toHaveLength(1);
		expect(calls[0]?.name).toBe("Bash");
	});

	it("多框架逐个解析", () => {
		const body = `${OT}Read${LT}arg_key${GT}path${LT}/arg_key${GT}${LT}arg_value${GT}/a${LT}/arg_value${GT}${CT}${OT}Read${LT}arg_key${GT}path${LT}/arg_key${GT}${LT}arg_value${GT}/b${LT}/arg_value${GT}${CT}`;
		const { calls } = parseLiteralToolCalls(body);
		expect(calls).toHaveLength(2);
		expect(calls.every((c: ParsedLiteralToolCall) => c.complete && c.name === "Read")).toBe(true);
	});

	it("截断泄漏(无闭合)不可重建; 值中间截断不可重建", () => {
		const truncated = `${OT}Bash\n${LT}arg_key${GT}command${LT}/arg_key${GT}\n${LT}arg_value${GT}grep -rn "x" /app/src | head`;
		const r1 = parseLiteralToolCalls(truncated);
		expect(r1.calls[0]?.complete).toBe(false);

		const halfValue = `${OT}Write${LT}arg_key${GT}content${LT}/arg_key${GT}${LT}arg_value${GT}const a = 1;<<<unterminated`;
		const r2 = parseLiteralToolCalls(halfValue);
		expect(r2.calls[0]?.complete).toBe(false);
		expect(hasLiteralToolCallFramework(halfValue)).toBe(true);
	});

	it("对抗样本: body 残余非空白/畸形块判 incomplete(回退 guided, 代价有界)", () => {
		const adversarial = `${OT}Write${LT}arg_key${GT}content${LT}/arg_key${GT}${LT}arg_value${GT}script${LT}/arg_value${GT}JUNK${CT}`;
		const { calls } = parseLiteralToolCalls(adversarial);
		expect(calls[0]?.complete).toBe(false);
	});

	it("无框架文本原样返回(不误剥正文)", () => {
		const plain = "The function takes a parameter and returns. [Tool call: bash] is prose here.";
		const { remainder, calls } = parseLiteralToolCalls(plain);
		expect(calls).toHaveLength(0);
		expect(stripLiteralToolCallFrameworks(plain)).toBe(plain);
		expect(remainder).toBe(plain.trim());
	});

	it("strip 移除框架保留文本、移除截断框架", () => {
		const mixed = `note\n${OT}Bash${LT}arg_key${GT}command${LT}/arg_key${GT}${LT}arg_value${GT}ls${LT}/arg_value${GT}${CT}\nafter`;
		expect(stripLiteralToolCallFrameworks(mixed)).toBe("note\nafter");
		const under = `${OT}Bash start of leaked frame that never closed`;
		expect(stripLiteralToolCallFrameworks(under)).toBe("");
	});
});

describe("guard handler × 字面量重建", () => {
	it("sr=toolUse + 完整框架 → 重建提交(保留 thinking, 补文本, 合成 toolCall id 可关联)", () => {
		const logger = () => {};
		const handler = createOutputGuardHandler({ sessionLabel: "sid-12345678", logger });
		const thinking = { type: "thinking", thinking: "plan the write" };
		const body = `writing probe\n${OT}Write\n${LT}arg_key${GT}file_path${LT}/arg_key${GT}\n${LT}arg_value${GT}/tmp/t.ts${LT}/arg_value${GT}${LT}arg_key${GT}content${LT}/arg_key${GT}\n${LT}arg_value${GT}export {};${LT}/arg_value${GT}\n${CT}`;
		const r = handler(msg([thinking, text(body)]), { messageLength: 3 });
		expect(r?.retry).toBeUndefined();
		const content = (r?.message?.content ?? []) as any[];
		expect(content.some((b: any) => b.type === "thinking" && b.thinking === "plan the write")).toBe(true);
		const rebuilt = content.find((b: any) => b.type === "toolCall");
		expect(rebuilt?.name).toBe("Write");
		expect(rebuilt?.arguments).toEqual({ file_path: "/tmp/t.ts", content: "export {};" });
		expect(rebuilt?.id).toMatch(/^guard-resp-1-0$/);
		const txt = content.find((b: any) => b.type === "text");
		expect(txt?.text).toBe("writing probe");
	});

	it("重建不占重试预算: 同 turn 连续两轮完整框架泄漏均独立重建(不再 guided)", () => {
		const handler = createOutputGuardHandler({});
		const frame = (p: string) =>
			`${OT}Write${LT}arg_key${GT}file_path${LT}/arg_key${GT}${LT}arg_value${GT}${p}${LT}/arg_value${GT}${CT}`;
		const r1 = handler(msg([text(frame("/a"))]), { messageLength: 5 });
		const r2 = handler(msg([text(frame("/b"))]), { messageLength: 5 });
		expect(r1?.message?.content.some((b: any) => b.type === "toolCall" && b.arguments.file_path === "/a")).toBe(true);
		expect(r2?.message?.content.some((b: any) => b.type === "toolCall" && b.arguments.file_path === "/b")).toBe(true);
	});

	it("length 截断仍走 resume-guided(与重建互不影响)", () => {
		const handler = createOutputGuardHandler({});
		const r = handler(msg([text("长输出被截断")], "length"), { messageLength: 5 });
		expect(r?.retry).toBe(true);
		expect(r?.keepThinking).toBe(true);
	});
});
