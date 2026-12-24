// DEEP_REVIEW 单开关的提示词变体回归。
// 关闭时只测"没有变体标记 + 保留基础自驳句";开启时测五块齐全。两边都必须保留
// 历史锁定字面量(防重构时静默丢合同),且输出里不得残留未解析的模板插值。
// 关闭时的全文按 hash/字节数钉死 —— substring 断言挡不住任意一句基础的静默漂移。
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DEEP_REVIEW } from "../extensions/lingcode/verification-v2/constants.ts";
import {
	AUDITOR_SYSTEM_PROMPT,
	buildAuditorSystemPrompt,
	buildReworkText,
	renderPack,
} from "../extensions/lingcode/verification-v2/prompt.ts";
import { type AuditFinding, buildSubmittedFindingSchema } from "../extensions/lingcode/verification-v2/schema.ts";

/** 五块各自的指纹:A 角度 / 驳倒判据 / trigger 规则 / 去重+sweep / C 运行面。 */
const VARIANT_MARKERS = [
	"Angle A - line-by-line",
	"Angle B - removed behavior",
	"Angle C - cross-file",
	"Angle D - language pitfalls",
	"Angle E - wrapper/proxy",
	"requires a constructible proof",
	"must carry trigger",
	"merge entries that describe the same defect",
	"One bounded sweep",
	"Runtime surface:",
];

/** 历史锁定字面量(taskliteral 用例消费),两种变体都不得丢。 */
const LOCKED_LITERALS = [
	"literal API surface",
	"existing sibling function or module",
	"public-entry build or type check",
	"A partial submitted report survives the clock",
	"not_checked",
];

function findingWithTrigger(trigger: string): AuditFinding {
	return {
		class: "DEFECT",
		basis: "witness",
		priority: "P0",
		path: "src/x.ts",
		line: 3,
		title: "空输入返回 0",
		expected: "抛错",
		observed: "返回 0",
		trigger,
		evidence: { command: "node -e 'print(0)'", output: "0" },
	};
}

describe("DEEP_REVIEW 提示词变体", () => {
	it("基线:无任何变体标记,保留旧自驳句式,锁定字面量齐全", () => {
		const base = buildAuditorSystemPrompt({ deepReview: false });
		for (const marker of VARIANT_MARKERS) expect(base).not.toContain(marker);
		expect(base).toContain("Submit only what survives its own refutation attempt.");
		for (const literal of LOCKED_LITERALS) expect(base).toContain(literal);
		expect(base).not.toContain("${");
	});

	it("变体:五块齐全,锁定字面量仍在,旧自驳句被展开版替换", () => {
		const variant = buildAuditorSystemPrompt({ deepReview: true });
		for (const marker of VARIANT_MARKERS) expect(variant).toContain(marker);
		expect(variant).not.toContain("Submit only what survives its own refutation attempt.");
		for (const literal of LOCKED_LITERALS) expect(variant).toContain(literal);
		expect(variant).not.toContain("${");
	});

	it("清理类只进 notes[],sweep 明确不凑数;trigger 规则含具体示例位", () => {
		const variant = buildAuditorSystemPrompt({ deepReview: true });
		expect(variant).toContain("go to notes[], never to findings[]");
		expect(variant).toContain("never pad");
		expect(variant).toContain("the concrete inputs or state");
	});

	it("单例接线:导出的 AUDITOR_SYSTEM_PROMPT 与 env 常量同源", () => {
		expect(AUDITOR_SYSTEM_PROMPT).toBe(buildAuditorSystemPrompt({ deepReview: DEEP_REVIEW }));
	});

	it("rework 清单展示 trigger(when:),无 trigger 的条目保持旧形状", () => {
		const text = buildReworkText([findingWithTrigger("empty input -> returns 0 instead of throwing")]);
		expect(text).toContain("(when: empty input -> returns 0 instead of throwing)");
		const without = buildReworkText([{ ...findingWithTrigger("x"), trigger: undefined }]);
		expect(without).not.toContain("(when:");
	});
});

// ---------- 关闭时零漂移守卫与开关消费面 ----------

/** 关闭时 prompt 全文钉死。任何对默认提示词文本/接缝的编辑都会失败:
 *  若是有意的默认提示词变更,请同时更新这两个常量。依赖 env 未设(与 constants 测试同假设)。 */
const BASELINE_SHA256 = "5983861fb659ea2bbc692b8ae6a88f6c35e7a808ff476a9c12a04669a30da6f3";
const BASELINE_BYTES = 8198;

describe("DEEP_REVIEW 关闭时零漂移守卫", () => {
	it("默认 prompt 全文 hash + 字节数钉死(任意文字/接缝漂移都会失败)", () => {
		const base = buildAuditorSystemPrompt({ deepReview: false });
		expect(Buffer.byteLength(base, "utf-8")).toBe(BASELINE_BYTES);
		expect(createHash("sha256").update(base, "utf-8").digest("hex")).toBe(BASELINE_SHA256);
	});

	it("wire schema 按开关分叉:关闭时不含 trigger,开启时含", () => {
		const off = buildSubmittedFindingSchema(false);
		const on = buildSubmittedFindingSchema(true);
		expect(Object.keys(off.properties)).not.toContain("trigger");
		expect(Object.keys(on.properties)).toContain("trigger");
		// 顺序守卫:trigger 仍在 observed 与 evidence 之间(on 臂 wire 形状)
		const keys = Object.keys(on.properties);
		expect(keys.indexOf("observed")).toBeLessThan(keys.indexOf("trigger"));
		expect(keys.indexOf("trigger")).toBeLessThan(keys.indexOf("evidence"));
	});

	it("renderPack 的 trigger 提示随开关(reviewPack 的 on 臂不再零覆盖)", () => {
		const task = { fullText: "Task: do the thing.", amendments: [] };
		const materials = { baseRef: "abc123456789", headSha: "def567", files: ["src/x.ts"], diffStat: "x" };
		const off = renderPack({ digest: "d", task, materials, deepReview: false });
		const on = renderPack({ digest: "d", task, materials, deepReview: true });
		expect(off).not.toContain("need trigger");
		expect(on).toContain("need trigger");
		// 除该 bullet 外,关闭/开启材料包其余字节一致(对照时材料层不引入第二变量)
		expect(
			on.replace(
				"; basis=authority|witness also need trigger (the concrete inputs/state that produce the wrong result)",
				"",
			),
		).toBe(off);
	});
});
