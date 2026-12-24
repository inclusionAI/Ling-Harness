# Ling-Harness 日志参考

> 面向开发者：Ling-Harness 在 pi 上新增的运行时日志清单、格式、用途、开关。
> 所有日志走 `console.error`（stderr）。落盘方式由调用方/外部适配器决定（如 `2>&1 | tee lingcode-full.log`）。

## 一、开关

- **timing 日志**：`PI_TIMING` **默认关**；设 `PI_TIMING=1` 开启。所有 timing 点统一 `if (process.env.PI_TIMING === "1")`。
- **`[output-anomaly]` 日志**：守卫插件（默认装载；`--disable-extensions output-anomaly-guard` 可关）加载后，命中净化/重试时**无条件**打印（不受 `PI_TIMING` 控制，因守卫动作是关键诊断信息）。

校验开关：
```bash
# timing 默认关, 此处显式 `PI_TIMING=1` 才能看到 [startup] / [timing:*]
PI_TIMING=1 lingcode --lingcode-extensions -p "hi" 2>&1 | grep -E '\[startup\]|\[timing:|\[output-anomaly\]'
```

## 二、日志清单（速查表）

| 日志 | 落点 | 触发时机 | 用途 |
|:---|:---|:---|:---|
| `[startup]` | `main.ts` | parseArgs 后 | 实际 argv + 守卫开关 |
| `[api] request start` | `core/sdk.ts` | LLM 请求开始 | 请求频率 / model / timeout |
| `[timing:connect]` | `core/sdk.ts` | streamSimple 返回（建连） | TCP/网关排队耗时 |
| `[timing:response]` | `core/sdk.ts` | 响应头到达 | 首字节前耗时 + 429 retry-after |
| `[timing:fetch]` | `ai/utils/provider-retry.ts` | 每次 fetch 完成/失败 | 单次请求耗时 + 状态 |
| `[timing:retry]` | `ai/utils/provider-retry.ts` | 429 退避前 | **429 限流定位** |
| `[timing:step]` | `ai/api/openai-completions.ts` | pre-stream 各阶段 | pre-stream 慢点定位 + payload 大小 |
| `[timing:ttft]` | `core/agent-session.ts` | 首 token（message_update 首次） | 推理启动耗时 |
| `[timing:llm]` | `core/agent-session.ts` | message_end（assistant） | LLM 总耗时 + 流式耗时 + responseId |
| `[timing:tool]` | `core/agent-session.ts` | tool_execution_end | 工具耗时 |
| `[timing:turn]` | `core/agent-session.ts` | turn_end | turn 总耗时 + responseId |
| `[output-anomaly]` | `output-anomaly-guard` 插件 | 守卫净化/重试/重建命中 | 退化类型 + responseId + preview + `session=` 会话维度（main/子代理 sessionId/summarization） |

## 三、各日志详解

### `[startup]`
```
[startup] argv=["--lingcode-extensions","-p","hi"]
[startup] builtin-extensions base=all effective=[bg-shell,compact-guard,output-anomaly-guard,subagent,task,workflow-prompt]
```
- `argv`：实际命令行参数（JSON）。
- `builtin-extensions`：内置插件生效集。`base` = 基线档（`default` 默认集 / `all` 全开 / `none` 全关）；`effective` = 扣掉禁用后的实际装载名单（排序）。见 [lingcode.md §4](./lingcode.md#四开关语义与使用-case)。

### `[api] request start`
```
[api] request start model=claude-sonnet-4-5 timeout=120000ms
```
- 每次 LLM 请求开始打印。`model` = 模型 id，`timeout` = 实际超时 ms。

### `[timing:connect]`
```
[timing:connect] turn=5 ms=230
```
- `turn` = 请求序号（sdk 闭包 `reqSeq`，注入到网络层 `options.turn`）。
- `ms` = 从请求开始到 `streamSimple` 返回（建连 + 鉴权等 pre-stream 初始化）。

### `[timing:response]`
```
[timing:response] turn=5 status=200 ms=890
[timing:response] turn=5 status=429 retry-after=5 ms=1200
```
- 响应头到达。`status` = HTTP 状态；遇 429 自动追加 `retry-after`（从响应头 `retry-after`/`retry-after-ms`）。
- `ms` = 从请求开始到响应头（含重试等待）。**区分 pre-stream vs 流式**的关键：此值是 pre-stream，`[timing:llm]` 的 `ms` 是总，差值≈流式。

### `[timing:fetch]`
```
[timing:fetch] turn=5 attempt=1 ms=890 status=ok
[timing:fetch] turn=5 attempt=2 ms=1200 status=429
```
- 每次底层 fetch 完成（成功 `status=ok`）或失败（`status=<code>` 或 `err`）。`attempt` = 第几次尝试。

### `[timing:retry]`
```
[timing:retry] turn=5 attempt=2 status=429 delay=5000ms retry-after=5
```
- 429 退避前打印。`delay` = 实际退避 ms，`retry-after` = 服务端要求的 retry-after。**撞墙/限流诊断首选**。

### `[timing:step]`
```
[timing:step] turn=5 buildParams +120ms payloadBytes=45231
[timing:step] turn=5 onPayload +15ms
```
- pre-stream 各阶段（`buildParams`/`onPayload` 等）相对流开始的累计 `+ms`，`payloadBytes` = 请求体 JSON 字节数（prefix cache miss 诊断辅助）。仅 openai-completions provider 有。

### `[timing:ttft]`
```
[timing:ttft] turn=5 ms=950
```
- 首 token 耗时（message_update 首次）。`ms` = 从 message_start 到首个 update。
- **注意**：计时挂在首个 `message_update` 上（守卫的 provisional 预览也计入），因此守卫开启与否都反映首个 token 到达时刻。

### `[timing:llm]`
```
[timing:llm] turn=5 responseId=chatcmpl-abc123 ms=2100 streamMs=1210
```
- `responseId` = provider 响应 id（OpenAI = `chatcmpl-*`，Anthropic = trace id），退化条目可按该 id 在 provider 侧排查。
- `ms` = **总耗时**（从请求开始 `[api]` 到 message_end，含网络 + 流式）。
- `streamMs` = **流式耗时**（从响应头 `[timing:response]` 到 message_end，跨 buffer 真实）。
- `ms - streamMs` ≈ pre-stream（含 connect/step/响应头），可与 `[timing:connect]`/`[timing:response]` 交叉验证区分"撞墙"是 pre-stream 慢还是流式慢。

### `[timing:tool]`
```
[timing:tool] turn=5 toolCallId=tc1 tool=bash ms=3000 isError=false
```
- 工具执行耗时。`isError` = 是否出错。

### `[timing:turn]`
```
[timing:turn] turn=5 ms=5400 responseId=chatcmpl-abc123
```
- turn 总耗时（turn_start 到 turn_end，含 assistant + 工具）。`responseId` = 该 turn assistant 的响应 id。

### `[output-anomaly]`
```
[output-anomaly] sanitized newline/think/encoding (in-place). session=main responseId=chatcmpl-xxx preview="思...\\n\\n"
[output-anomaly] premature-guided — request premature 1/1. session=main responseId=chatcmpl-xxx preview="我来分析一下..."
[output-anomaly] line-r2-silent — request silent 1/1. session=main responseId=chatcmpl-xxx preview="同一行反复……"
```
- 守卫动作日志按 `tag` 区分（`request <bucket> n/m` = 该重采桶已用次数 / 本 turn 预算）：
  - `sanitized newline/think/encoding (in-place)`：命中净化（剥离孤立 think 闭标签 / 压缩换行 / 修编码），原地替换放行。
  - `premature-guided` / `premature-exhausted`：只说不做（无工具调用），触发重采样；`-exhausted` 表示本 turn 预算已用尽。
  - `line-r2-silent` / `reason-r2-*`：文本或 reasoning 重复退化（同一非空行 >10 次且占比 >20%），触发重采样。
  - 其余 tag（`toollike-*`、`length-*`、`encoding-heavy-*`、`unit-run-*`、`repeat-char-*`、`think-only-*`）覆盖重建/剥离、截断续写、编码退化等分支，详见插件源码。
- `responseId` = **退化条目本身**的 traceId（buffer 丢弃前守卫已拿到 finalMessage.responseId），可直接按该 id 在 provider 侧排查退化那条请求。退化条目不 emit message_end，故其 responseId 不会出现在 `[timing:llm]`/`[timing:turn]`，只在 `[output-anomaly]` 可见。

## 四、turn 序号说明

- `[timing:connect/response/fetch/retry/step]` 用 **sdk `reqSeq`**（LLM 请求序号，含守卫重采）。
- `[timing:ttft/llm/tool/turn]` 用 **agent-session `_turnIndex`**（agent turn 序号）。
- 正常单 turn 内两者递增一致；守卫重采会使 `reqSeq` 比 `_turnIndex` 多（重采多一次请求）。对照日志时注意此差异。
