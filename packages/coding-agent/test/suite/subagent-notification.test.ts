/** subagent 后台任务通知的全链路回路测试(状态投影式通知)。
 *
 * 真实 runtime 层(真 AgentSession + 真 agent-loop + subagent 扩展 + faux provider + 假
 * 子会话全链)验证三组不变量:
 *
 * 1. 终态任务的通知必然注入会话且恰好一条 —— 无论任务在主 run 进行中完成(turn_end 钩子
 *    → steer → 同轮 drain,agent-session.ts:1299 emit 内同步派发扩展 handler 后
 *    agent-loop.ts:262 立刻 drain)还是主 run 停止后完成(runBackgroundTask idle 收尾或
 *    agent_settled 钩子补投,均 followUp+triggerTurn 起新 run);
 * 2. 注入位置合法 —— 通知永远在启动回执(toolResult)之后,不插在 toolCall 与 result 之间
 *    (8537 语义),发给 LLM 的 user 输入含 <task-notification>;
 * 3. deliveredAt 闭环 —— 消息 message_end 后任务出投影,后续 turn/新 prompt 零重投。
 *
 * 编排说明: 主会话与子会话共享 faux 全局响应队列(FIFO),两者的消费顺序存在真实竞态
 * (子会话创建链慢主 loop 一拍/两拍),本测试刻意不断言具体轮次归属,改成"两条终局都
 * 必达"的结构 —— 注入通知所需的 triggerTurn 新 run 响应用事件驱动 append(消息订阅里
 * 追加收尾 ack),不预排,两种竞态终局都收敛同型。 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import subagentExtension from "../../extensions/lingcode/subagent/index.ts";
import { convertToLlm } from "../../src/core/messages.ts";
import { createHarness, type Harness } from "./harness.ts";

/** 隔离子会话 agent dir(经 LINGCODE_CODING_AGENT_DIR),预置 faux provider 凭证与
 *  provider 定义 —— 子会话工厂起独立 ModelRuntime(authPath/modelsPath 落在该目录),
 * 缺凭证时子会话 prompt 报 "No API key found for faux" 秒败,任务走不进 completed。 */
const makeIsolatedAgentDir = (label: string): string => {
	const agentDir = mkdtempSync(join(tmpdir(), `subagent-notification-${label}-`));
	writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "faux-key" } }));
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				faux: {
					baseUrl: "http://faux.test/v1",
					api: "faux",
					apiKey: "faux-key",
					models: [{ id: "faux-1" }],
				},
			},
		}),
	);
	vi.stubEnv("LINGCODE_CODING_AGENT_DIR", agentDir);
	return agentDir;
};

describe("subagent 后台通知注入回路", () => {
	const harnesses: Harness[] = [];
	const agentDirs: string[] = [];

	afterEach(() => {
		vi.unstubAllEnvs();
		while (harnesses.length > 0) {
			const harness = harnesses.pop();
			harness?.cleanup();
		}
	});

	/** 跑通一次"启动后台任务 → 通知注入"的全链。返回 harness。
	 * 响应队列:q0=Agent toolCall(主吃)、后续两条给主/子按竞态自然分配;
	 * 通知到达时 triggerTurn 新 run 需要的收尾响应经事件驱动 append 补上。 */
	const runNotificationLoop = async (label: string): Promise<Harness> => {
		const agentDir = makeIsolatedAgentDir(label);
		agentDirs.push(agentDir);

		const echoTool: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Trivial tool so the main model can take another turn",
			parameters: { type: "object", properties: {} } as never,
			execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
		};

		const harness = await createHarness({
			tools: [echoTool],
			extensionFactories: [(pi) => subagentExtension(pi as never)],
		});
		harnesses.push(harness);
		// suite 默认 run_in_background 守卫会拒绝(mode=print);模拟交互装载。
		await harness.session.bindExtensions({ mode: "tui" });

		harness.setResponses([
			// q0 主 r1: 启动后台任务
			fauxAssistantMessage(
				[
					fauxToolCall("Agent", {
						description: "probe subagent",
						prompt: "Write the final line: SUBAGENT-REPORT-DONE",
						subagent_type: "general-purpose",
						run_in_background: true,
					}),
				],
				{ stopReason: "toolUse" },
			),
			// q1 主 r2: 主模型另说一句 / 或被子会话当作终稿吃掉(竞态终局,两条都收敛)。
			fauxAssistantMessage([fauxText("meanwhile in main turn")]),
			// q2 子会话终稿 / 或主模型的收尾文本(竞态终局)。
			fauxAssistantMessage([fauxText("SUBAGENT-REPORT-DONE")]),
		]);

		// 注入发生时,承载通知的 triggerTurn 新 run 会向 faux 请求响应 —— 动态补上,
		// 不与竞态抢位。
		let notificationSeen: (() => void) | undefined;
		const notificationPromise = new Promise<void>((resolve) => {
			notificationSeen = resolve;
		});
		harness.session.subscribe((event) => {
			if (
				event.type === "message_end" &&
				(event as { message?: { role?: string; customType?: string } }).message?.customType === "taskNotification"
			) {
				notificationSeen?.();
				harness.appendResponses([fauxAssistantMessage([fauxText("acknowledged the notification")])]);
			}
		});

		const promptDone = harness.session.prompt("run the background probe");
		// 等 prompt 及其后置 triggerTurn run 收敛(通知注入 + 收尾 ack 消费)。
		// waitForIdle: notificationPromise 在注入 run 的 message_start 时刻即
		// resolve,但承载通知的 _startRun 对 promptDone 是 detach 的——固定 sleep 会在慢
		// CI 上让下个测试的 prompt 撞 busy guard("Agent is already processing")。
		// waitForIdle 覆盖连 race 超时也包含的收尾(套件惯例: agent-session-queue/5943/6363)。
		await Promise.race([promptDone, new Promise((r) => setTimeout(r, 30_000))]);
		await Promise.race([notificationPromise, new Promise((r) => setTimeout(r, 30_000))]);
		await harness.session.waitForIdle();
		return harness;
	};

	it("终态任务的通知必然恰好注入一条: 位于启动回执之后,LLM 输入含通知文本", { timeout: 60_000 }, async () => {
		const harness = await runNotificationLoop("1");

		const notifications = harness.session.messages.filter((m) => m.role === "custom");
		expect(notifications).toHaveLength(1);
		expect((notifications[0] as never as { customType: string }).customType).toBe("taskNotification");

		const text = (notifications[0] as never as { content: { text: string }[] }).content.map((p) => p.text).join("\n");
		expect(text).toContain("<task-notification>");
		expect(text).toContain("<task_id>subagent-");
		expect(text).toContain("<status>completed</status>");
		// 内容与队列竞态无关(主/子按 FIFO 争食预排响应,两种终局都收敛到 completed);
		// 断言只需产出确属子会话最终报告的两种合法文本之一。
		expect(text).toMatch(/SUBAGENT-REPORT-DONE|meanwhile in main turn/);

		// 位置合法: 通知在启动回执(toolResult)之后 —— 不可能插在 toolCall 与它的 result 之间。
		const roles = harness.session.messages.map((m) => m.role);
		const toolResultIdx = roles.indexOf("toolResult");
		const customIdx = roles.indexOf("custom");
		expect(toolResultIdx).toBeGreaterThanOrEqual(0);
		expect(customIdx).toBeGreaterThan(toolResultIdx);

		// 主会话 inMemory 无产物文件 → 通知不带 output_file 指引。
		expect(text).not.toContain("<output_file>");

		// LLM 输入证明: 发给模型的 user 消息里含通知。
		const llmInput = convertToLlm(harness.session.messages);
		const llmText = JSON.stringify(llmInput);
		expect(llmText).toContain("<task-notification>");
	});

	it("注入闭环: 消息 message_end 后任务出投影,后续 prompt 零重投", { timeout: 60_000 }, async () => {
		const harness = await runNotificationLoop("2");

		const before = harness.session.messages.filter((m) => m.role === "custom").length;
		expect(before).toBe(1);

		harness.setResponses([fauxAssistantMessage([fauxText("a later turn")])]);
		await harness.session.prompt("and now?");
		const notifications = harness.session.messages.filter((m) => m.role === "custom");
		expect(notifications).toHaveLength(1); // deliveredAt 已置 → 投影空 → 无第二条
	});

	it("error 轮 settle 不自动唤起 —— 通知停放 nextTurn,随下次用户交互送达且仅一条", { timeout: 60_000 }, async () => {
		// 编排: q0 只排启动 toolUse,主 r2 请求与子会话首个请求都拿到空队列 → 双双以
		// error 收尾(faux 空队列即错误流,收敛确定)。旧 followUp+triggerTurn 会对坏
		// provider 再起一轮无人请求的模型调用(空队列 → 又一个 error turn,循环);
		// 修复后 error settle 把通知停入 nextTurn,会话零自动动作,下次 prompt 送达一条。
		const agentDir = makeIsolatedAgentDir("3");
		agentDirs.push(agentDir);

		const echoTool: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Trivial tool so the main model can take another turn",
			parameters: { type: "object", properties: {} } as never,
			execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
		};
		const harness = await createHarness({
			tools: [echoTool],
			extensionFactories: [(pi) => subagentExtension(pi as never)],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({ mode: "tui" });

		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("Agent", {
						description: "probe subagent",
						prompt: "Write the final line: SUBAGENT-REPORT-DONE",
						subagent_type: "general-purpose",
						run_in_background: true,
					}),
				],
				{ stopReason: "toolUse" },
			),
			// 队列到此为空: 主 r2 与子会话首个流都报 "No more faux responses queued" error。
		]);

		await harness.session.prompt("run the doomed background probe");
		await harness.session.waitForIdle();

		// 无自动唤起: error settle 之后不再有新的模型请求(旧行为会消费空队列产生更多
		// error assistant turn)。主会话 assistant 恰两条: r1(启动 toolUse)+ r2(error)。
		const assistants = harness.session.messages.filter((m) => m.role === "assistant");
		expect(assistants.length).toBe(2);
		// 通知未直入 transcript(nextTurn 停放,未注入 message_end)。
		expect(harness.session.messages.filter((m) => m.role === "custom")).toHaveLength(0);

		// 空转观察窗: 期间不补响应;仍零动作(自动唤起会在此窗口暴露为额外 assistant/error)。
		await new Promise((r) => setTimeout(r, 300));
		expect(harness.session.messages.filter((m) => m.role === "assistant").length).toBe(2);

		// 下次用户交互: nextTurn 停放的通知作为 starting messages 注入,恰一条 + 收尾 ack。
		harness.setResponses([fauxAssistantMessage([fauxText("acknowledged the parked notification")])]);
		await harness.session.prompt("and now?");
		const notifications = harness.session.messages.filter((m) => m.role === "custom");
		expect(notifications).toHaveLength(1);
		expect((notifications[0] as never as { customType: string }).customType).toBe("taskNotification");
		const text = (notifications[0] as never as { content: { text: string }[] }).content.map((p) => p.text).join("\n");
		expect(text).toContain("<task-notification>");
		// 投递闭环: 再来一轮 prompt 不再重投。
		harness.setResponses([fauxAssistantMessage([fauxText("done")])]);
		await harness.session.prompt("one more");
		expect(harness.session.messages.filter((m) => m.role === "custom")).toHaveLength(1);
	});
});
