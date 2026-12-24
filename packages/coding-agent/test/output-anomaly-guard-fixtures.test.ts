/**
 * LingCode: 泄漏样本回放(覆盖完整框架、截断与残段形态)。
 * fixture: test/fixtures/output-anomaly/leak-samples.json — 小体量合成样本
 * (complete frame ≤1.5k / 截断 ≤800 字符)。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createOutputGuardHandler } from "../extensions/lingcode/output-anomaly-guard/handler.ts";
import { parseLiteralToolCalls } from "../extensions/lingcode/output-anomaly-guard/parse.ts";

interface LeakSample {
	label: string;
	session: string;
	finish: string;
	complete_frame: boolean;
	content: string;
}

const FIXTURE = join(import.meta.dirname, "fixtures/output-anomaly/leak-samples.json");

/** 构造满足 AssistantMessage 必填字段的测试消息。 */
function leakMessage(content: string, responseId: string, stopReason: "toolUse" | "stop" = "toolUse") {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text: content }],
		api: "openai-completions" as const,
		provider: "openai",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		responseId,
		timestamp: 0,
	};
}

describe("泄漏样本回放", () => {
	const samples = JSON.parse(readFileSync(FIXTURE, "utf-8")) as LeakSample[];

	it("fixture 至少含 2 个完整框架 + 1 个截断样本", () => {
		expect(samples.filter((s) => s.complete_frame).length).toBeGreaterThanOrEqual(2);
		expect(samples.some((s) => !s.complete_frame)).toBe(true);
	});

	it("完整框架样本 100% 重建: name 非空、arguments 可用、结构化 toolCall 上会话", () => {
		const complete = samples.filter((s) => s.complete_frame);
		let rebuilt = 0;
		for (const s of complete) {
			const { calls, remainder } = parseLiteralToolCalls(s.content);
			const ok = calls.filter((c) => c.complete && c.name);
			expect(ok.length, s.label).toBeGreaterThan(0);
			for (const c of ok) {
				expect(typeof c.args).toBe("object");
				for (const [k, v] of Object.entries(c.args)) {
					expect(k.length, `${s.label} arg=${k}`).toBeGreaterThan(0);
					expect(["string", "number", "boolean", "object"].includes(typeof v), `${s.label} arg=${k}`).toBe(true);
				}
			}
			// guard 全链路: sr=toolUse + 框架正文 → 重建提交
			const handler = createOutputGuardHandler({ sessionLabel: s.label.slice(0, 8) });
			const r = handler(leakMessage(s.content, s.label, "toolUse"), { messageLength: 9 });
			expect(r?.retry, s.label).toBeUndefined();
			const content = (r?.message?.content ?? []) as any[];
			const toolCalls = content.filter((b: any) => b.type === "toolCall");
			expect(toolCalls.length, s.label).toBe(ok.length);
			// 框架文本不再残留在正文
			const textAfter = content.find((b: any) => b.type === "text")?.text ?? "";
			expect(textAfter).not.toContain("<tool_call");
			if (remainder.length > 0) expect(textAfter).toContain(remainder);
			rebuilt++;
		}
		expect(rebuilt).toBe(complete.length);
	});

	it("截断/无开口样本: 不可重建 → 首次 guided retry(而非把坏正文提交)", () => {
		const truncated = samples.filter((s) => !s.complete_frame);
		for (const s of truncated) {
			const { calls } = parseLiteralToolCalls(s.content);
			expect(calls.filter((c) => c.complete && c.name).length, s.label).toBe(0);
			const handler = createOutputGuardHandler({ sessionLabel: "replay" });
			const r = handler(leakMessage(s.content, s.label, "stop"), { messageLength: 9 });
			// 无框架开口(尾部残段)的样本: 无 <tool_call 开口 → 同样从 toollike 兜底信号进入 guided
			expect(r?.retry, s.label).toBe(true);
		}
	});
});
