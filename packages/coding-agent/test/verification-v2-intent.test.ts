// verification-v2 请求原文材料单测:只取 user 消息、原文交给模型、quote 逐字校验。

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { buildTaskMaterial, collectUserTexts, quoteInTask } from "../extensions/lingcode/verification-v2/intent.ts";

function userEntry(id: string, text: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: { role: "user", content: [{ type: "text", text }] },
	} as SessionEntry;
}

function customEntry(id: string, text: string): SessionEntry {
	return {
		type: "custom_message",
		id,
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		customType: "auditNudge",
		content: [{ type: "text", text }],
	} as unknown as SessionEntry;
}

describe("请求原文材料", () => {
	it("只取 user 消息;gate 续灌/notification 不进请求原文", () => {
		const texts = collectUserTexts([
			userEntry("1", "请实现按字母序排序,并保持错误串为 invalid input。"),
			customEntry("2", "This session has 3 changed file(s) that have not been reviewed..."),
			userEntry("3", "另外不要改动公开 API 的签名。"),
		]);
		expect(texts).toHaveLength(2);
		expect(texts[1]).toContain("不要改动公开 API");
	});

	it("harness 自己的 user 角色消息(软截止 steer)不算请求原文", () => {
		const texts = collectUserTexts([
			userEntry(
				"1",
				"[harness] Time check: about 720s of your wall-clock budget remain. When it runs out this run is stopped.",
			),
			userEntry("2", "请实现按字母序排序,并保持错误串为 invalid input。"),
		]);
		expect(texts).toEqual(["请实现按字母序排序,并保持错误串为 invalid input。"]);
	});

	it("原文不切句:opening / amendments / fullText 原样保留", () => {
		const first =
			"Add a retry helper to the demo client.\n\nRequirements\n1. Identical requests reuse one cached response.\n- The `DEMO_PATH` variable may contain quoted entries; normalize and deduplicate.";
		const second = "Remember to run the demo tests before finishing.";
		const material = buildTaskMaterial([userEntry("1", first), userEntry("2", second)]);
		expect(material.opening).toBe(first);
		expect(material.amendments).toEqual([second]);
		expect(material.fullText).toContain("normalize and deduplicate");
		expect(material.fullText).toContain("run the demo tests before finishing");
	});

	it("quote 逐字:折叠空白可通过,改写不通过,过短不通过", () => {
		const task =
			"Expose queue stats via `queue_info()` with numeric fields: `queued`, `active`, `done`, and `failed`.";
		expect(quoteInTask("Expose queue stats via `queue_info()`", task)).toBe(true);
		expect(quoteInTask("Expose  queue   stats via `queue_info()`", task)).toBe(true);
		expect(quoteInTask("expose cache statistics", task)).toBe(false);
		expect(quoteInTask("queued", task)).toBe(false);
	});
});
