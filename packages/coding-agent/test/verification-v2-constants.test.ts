// verification-v2 预算常量默认值(总墙钟预算取代次数 cap;假定 env 全未设)。
import { describe, expect, it } from "vitest";
import {
	AUDIT_BUDGET_MS,
	CHECKS_MAX,
	DEEP_REVIEW,
	HARD_TIMEOUT_MS,
	NOT_CHECKED_MAX,
	NOTES_MAX,
	RERUN_ALIGNED_WITNESS,
	SOFT_TIMEOUT_RATIO,
	SUBMIT_STEER_AT_TURNS,
} from "../extensions/lingcode/verification-v2/constants.ts";

describe("verification-v2 预算常量默认值", () => {
	it("硬限 2700s;收口档 ratio 2/3(满额时=1800s)", () => {
		expect(HARD_TIMEOUT_MS).toBe(45 * 60 * 1000);
		expect(Math.floor(HARD_TIMEOUT_MS * SOFT_TIMEOUT_RATIO)).toBe(30 * 60 * 1000);
	});

	it("三个观察类列表各自独立上限;turn 催办为 MAX_TURNS-6=94", () => {
		expect(CHECKS_MAX).toBe(20);
		expect(NOT_CHECKED_MAX).toBe(8);
		expect(NOTES_MAX).toBe(4);
		expect(SUBMIT_STEER_AT_TURNS).toBe(94);
	});

	it("任务级审计总预算 = 2×HARD = 5400s(最坏总烧 3×HARD)", () => {
		expect(AUDIT_BUDGET_MS).toBe(2 * HARD_TIMEOUT_MS);
		expect(AUDIT_BUDGET_MS / 1000).toBe(90 * 60);
	});

	it("默认开启:ALIGNED check 级 witness 复跑", () => {
		expect(RERUN_ALIGNED_WITNESS).toBe(true);
	});

	it("DEEP_REVIEW 单开关默认关闭(关闭时提示词块与 trigger 强校验同时关闭)", () => {
		expect(DEEP_REVIEW).toBe(false);
	});
});
