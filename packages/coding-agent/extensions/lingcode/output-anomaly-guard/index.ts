// LingCode 输出异常守卫: 净化(换行/think/编码损坏 原地替换) + 重试(textual tool call / think-only 空输出 /
// 早停未执行 / 文本整行重复 / reasoning 整行重复 / 重复字符刷屏 / 编码重度损坏 / length 截断:
// 有正文走 resume-guided, 正文为空(thinking-only)走"停思考、产出可见结果"; length 预算耗尽且无可视输出
// → 关思考直出兜底轮(决策带 thinkingOff, 该次重采请求 reasoning=undefined) → 仍无可视输出
// → "(no content)" 占位终局提交, 不裸 accept) + 字面量 tool-call 框架确定性重建。
// 本文件是装载入口; 检测/决策主体在 handler.ts, 解析/重建在 parse.ts。
//
// 两条挂载路径, 逻辑同源:
//  1) main 会话: output_check 事件(runner.emitOutputCheck, handler 适配为 (message, ctx) 调用);
//  2) 子代理 AgentSession(noExtensions, 无 extension runner)与 compaction 单发 LLM 调用(不经过 agent-loop):
//     经 pi.registerOutputGuardBridge 注册的 bridge(core 的模型无关管道)到达同一 handler。
//     bridge 注册发生在本工厂被调用时 = "guard 已装载"的事实信号; guard 未启用即未注册, core 触点全部 no-op。
import { logExtensionTelemetry } from "@earendil-works/pi-coding-agent";
import { createOutputGuardHandler, type OutputGuardTurnContext, sanitizeAssistantForOneShot } from "./handler.ts";
// 重复行为守卫: 跨轮行为层, 与主链 output_check 零耦合; 见 repeat-guard.ts。
// 独立文件 + 单一 mount 调用(少侵入; 状态/事件/文案/单测全部自持)。LINGCODE_REPEAT_GUARD=off 可关。
import { attachRepeatGuard } from "./repeat-guard.ts";

export default function (pi: any): void {
	// 重复行为守卫: bash 重复命令提醒(steer 注入 + 埋点); 不触主链任何逻辑。
	attachRepeatGuard(pi);

	// main 会话: per-session handler 实例(实例自带 per-turn 重试计数; factory 每次装载新建, 无跨会话累计)。
	const mainHandler = createOutputGuardHandler({ sessionLabel: "main", logger: logExtensionTelemetry });
	pi.on("output_check", (event: { message: unknown; messageLength?: number }) => {
		const ctx: OutputGuardTurnContext = { messageLength: event.messageLength ?? 0 };
		return mainHandler(event.message as Parameters<typeof mainHandler>[0], ctx);
	});

	// bridge: 供子代理会话(_installOutputAnomalyHook 回退)与单发 LLM 调用复用同一套检测/净化。
	// 每个子代理会话 get 到独立 handler 实例(sessionLabel=sessionId 前 8 位, 供 run 侧按会话归并)。
	if (typeof pi.registerOutputGuardBridge === "function") {
		pi.registerOutputGuardBridge({
			createHandler: (meta: { sessionId: string }) =>
				createOutputGuardHandler({
					sessionLabel: meta.sessionId.slice(0, 8),
					logger: logExtensionTelemetry,
				}),
			sanitizeAssistant: (message: unknown) =>
				sanitizeAssistantForOneShot(message as Parameters<typeof mainHandler>[0], logExtensionTelemetry),
		});
	}
}
