// 清理回归: v1 gate 删除后,subagent 侧仍被生产路径使用的两个文本生成器。
// taskOutcomeText 的 failed/killed 半成品回传原由 verification-evidence-recheck.test.ts 覆盖;
// buildSoftDeadlineSteer 的 subagent 副本原先只有字节相同的 gate 副本有断言。
import { describe, expect, it } from "vitest";
import { buildSoftDeadlineSteer } from "../extensions/lingcode/subagent/prompts.ts";
import { type SubTask, taskOutcomeText } from "../extensions/lingcode/subagent/tasks.ts";

const base: SubTask = {
	id: "task-1",
	status: "failed",
	description: "demo",
	agentName: "general-purpose",
	startedAt: 0,
	turnLimit: 10,
	errorMessage: "timed out after 1800s",
};

describe("subagent taskOutcomeText", () => {
	it("failed 保留失败原因与半成品产出", () => {
		const task = { ...base, result: "### Check 1: build\nok" };
		expect(taskOutcomeText(task)).toContain("timed out after 1800s");
		expect(taskOutcomeText(task)).toContain("### Check 1: build");
	});

	it("killed 同样回传半成品产出", () => {
		expect(taskOutcomeText({ ...base, status: "killed", result: "partial evidence" })).toContain("partial evidence");
	});

	it("没有半成品时只报失败原因", () => {
		expect(taskOutcomeText({ ...base, result: undefined })).toBe("Task failed: timed out after 1800s");
	});
});

describe("subagent soft-deadline steer", () => {
	it("通用收尾指令:停止开新活并写报告,不提验证协议物件", () => {
		const steer = buildSoftDeadlineSteer(900);
		expect(steer).toContain("about 900s");
		expect(steer).toContain("Stop starting new work now");
		expect(steer).toContain("write your final report");
		expect(steer).not.toMatch(/CLAIMS|VERDICT|AUDIT/);
	});
});
