// bg-shell 端到端(AgentSession 全链路): 发起 run_in_background 后台命令 → 工具立即返回 →
// agent 收尾被 settled nudge 拉回 → 完成通知(followUp)驱动最终 turn 引用输出。
// 覆盖 print 单 prompt 形态的核心时序, 用 faux provider 走真
// AgentSession + 真扩展装载 + 真子进程)。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import bgShell from "../../extensions/lingcode/bg-shell/index.ts";
import { createHarness, type Harness } from "./harness.ts";

describe("bg-shell e2e: 后台命令 + 完成通知驱动后续 turn", () => {
	let harness: Harness;
	let logDir: string;

	beforeAll(async () => {
		logDir = mkdtempSync(join(tmpdir(), "bg-shell-e2e-"));
		process.env.LINGCODE_BG_LOG_DIR = logDir;
		// 真扩展经 harness 的 extensionFactories 装载(loader 面全真, bridge 注册为事实装载)。
		harness = await createHarness({
			extensionFactories: [bgShell],
		});
	});

	afterAll(() => {
		delete process.env.LINGCODE_BG_LOG_DIR;
		harness.cleanup();
		rmSync(logDir, { recursive: true, force: true });
	});

	it("start → settled nudge 拉回 → 完成通知 → 最终 turn 引用输出", async () => {
		// 时序预算: faux 响应即时 → 前两个 settle 必须落在 3.5s 任务的 pending 期内
		// (CI 慢机余量 ~30x, sleep 1.2s 余量不足的修正)。
		harness.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("Bash", { command: "sleep 3.5; echo done-e2e-marker", run_in_background: true })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Started it; waiting for the completion notification."),
			fauxAssistantMessage("Still waiting — I'll let the notification wake me."),
			fauxAssistantMessage("The background task completed: done-e2e-marker"),
			// 冗余兜底(时序把某次通知挪进 run 内 followUp 时多耗一步):
			fauxAssistantMessage("Notified and finished."),
		]);

		await harness.session.prompt("Run this in the background and report when it finishes.");

		// 工具结果立即返回(不阻塞 1.2s):taskId + log 路径。
		const bashResult = [...harness.session.messages].reverse().find((m) => m.role === "toolResult");
		expect(bashResult).toBeDefined();
		const resultText = (bashResult as { content?: Array<{ type: string; text?: string }> }).content?.[0]?.text;
		expect(resultText).toContain("Running in background. You will be notified when it completes — do not poll.");
		expect(resultText).toMatch(/taskId: bg-/);
		expect(resultText).toMatch(/log: .*\.log/);

		// 等全部后续 turn 跑完(nudge run + 完成通知 run):
		// 终态 = 最后一条 assistant 消息提及完成 + 会话空闲。
		const deadline = Date.now() + 15000;
		const isFinished = () => {
			const texts = harness.session.messages
				.filter((m) => m.role === "assistant")
				.map((m) => (m as { content?: Array<{ type: string; text?: string }> }).content?.[0]?.text ?? "");
			return (
				harness.session.isIdle &&
				texts.some((t) => t.includes("done-e2e-marker")) &&
				// 完成通知里也带 marker(确认真通知链到达, 而非模型仅复述 prompt)
				harness.session.messages.some(
					(m) =>
						m.role === "custom" &&
						(m as { customType?: string }).customType === "bashBgDone" &&
						JSON.stringify((m as { content?: unknown }).content).includes("done-e2e-marker"),
				)
			);
		};
		while (Date.now() < deadline && !isFinished()) {
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		expect(isFinished()).toBe(true);

		// settled nudge 出现且仅一次(模型第一次收尾时仍有 pending)。
		const nudges = harness.session.messages.filter(
			(m) => (m as { customType?: string }).customType === "bashBgPendingNudge",
		);
		expect(nudges).toHaveLength(1);
		// 完成通知在最终 assistant 消息之前进入上下文(模型确实"读到"了通知再收尾)。
		const messages = harness.session.messages;
		const nudgeIndex = messages.findIndex((m) => (m as { customType?: string }).customType === "bashBgPendingNudge");
		const doneIndex = messages.findIndex((m) => (m as { customType?: string }).customType === "bashBgDone");
		const finalIndex = messages.map((m) => m.role).lastIndexOf("assistant");
		expect(nudgeIndex).toBeGreaterThanOrEqual(0);
		expect(doneIndex).toBeGreaterThan(nudgeIndex);
		expect(finalIndex).toBeGreaterThan(doneIndex);
	}, 30000);

	it("busy run 内完成 → 通知以 steer 注入同一 run(旧 followUp 只在停止边界 drain 的回归)", async () => {
		// 独立 harness: 响应序列与本文件上一个用例互不干扰。
		const steerLogDir = mkdtempSync(join(tmpdir(), "bg-shell-e2e-steer-"));
		const prevLogDir = process.env.LINGCODE_BG_LOG_DIR;
		process.env.LINGCODE_BG_LOG_DIR = steerLogDir;
		const local = await createHarness({ extensionFactories: [bgShell] });
		try {
			local.setResponses([
				// 起后台任务(1s 完成),随后两次前台工具调用把 run 继续压在 busy 态:
				// 旧 followUp 形态下通知要等 run 停止边界才 drain,进不了后续模型请求;
				// steer 形态下 turn 边界即注入,模型在 keep-working 这一轮就应已读到。
				fauxAssistantMessage(
					[fauxToolCall("Bash", { command: "sleep 1; echo mid-run-marker", run_in_background: true })],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage([fauxToolCall("Bash", { command: "sleep 3" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxToolCall("Bash", { command: "echo keep-working" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("Notification seen mid-run: mid-run-marker"),
			]);
			await local.session.prompt("Start a background task, then keep working in the foreground.");

			const messages = local.session.messages;
			const doneMessages = messages.filter(
				(m) =>
					m.role === "custom" &&
					(m as { customType?: string }).customType === "bashBgDone" &&
					JSON.stringify((m as { content?: unknown }).content).includes("mid-run-marker"),
			);
			expect(doneMessages).toHaveLength(1); // 恰好一条: 闭环后不得重投(followUp+steer 双投回归防线)
			const doneIndex = messages.indexOf(doneMessages[0]);
			// 关键判定: 通知在"仍在做工具调用的那一轮"(keep-working)之前已进入上下文 ——
			// 停止边界 drain 的形态此时还在 followUp 队列里,不可能排在这个 tool call 之前。
			const keepWorkingIndex = messages.findIndex(
				(m) =>
					m.role === "assistant" &&
					JSON.stringify((m as { content?: unknown }).content).includes("echo keep-working"),
			);
			expect(keepWorkingIndex).toBeGreaterThan(doneIndex);
		} finally {
			local.cleanup();
			if (prevLogDir === undefined) delete process.env.LINGCODE_BG_LOG_DIR;
			else process.env.LINGCODE_BG_LOG_DIR = prevLogDir;
			rmSync(steerLogDir, { recursive: true, force: true });
		}
	}, 30000);
});
