# Ling-Harness 功能与插件机制

> 面向开发者：Ling-Harness 在 pi 基线上的功能改动、内置插件机制、开关语义、使用 case。
> 基于上游 pi 构建。Ling-Harness 改动以**插件化(extension)**为主，core 仅补最小 infrastructure。

## 一、整体架构

Ling-Harness 的功能分两类落地：

- **core 内联固定改动**：改默认值 / 内联日志，所有模式自动生效，无开关。
- **内置插件 (`extensions/lingcode/*.ts`)**：默认按**默认集**装载（§4 四档语义），`--no-lingcode-extensions` 全关、`--disable-extensions` 单关；未装载的插件零影响。

```mermaid
flowchart TB
    subgraph core["core 固定改动(无开关, 全量生效)"]
        bashFixed["bash.ts<br/>默认超时 600s"]
        timingLog["timing 日志<br/>PI_TIMING 默认关(=1 开)"]
    end
    subgraph ext["内置插件(extensions/lingcode/, 默认集/全开/追加三档装载)"]
        outputGuard["output-anomaly-guard/ (index.ts)<br/>净化换行/think + 字面量 tool_call 重建 + 只说不做/重复/截断重试<br/>+ bridge 覆盖子代理与 summarization"]
        taskExt["task/index.ts<br/>任务系统 TaskCreate/Get/Update/List + 周期 reminder 注入"]
        workflowPrompt["workflow-prompt/index.ts<br/>before_agent_start 注入动态上下文(env/gitStatus/context-management)<br/>+ 系统提示词末尾追加 Recommended Workflow"]
    end
    subgraph infra["core infrastructure(供插件用)"]
        loader["loader.ts 扫描 extensions/lingcode/"]
        resourceLoader["resource-loader.ts 全开 + --disable-extensions 单关"]
        assistantHook["agent-core onAssistantResponse 钩子 + buffer"]
        outputCheck["runner.emitOutputCheck 事件"]
        sessionGate["agent-session gate 桥接"]
    end
    CLI["--lingcode-extensions / --no-lingcode-extensions<br/>/ --enable-extensions / --disable-extensions"] -.装载.-> ext
    loader --> resourceLoader
    assistantHook --> outputCheck --> outputGuard
```

> 上图示意 core 固定改动与主要插件/基础设施节点；完整插件清单见 §2。

## 二、功能清单

| 功能 | 类别 | 开关 |
|:---|:---|:---|
| bash 默认超时 600s | **固定** | 无（改默认值，全量生效） |
| 全链路 timing 日志 | **固定** | `PI_TIMING`（默认关，`=1` 开） |
| bg-shell（Bash 后台执行 + 完成通知） | **插件** | **默认开**；`--disable-extensions bg-shell` 单关 |
| output-anomaly-guard（输出异常守卫） | **插件** | **默认开**；`--disable-extensions output-anomaly-guard` 单关 |
| task（任务系统：TaskCreate/TaskGet/TaskUpdate/TaskList） | **插件** | **默认开**；`--disable-extensions task` 单关 |
| workflow-prompt（动态上下文 + 工作流提示注入） | **插件** | **默认开**；`--disable-extensions workflow-prompt` 单关 |
| subagent（通用委派子代理） | **插件** | **默认装载**（纯通用委派基础设施；`--disable-extensions subagent` 可关；**总开关/显式追加同样有效**） |
| verification-v2（审查机会 + 决策点对齐） | **插件** | **仅** `--enable-extensions verification-v2`（总开关不带；与 `subagent` 合法共存） |
| compact-guard（compaction 定制行为） | **插件** | **默认开**；`--disable-extensions compact-guard` 单关 |

> 开关为**基线 + 追加 − 禁用**三件套(§4): 不加 flag 走默认集; `--lingcode-extensions` 全开; `--no-lingcode-extensions` 全关; `--enable-extensions` 在基线之上追加; `--disable-extensions` 从结果里单关。

## 三、固定加入的功能（无开关）

### 3.1 bash 默认超时 600s

`packages/coding-agent/src/core/tools/bash.ts`：模型省略 `timeout` → 回填 600000ms 兜底（此前是"无超时"，卡死命令会吃掉 wall time）；模型显式传值 → 以参数为准（不 clamp 到默认，超过 900000 也照用；900000 只是工具描述里给模型的建议上限）；非法/<=0 抛错。所有模式（交互/print/rpc）生效。

### 3.2 全链路 timing 日志（默认关）

`PI_TIMING` **默认关**，设 `PI_TIMING=1` 开启。涵盖请求生命周期 `[api]`/`[timing:connect]`/`[timing:response]`、网络重试 `[timing:fetch]`/`[timing:retry]`、pre-stream `[timing:step]`、turn 级 `[timing:ttft]`/`[timing:llm]`/`[timing:tool]`/`[timing:turn]`、启动 `[startup]`。详见 [lingcode-logging.md](./lingcode-logging.md)。

## 四、开关语义与使用 case

生效集 = **基线 ∪ 追加 − 禁用**。基线三档由 `--lingcode-extensions` / `--no-lingcode-extensions` / 都不传决定；`--enable-extensions` 是**在基线之上追加**（不是替换，所以加一个插件不会把默认集挤掉）。

| flag / env | 作用 |
|:---|:---|
| （都不传） | 基线=**默认集**（`LINGCODE_DEFAULT_EXTENSIONS`，§2 表里标注"默认开"的插件） |
| `--lingcode-extensions` | 基线=**全部内置**（不含 `verification-v2` 这类 opt-in-only） |
| `LINGCODE_EXTENSIONS=1`/`true`/`on` | env 等价（基线=全部内置） |
| `--no-lingcode-extensions` | 基线=**空**（纯 pi 行为；用户自己的扩展仍照常加载） |
| `LINGCODE_EXTENSIONS=0`/`false`/`off` | env 等价（基线=空）。CLI 显式值优先于 env |
| `--enable-extensions <name,name>` | **追加**：在基线之上再加列出的内置插件（可用来补 `verification-v2` 这类 opt-in-only） |
| `LINGCODE_ENABLE_EXTENSIONS=<name>` | env 等价（逗号分隔） |
| `--disable-extensions <name,name>` | 从结果里按名（去 `.ts`）**单关**，优先级最高 |
| `LINGCODE_DISABLE_EXTENSIONS=<name>` | env 等价（逗号分隔） |
| `--no-extensions` | 关所有扩展（含内置与用户扩展，pi 既有功能） |
| `PI_TIMING=1` | 开 timing 日志（默认关），并打印 `[startup] builtin-extensions base=... effective=[...]` |

> **全开基线不携带验证策略**：`verification-v2` 是 opt-in-only，`--lingcode-extensions` 不会带上它；需要复核能力时显式 `--enable-extensions verification-v2`（v2 是独立复核，不是完成闸门）。

**组合 case**：

```bash
# 1. 默认集（不加任何内置插件 flag）
lingcode -p "题"

# 2. 默认集 + 追加 subagent
lingcode --enable-extensions subagent -p "题"

# 3. 全开全部内置插件
lingcode --lingcode-extensions -p "题"

# 4. 全关内置插件（纯 pi 行为；用户扩展不受影响）
lingcode --no-lingcode-extensions -p "题"

# 5. 精确只要某几个：基线全关 + 白名单
lingcode --no-lingcode-extensions --enable-extensions output-anomaly-guard -p "题"

# 6. 默认集 + 单关 task
lingcode --disable-extensions task -p "题"

# 7. 全开 + 开 timing 日志
PI_TIMING=1 lingcode --lingcode-extensions -p "题"

# 8. 追加 verification-v2（subagent 照常保留）
lingcode --enable-extensions verification-v2 -p "题"
```

> compact-guard 装载与否是 compaction 行为分水岭：默认装载（stderr/日志可见 `[compact-guard] loaded (touchpoints=7, ...)`）；`--disable-extensions compact-guard` 后 core 与新版 pi 语义一致（split-turn 双请求、length 截断摘要硬拒绝、无 All User Messages / Files 摘要节、无 transcript 指针）。设了 `LINGCODE_COMPACTION_TRANSCRIPT_PATH` 但未装载该插件时首次装配会 warn 一次。

> `--disable-extensions` / `--enable-extensions` 的 name：子目录插件取目录名（`task`、`subagent`、`output-anomaly-guard` 等，入口是其 `index.ts`；目前内置插件全部为子目录形式）；平铺插件（若将来新增）取文件名去 `.ts`。写错名字会被失配校验拦下报错终止启动（追加语义下，即使同时传了 `--lingcode-extensions` 也校验）。
>
> `--no-extensions` 最强，关所有扩展（含内置与用户扩展）。基线档三选一：CLI 显式值 > env，两个 CLI flag 同时传时 `--no-lingcode-extensions` 生效。

校验生效集（stderr，需 `PI_TIMING=1`）：
```bash
PI_TIMING=1 lingcode -p "hi" 2>&1 | grep '\[startup\] builtin-extensions'
# [startup] builtin-extensions base=default effective=[bg-shell,compact-guard,output-anomaly-guard,subagent,task,workflow-prompt]
```

## 五、内置插件详解

### 5.1 output-anomaly-guard（输出异常守卫）

**文件**：`packages/coding-agent/extensions/lingcode/output-anomaly-guard/`（**子目录形式**，入口 `index.ts`；主体在 `handler.ts` 检测/决策工厂，`parse.ts` 字面量 tool-call 框架解析/重建）

**职责**：净化大模型输出的换行/think/乱码异常 + 处置 toollike 泄漏（字面量 tool_call 框架确定性重建 → 相似即停剥离兜底 → guided 重试）+ 对只说不做/文本重复/reasoning 重复的重试 + length 截断 resume-guided。默认装载（默认集成员；`--disable-extensions output-anomaly-guard` 单关），装载后 ling-harness 进入 **buffer 模式**（见 §6）。

#### 处理流程（每个 turn 的 assistant 响应）

```mermaid
flowchart TD
    A["streamAssistantResponse done<br/>finalMessage"] --> B["sanitize(finalMessage)<br/>剥离孤立 think 闭标签 + \\n{2,}→\\n + trim"]
    B --> C{"无 toolCall?"}
    C -- 是 --> D["返回 {retry:true, message:sanitized}<br/>只说不做 → 重采样"]
    C -- 否 --> E{"文本重复?<br/>同一非空行>10 且占比>20%"}
    E -- 是 --> F["返回 {retry:true, message:sanitized}<br/>重复退化 → 重采样"]
    E -- 否 --> J{"reasoning 重复?<br/>thinking 块同一非空行>10 且占比>20%"}
    J -- 是 --> K["返回 {retry:true, message:sanitized}<br/>reason 退化 → 重采样"]
    J -- 否 --> G{"净化有改动?"}
    G -- 是 --> H["返回 {message:sanitized}<br/>原地替换放行"]
    G -- 否 --> I["返回 undefined<br/>原样放行"]
```

`stopReason=length`（输出被 max_output_tokens 打断）不再走原路径，而是像正常 finalMessage 一样进入上述流程：无 toolCall 时被重试①重采，有 toolCall 走净化放行（交 agent-loop `failToolCallsFromTruncatedMessage` 回 toolResult 让模型重发）。`error`/`aborted` 仍直接放行不处理。

**净化规则**：剥离孤立 think 闭标签（深度配对，配对块保留）；连续换行 `\n{2,}`→`\n`；trim。只改 text 块，toolCall 不动。

**重试规则**：
- length 截断同样进入该重试逻辑（不再走原路径；现行为 resume-guided——保留截断 assistant 含 thinking + 追加续写提示 `Output token limit hit. Resume directly...`，预算 `lengthMax=2`；agent-loop 侧近满窗余量不足时放弃 resume 交 `_checkCompaction`）：无 toolCall 时 `{retry:true}`；有 toolCall 不重试，交 agent-loop `failToolCallsFromTruncatedMessage` 回 toolResult 让模型重发。重采仍未恢复则 accept 进主循环，由 `_checkCompaction` 接力：上下文压力型（`isRecoverableLength`，output<maxTokens）→ compact-retry；真打满（output≥maxTokens）→ 仅 threshold 压缩不 retry。
- 无 toolCall（只说不做）：仅 `stop` 且声明了下一步动作（EN/CN 行动意图 + strict 形状）才 `{retry:true}`（`prematureMax=1`）；**toollike 泄漏**（`stopReason=toolUse` 无结构化块[定义性] 或文本态 `[Tool call:]`/`tool_call` 标签）→ 先确定性**重建**：正文含完整 `<tool_call>Name<arg_key>k</arg_key><arg_value>v</arg_value></tool_call>` 框架（闭合+args 完整）即合成结构化 toolCall 提交执行（框架前普通文本保留为 content；名字不在会话工具表也重建，unknown-tool error 由一轮 toolResult 教模型；不占重试预算）。解析失败 → guided retry（`toollikeMax=2`，重试前记指纹）；**retry 产物与上次异常指纹相同（原样复发）或预算耗尽** → in-place 剥离框架文本兜底提交，不再把裸框架留在会话。
- 文本重复（同一非空行 >10 次且占比 >20%，日志 tag `line-r2-silent`）→ `{retry:true}`。
- reasoning 重复（thinking 块同一非空行 >10 次且占比 >20%，日志 tag `reason-r2-*`）→ `{retry:true}`。reason 退化（口号/整句反复重复）同样重采；reasoning 只检测不净化，不受 toolCall 影响。提取来源：content 中 `type:"thinking"` 块的 `.thinking`，兜底顶层 `reasoning_content`。
- `repeatedLineRatio` 取**重复行里占比最大者**（而非"重复次数最多"的行）：避免短口号行重复次数最多但占比低、遮蔽长句重复（按"重复次数最多"取值会漏判这一类重复）。
- 限频：core `onAssistantResponseMaxRetries` 默认 **1（每 turn 1 次）**，类似 429 重试——每次"掉大模型"凡输出异常都可重试，单 turn 由 core 限 N 次防无限。
- **预算耗尽也净化**：retry 路径带 `message: sanitized`；`attempt < maxRetries` 时 core 丢弃 message 重采，**预算耗尽**时 core 接受净化版，不泄漏原始脏换行/孤立 think 标签。
- 不净化 history、不注入引导 prompt，靠重新采样随机性纠错。

命中打 `[output-anomaly] ...` 到扩展遥测日志（含退化类型 + responseId + preview + `session=<main|sessionId前8位|summarization>` 维度），详见日志文档。

### 5.2 task（任务系统）

**文件**：`packages/coding-agent/extensions/lingcode/task/`（**子目录形式**，入口 `index.ts`；`tasks-store.ts` 任务存储与状态回放，`panel.ts` 任务面板 widget，`prompts.ts` 工具描述与 reminder 文案，`render.ts` TUI 渲染）。

**职责**：注册四个工具 `TaskCreate` / `TaskGet` / `TaskUpdate` / `TaskList`。不提供 `allDone` 强终止，也不提供 `TaskList` 静默与 filter。

**机制**：

- **状态重建**：`session_start` / `session_tree` 时扫 branch 内所有 `toolResult`（`TaskCreate` / `TaskUpdate`）按序回放；被拒的更新（环检测等）带 `error` 不回放，避免把 live 侧已拒绝的循环依赖物化。`taskRoundReset` CustomEntry 回放时同步 `resetTaskList`。
- **环检测**：`addBlocks` / `addBlockedBy` 走 DFS 环检测，防循环依赖卡死。
- **生命周期（HWM / 清轮）**：全完成 → 5s 窗到期复核仍全完成 → 清空任务表并把 HWM 归零（新轮 ID 从 1 重开）+ 落 `taskRoundReset` CustomEntry 供回放收敛；窗口内新建任务即放弃本次清轮。
- **逐字段 diff**：`TaskUpdate` 只把值真正变化的字段计入 `updates`；无变化则返回 noop 文本并置 `details.noop`，不写盘（防弱模型反复重标）。
- **周期 reminder**：`pi.on(context)` 注入 "task tools haven't been used recently…" + 现有任务列表；节流 10/10（距上次 `TaskCreate` / `TaskUpdate` ≥10 turn 且距上次 reminder ≥10 turn）。
- **完成提示**：一次 `TaskUpdate` 把任务置 completed、且已完成任务数 ≥3（`isAllCompleted(3)`）、且无 verify/验证/测试 关键字任务、且本轮未提示过 → 追加一次验证提醒（清轮后复位）。
- **面板**：`ctrl+t` 展开任务列表（`✔` / `◼` / `◻` + subject），行数随终端自适应。

**开关**：默认装载（默认集成员）；`--disable-extensions task` 单关；env `LINGCODE_TASK_REMINDER=off` 关周期 reminder。

### 5.3 workflow-prompt（工作流提示注入）

**文件**：`packages/coding-agent/extensions/lingcode/workflow-prompt/`（**子目录形式**，入口 `index.ts`；`context.ts` 放三段纯构造器与 deps 采集）。

**动机**：在系统提示词末尾追加 Recommended Workflow（分析→复现→修复→验证→测边界），并补齐动态上下文（# Environment / # Context management / gitStatus 快照），引导模型按步进式流程处理改动、逐步迭代排错，而非一上来就改。

**职责**：`before_agent_start` 时收集 ctx/进程/git 依赖，组装 `# Environment` + `# Context management` + gitStatus 快照 + Recommended Workflow 段，追加到当前 systemPrompt 末尾并返回覆盖。**纯插件、零 core 改动、无副作用**（只读 `event.systemPrompt` 与进程环境；git 只跑只读查询，结果会话内缓存）。

**机制**：

```mermaid
flowchart TD
    BAS["before_agent_start<br/>从 event 取 systemPrompt(base)"] --> G1{"base 非空?"}
    G1 -- 否 --> SKIP["return undefined, 不动"]
    G1 -- 是 --> DEPS["collectContextDeps(ctx, event)<br/>cwd/model/平台 + git 只读快照(会话内缓存)"]
    DEPS --> APP["assembleSystemPrompt(base)<br/>base → # Environment → # Context management → gitStatus → RECOMMENDED_WORKFLOW"]
    APP --> LOG{"进程内首启?"}
    LOG -- 是 --> L["logExtensionTelemetry [workflow-prompt] on: ..."]
    LOG -- 否 --> RET
    L --> RET["return { systemPrompt: next }<br/>runner 覆盖本 run 系统提示词"]
```

- **顺序**：`base → # Environment → # Context management → gitStatus(底部) → Recommended Workflow(最末位)`。
- **逐 run 幂等**：`before_agent_start` 每 agent run 拿到的是 `buildSystemPrompt` 重建的干净 base（runner 只把覆盖结果进 `_systemPromptOverride`，从不回写 `_baseSystemPrompt`），故多 run 不累积叠加各段。
- **空字符串 base 防御**：`if (!base) return`，不拼出孤立段落。
- **日志**：进程内只首次注入打一行 `[workflow-prompt] on: ...` 确认插件生效，后续 run 静默（纯可观测性，不影响返回值）。

**顺序边界（已知）**：本插件只在"其输入的 systemPrompt 之末"追加，不保证全局最末——`runner.emitBeforeAgentStart` 按 `this.extensions` 顺序链式覆盖，若同载其它改 systemPrompt 的非内置扩展（如 `packages/coding-agent/examples/extensions/prompt-customizer.ts`）且其 `before_agent_start` 跑在本插件之后，其追加会排在 WORKFLOW 之后。内置插件链下仅 workflow-prompt 的 `before_agent_start` 返回 systemPrompt，故内置组合下 WORKFLOW 即系统提示词最末。

**测试**：`test/workflow-prompt.test.ts` 单测 13（完整拼接与顺序 / gitStatus 与 env 段内容 / 空 base 与 undefined 不注入 / 连续两次不叠加幂等 / 文案逐字含标题+说明步骤 / 纯构造器固定输出 / 链式覆盖前 handler 输出之末 / 默认导出形态）。

**局限**：
- 动态上下文是**会话起始快照**（env 的 cwd、gitStatus 均不随会话中的 `cd`/文件改动实时更新）；Recommended Workflow 为静态文本，不据任务裁剪。
- 不保证全局最末（见上"顺序边界"），仅保证在其输入 base 之末。
- 可用 `--disable-extensions workflow-prompt` 关闭本插件，观察开启与关闭时的行为差异。

### 5.4 subagent（通用委派子代理：Agent 委派 + 后台 + MessageAgent）

**文件**：`packages/coding-agent/extensions/lingcode/subagent/`（目录化插件，入口 `index.ts`；`agents.ts` 定义与发现、`session.ts` 子会话工厂、`tasks.ts` 注册表与终态处理、`render.ts` TUI 渲染、`prompts.ts` 委派引导与工具描述、`constants.ts` 常量）

**动机**：把自包含的子任务（广搜、多文件探查、独立实现/验证）委派给**隔离上下文的子会话**跑，只回传最终报告——中间工具调用不进主上下文，防长任务撑爆主会话；也支持后台并行委派与运行中纠偏。工程形态是 **in-process**：工具 `execute` 内用公开 SDK `createAgentSession` 开子会话，对 core 只是一次普通工具调用（**非** pi 仓库示例 `examples/extensions/subagent` 的子进程方案——不起新进程、无冷启动开销、支持运行中通信）。

**职责**：注册四个工具——
- `Agent`（前名 `Task`；改名避免与 `Task*` 工具家族混淆）：委派子代理。`{description, prompt, subagent_type?, model?, run_in_background?}`。同步模式阻塞到子代理跑完回传报告；后台模式立即返回 `task_id` 与 `output_file` 路径（位于**父会话文件同目录**的 `<taskId>.output`——默认配置下与子会话 jsonl 同目录,自定义 sessionDir 时两者分居,消费点均持绝对路径;启动即创建、终态写入全文）,完成时 `<task-notification>` 注入主会话并携带同一路径——全文经 Read 直读。
- `MessageAgent`：向运行中的后台任务插话（`session.steer`，**下一次模型调用前**注入、不打断进行中工具）；任务已结束则回读缓存结果（并置 `consumedAt`，通知投影摘除）。
- `SubagentList`：子代理台账——列出全部子代理任务（运行中+已结束）的编号/状态/描述/时长/output_file 路径，结果预览截断展示。不叫 `TaskList`，避免与任务系统的 `TaskList` 撞名。
- `TaskStop`：急停运行中后台任务——置 `killed` + `session.abort()`，收尾通知报 `status="killed"`；外部先置的 `killed` 不会被收尾分类覆盖；对已结束任务是 no-op 并回读结果。

**内置 agent 定义**：`general-purpose`（全工具；改动或只读 review/analysis brief）、`Explore`（只读广搜；**禁用于 code review / audit / 跨文件一致性检查 / open-ended analysis**；调用时写明 quick/medium/very thorough）。轮数都走 `LINGCODE_SUBAGENT_MAX_TURNS`（默认 200，死循环护栏）。**零 verification 角色**——验证策略由可选的 `verification-v2` 提供；用户 `.md` 仍可自定义任意名字的角色（含叫 `verification` 的，普通委派、无验证特权）。另发现文件定义：内置 → `~/.claude/agents` → `~/.lingcode/agent/agents` → 项目 `.claude/agents` → `.lingcode/agents`（后者覆盖同名前者；**项目级发现止于 git 仓库根**，防爬到仓库外；项目级首次使用弹信任确认，无 UI 直接拒）。

**机制**（子会话隔离三件套 + **状态投影式通知**）：

通知不是"完成时刻入队的事件"，而是任务注册表状态的投影：待投递集合 = `terminal && !deliveredAt && !consumedAt`，由三个注入点实时查询、合并单条 CustomMessage 投递（16K 字符/32 任务批上限，先到先停，按字符计不是字节）。`<notification>` payload 指针化——`result` 仅 512 字符预览 + `<output_file>` 路径（全文 Read/MessageAgent 按需取；会话不落盘无产物文件时尾注改指 MessageAgent）。终态登记两层：`subagentTaskOutcome` 全量快照 + `subagentTaskDelta` 时间戳（delivered/consumed 变更不重抄全文），重建按字段合并 fold；**置终态即同步 finalize**（shutdown/超时/TaskStop 钩子内当场写盘+登记——teardownCurrent 同步 dispose 会让迟到的 stale 收尾丢登记）。

```mermaid
flowchart TD
    T["主会话模型调 Agent"] --> V["校验: agent 存在/项目信任/模型解析"]
    V --> CR["createSubagentSession<br/>① noExtensions loader(防套娃)<br/>② SessionManager(父会话落盘时子会话=taskId)<br/>③ systemPrompt=agent 正文(customPrompt 路径)"]
    CR --> BG{"run_in_background?"}
    BG -- "是(print/json 模式拒绝)" --> R1["入注册表, 立即返回 task_id+output_file<br/>不接工具 signal(防 ESC 误杀)"]
    R1 --> FIN["runBackgroundTask 收尾:<br/>终态写 <taskId>.output + appendEntry 登记终态"]
    BG -- 否 --> syncRun["接工具 signal(ESC 一起停)<br/>subscribe 事件 → onUpdate 流式进度"]
    syncRun --> syncDone["阻塞等完 → 回传最终文本+统计页脚<br/>(也写 output 文件+consumed;中间 transcript 不回传, 截断 100KB)"]
    FIN --> P{"注入点查投影<br/>terminal && !delivered && !consumed"}
    A["A. turn_end 钩子(busy 主路径)<br/>deliverAs=steer → agent-loop 同轮 drain<br/>→ 下一模型请求前注入"] --> P
    P --> MSG["message_end(custom 通知)<br/>→ 置 deliveredAt"]
    S["C. agent_settled(run 边界死区补投)<br/>正常→followUp+triggerTurn 唤醒<br/>abort→直入 transcript 不唤醒"] --> P
    FIN2["B. idle 完成即时投递<br/>(isStreaming=false 时)"] --> P
    SD["session_shutdown"] -.-> K["中止全部运行中后台任务<br/>(killed 也登记+写文件,不抑制通知)"]
    RT["session_start / session_tree"] -.-> RC["reconstructState:<br/>扫 CustomEntry 重建注册表终态<br/>(含 deliveredAt/consumedAt)<br/>残留待投 → nextTurn 随下次交互补送"]
    MAJ["MessageAgent 回读全文 /<br/>模型 Read output 文件"] -.-> CM["consumedAt 置位 → 通知投影摘除"]
    P --> ONE["单条合并消息(content N part)"]
    ONE --> MSG
```

时序依据（源级核实）：`pi.on("turn_end")` 内 `pi.sendMessage({deliverAs:"steer"})` 经 `agent-session.ts:1299 _emitExtensionEvent`（emit 内同步 await）入 steer 队列，`agent-loop.ts:262` 同轮 drain、注入下一模型请求——主会话 tool loop 进行中(busy)即达，根治"通知在主 run 期间分钟级不可达 → 模型被迫 sleep 轮询/MessageAgent 催收"。`deliveredAt` 只在通知 message_end（真正进入会话上下文）时置位：Esc 清队列/注入失败/崩溃丢投后投影不变，下一注入点自愈重投；`consumedAt` 双通道置位已取走结果不再推二次。run 自然停止时 steer 队列非空经 `agent.continue()` 续跑注入，steer 单通道覆盖 busy/idle 两态（core 双队队列与 QueueMode 全局默认零改动）。

**工具描述**（模型行为引导）：有界切片（一问 / 一改或只读 review + 完成条件）；未知范围先 Explore 再综合再派实现；brief 必须自立；**委派成本框架**（交接损耗、自信语调的错误、假设回声；When in doubt, don't spawn）。When NOT：brief 与用户请求同目标同范围、未探明就派 general-purpose、读单文件/查符号直接用 read/grep/find。**review 出路**：Explore 禁用于 code review/audit/跨文件一致性检查，独立 review 走 general-purpose 只读 brief（v2 是可选插件，通用委派机制不依赖）；写类成果回传前 trust but verify（核对实际 diff）。Explore 不要求虚构路径；实现/验收有路径时再写入。

**env 调参**：

| env | 默认 | 作用 |
|:---|:---|:---|
| `LINGCODE_SUBAGENT_MAX_TURNS` | 200 | 默认轮数上限（定义未写 maxTurns 时兜底；`general-purpose` 走此值。死循环护栏，不是任务长度） |
| `LINGCODE_SUBAGENT_TIMEOUT_MS` | 1800000 | 单任务总时长兜底（ms），同步/后台都生效 |
| `LINGCODE_SUBAGENT_SOFT_TIMEOUT_RATIO` | 0.6 | 软截止比例：硬超时前在该比例处 `session.steer` 一句通用收尾提醒（不打断进行中工具），`0` = 关。硬 abort 会让子代理 100% 工作作废，故先要一份"半成品但可用"的回答；超时/中止的 run 也会把已产出文本一并回传（此项不挂开关） |
| `LINGCODE_SUBAGENT_ALLOW_BACKGROUND_HEADLESS` | — | SDK 宿主放开 print/json 下的后台模式 |

**开关**：与其它默认集插件一致——**默认装载**（subagent 是纯通用委派基础设施；装它不再隐含引入验证栈）。`--disable-extensions subagent` / `LINGCODE_DISABLE_EXTENSIONS=subagent` 可关；`--lingcode-extensions` 全开 / `--enable-extensions subagent` 显式追加照旧有效。装载即生效（无插件内二级开关，按惯例移除）。验证策略不随本插件默认生效：`verification-v2` 仅显式 enable。

**日志**：`[subagent] launched/completed/error/aborted/steered/timed out/...` 走 `logRawStderrLine`，详见 [lingcode-logging.md](./lingcode-logging.md)。

**局限**：
- 验证不由本代理承担（归可选的 `verification-v2`）；委派子代理的写权限仍按角色白名单 + 提示词约束。
- 注册表内存上限 200 条（分层淘汰: tier0 已投+已消费 → tier1 已投 → tier2 已消费未投,同级按 startedAt 老者优先;运行中永不淘汰;**欠送任务(未投且未消费)不在任何 tier——永不淘汰**,极端堆积时注册表暂时超限由注入点每轮 32/批消化后回收;重建后同样裁回）；终态 CustomEntry（timeline）与 output 文件不随淘汰消失——历史消息里的 `output_file` 路径永远可 Read，但淘汰后 MessageAgent/SubagentList 不再认识该 task_id。
- queued 通知项不出现在 TUI 队列面板（面板只镜像字符串 steering/followUp 队列；custom 项无文本镜像），Esc 后也不会回填输入框——通知由注入点状态投影自愈补投，不依赖队列项存活。
- `/reload` 与树导航（session_tree）重跑重建时，残留待投通知会经 nextTurn 通道再 park 一份——同批通知在下一次用户输入时一次性双份进入上下文（该内部队列对扩展不可观察，故作为已知局限保留；自限一次，不累积）。
- 已结束任务的 MessageAgent 只**回读**结果，不支持续跑。
- 模型数据 / 认证按 `getAgentDir()` 取，SDK 宿主用自定义 agentDir 时须同步 `LINGCODE_CODING_AGENT_DIR` env。
- 后台通知机制在 rpc 模式同样生效（headless 守卫只挡 print/json）。

### 5.5 verification-v2（独立复核；与 5.4 subagent 合法共存）

**文件**：`packages/coding-agent/extensions/lingcode/verification-v2/{index,schema,change-set,intent,validate,classify,mutation,session,submit-tool,prompt,render,constants}.ts`。

**动机**：继续加大验证力度的收益有限，因此换一个目标：**给模型一次独立自审的机会**——它自己读题、自己列检查项、自己跑探针、自己交"没查什么"，harness 只交材料并校验产出。**不发 PASS**，判决权不在模型手里。

**形态（提示词驱动，"多一次复核机会"而非闸门）**：

- 工具 `AuditSpec`：主 agent 在非平凡改动后主动调一次；前台跑，默认只报告，只有 P0/P1（有引用或可复现）才续灌**一轮**修复。
- **分工**：harness 只做两件事——交材料（请求原文 + 改动集 + base ref）与校验产出；模型负责读题、选检查项、跑命令、报缺口；`priority` 与 `action` 由 harness 按 `status`/`basis` 算。
- 报告 schema 化（`lingcode.audit/2`）：`reading`（goal/deliverables/constraints/process）/ `checks[]`（模型自列，每条 source 是逐字 quote 或 inferred+reasoning）/ `not_checked[]`（自陈缺口）/ `findings[]`（`LINGCODE_VERIFY2_DEEP_REVIEW=on` 时 authority/witness 必须带 `trigger`：具体输入/状态 → 错误结果；digest 的 P0/P1 与 rework 清单展示 `when`）/ `targeted_tests[]`（定位并显式跑过的 feature 测试：file/command/outcome/failed，解析不出测试或环境跑不了须在 not_checked 说明）/ `notes[]`；唯一出口是子会话内的 `SubmitReport` 工具，无散文解析。
- **机械校验都作用在模型产出上、不生成内容**：① `source.kind=quote` 的文本必须逐字出现在请求原文里（防自造需求）；② `basis=authority` 的引用必须落在改动集之外，或写成 `git show <base>:<path>`（防用实现自证）；③ `targeted_tests` 至少一条（`not_checked` 说明跑不了/找不到测试可豁免；**豁免载体前 2 条永不参与配额截断且仍计入上限**），每条失败必须有同命令的 witness finding 承接 —— 这些 finding 是机械要求的 REQUIRED blocker，不占 witness 预算，也不占 P0/P1 名额。另有 `basis=witness` 的命令由 harness **复跑**核验输出（复跑面 = findings + ALIGNED/DIVERGED checks + targeted；`LINGCODE_VERIFY2_RERUN_ALIGNED=0` 收窄回修复面，digest 里 `witnesses`(声明) 与 `(harness re-ran N)`(实跑) 分开计；同一命令整个审计只真跑一次，缓存键含 head，命令归一只折叠**引号外**空白）,**三档判据**任一中即过：①归一化子串；②按行命中（非空行 ≥⌈行数/2⌉ 且命中行含至少一条实质性内容行，非纯样板/短行）；③语义对账（测试运行器失败用例数相等；编译型命令编译失败数相等）。三档不中 → 非绑定的降级为 `basis=reasoning`（advisory），绑定失败 targeted 的 REQUIRED blocker 仍拒收。`targeted_tests` 不同 —— 它的 `outcome` 用**真实退出码**对账（不一致拒收），命令吞退出码（`|| true`）直接判形状违规。
- **投递语义**：证据弱化（quote/citation/evidence/inferred/witness-shape/`NON_DEFECT_CHECKS_REQUIRED`）不再拒收，一律**降级为 advisory**（`classify` 恒 P2，永不进修复清单）；报告无体积上限（字节数经 `reportBytes` 计量，渲染层截断兜底）；`SubmitReport` wire schema 宽松（裸字符串 `checks`/`not_checked` 元素与缺省 `schema` 字段会被规范化）；各列表超上限在 validate 层**截断+注记**（不再整份拒收）。拒收只剩身份（run 三元组）、结构空白、targeted 承接与 witness 名额。整个审计无被接受报告时保底投递（`salvaged`：超时/轮数上限用最后一次提交、attempts 用尽降级接受；mutation-blocked 除外），salvaged findings 一律 advisory；digest 中 `downgraded`/`salvaged`/`repair radius` 均为线索不催修。rework 后新增且不在 fix 清单半径内的改动文件记 `repair radius` 告警（只告警）。
- base ref：`session_start` 锚定 HEAD → `git diff <base>` 覆盖 **committed + uncommitted**，untracked 单独补（`git status` 在 commit 后是空的，不能用）；`auditedHeadSha` + 提示指纹防重复派发；复核者改工作区或提交 → `VERIFIER_MUTATION` → `blocked`（只报不还原）。
- **明确不做**：不做规则化的"决策点提取/hint 检索/bug-shaped 形状扫描"（规则采样覆盖率低，且名额大量被章节标题/流程行/碎片占据）——列检查项是模型的工作。

**与 5.4 的关系**：verification-v2 是唯一的验证策略插件，与 5.4 subagent **合法共存**（subagent 是纯通用委派）。verification-v2 是 **opt-in-only**（`--lingcode-extensions` 不带）。子会话工具面只有 `Read` / `Bash` / `SubmitReport`（无 Write/Edit）。

**预算（配额拆分 + 总墙钟预算）**：单次审计硬限 45min 兜底 + 收口档（2/3 = 1800s：完成在跑探针、禁开新探针）；防零提交由 turn 催办（`MAX_TURNS-6`=94 轮）+ 硬限兜底承担。配额分三个独立上限：`checks`(≤20)/`not_checked`(≤8，豁免载体钉住前 2 条)/`notes`(≤4)，`findings`(≤6)/P0P1(≤3)/`targeted_tests`(≤3) 独立限。任务级止损用**审计总墙钟预算**（`LINGCODE_VERIFY2_AUDIT_BUDGET_MS`，默认 2×45min = 5400s，按 user run 重置）：烧满后 AuditSpec 快速返回最近 digest 不再起审计；预算未耗尽时，修复后的新 head 仍可再审计。判据在派发前计算，最后一次派发可能整段跑满，故**最坏总烧 = 预算 + 单次硬限 = 8100s**。`rework` 被抑制时向主 agent 发一次"预算耗尽" followUp（列剩余 P0/P1 为 leads，本轮不再自动派发，下一 user message 重置）。

**开关**：只认 `--enable-extensions verification-v2` 或 `LINGCODE_ENABLE_EXTENSIONS=verification-v2`。env：`LINGCODE_VERIFICATION_V2`（总开关，`off` = 只注册工具不驱动 gate）、`LINGCODE_VERIFICATION_V2_GATE`（turn_end 提示，默认开，**每会话自动提示 ≤1 次**；空转收尾不消耗该预算）、`LINGCODE_VERIFY2_BASE`、`LINGCODE_VERIFY2_MIN_FILES`(1)、`LINGCODE_VERIFY2_TASK_MAX_CHARS`(12000)、`LINGCODE_VERIFY2_CHECKS_MAX`(20)、`LINGCODE_VERIFY2_NOT_CHECKED_MAX`(8，豁免载体钉住前 2 条)、`LINGCODE_VERIFY2_TARGETED_MAX`(3)、`LINGCODE_VERIFY2_REWORK_CAP`(1，0 = 纯 advisory)、`LINGCODE_VERIFY2_REPAIR_ATTEMPTS`(2)、`LINGCODE_VERIFY2_WITNESS_MAX`(2，只对 findings 计数；targeted 绑定不占)、`LINGCODE_VERIFY2_WITNESS_TIMEOUT_MS`(60s，单条 witness 复跑)、`LINGCODE_VERIFY2_RERUN_ALIGNED`(1，ALIGNED check 级 witness 复跑；0 = 只复跑修复面)、`LINGCODE_VERIFY2_PARTIAL_CHARS`(1200，blocked 半成品回传上限)、`LINGCODE_VERIFY2_TIMEOUT_MS`(45min，兜底)、`LINGCODE_VERIFY2_SOFT_RATIO`(2/3，收口档，0 = 关)、`LINGCODE_VERIFY2_AUDIT_BUDGET_MS`(5400s，单 user run 审计总墙钟预算)、`LINGCODE_VERIFY2_MAX_CONCURRENT`(2)、`LINGCODE_VERIFY2_MAX_TURNS`(100)、`LINGCODE_VERIFY2_DEEP_REVIEW`(0/1，默认 off；开启后角度清单+驳倒判据+recall 偏置+语义去重+条件式 sweep+运行面证据+trigger 强校验同时生效)。报告体积不在提交侧设闸：渲染层三层截断兜底，字节数经 telemetry `reportBytes` 观测。

**制品**：每次复核把材料 + 报告 + 裁决写到 `${TMPDIR}/lingcode-verify2/<taskId>/report.json`（便于排查与复现）。


日志：`[verification-v2] loaded / session anchor / dispatched / clear|rework|blocked / gate nudge / rework requested / dispatch suppressed reason=budget`；裁决行带投递计量 `witnesses= targetedChecked= rerunMs= submits= accepted= downgraded= salvaged= reportBytes= repairRadius= spentTotal= budget=`。走 `logRawStderrLine`。

### 5.6 compact-guard（compaction 定制行为）

core compaction（`packages/agent` harness 层 + `packages/coding-agent` core 层）对齐新版 pi 语义；ling-harness 的全部 compaction 定制收进本插件，经进程级桥 `pi.registerCompactGuardBridge`（`pi-agent-core` 的 `compact-guard-bridge.ts`，`Symbol.for` globalThis 注册表）触及 core。桥不依赖 extension runner，subagent 会话（noExtensions）与单发摘要调用同样覆盖；runtime invalidate 时 loader 注销桥（禁用/重载后不残留）。

七个触点（装载 vs 上游默认，两列对照见 [compaction.md](../packages/coding-agent/docs/compaction.md#ling-harness-compaction-customizations-compact-guard)）：

| 触点 | 装载后行为 |
|:---|:---|
| `resolveSummarization` | length 截断摘要抢救（剥尾半节 ≥500 字符），不可用碎片才失败；乱入 toolCall 拒收 |
| `shouldFoldTurnPrefix` | 短前缀折叠门（无历史 或 <8000 est tokens 折回 history 输入，压缩保持单次往返） |
| `summarizationThinkingLevel` | 摘要 thinking 默认 off；`LINGCODE_COMPACTION_THINKING=on` 恢复会话级 |
| `enhanceSummary` | pinned verbatim 锚点：genesis 任务指令 `<pinned-user-instructions>` 跨代硬保全 |
| `getSummarizationPrompt` | 摘要 outline 变体（`## All User Messages` + `## Files and Code Sections` READ/MODIFIED；由 pi stock prompt 现场拼装，anchor 漂移即装载报错） |
| `serializeToolResult` | tool result 头尾保留（2000 头 + 500 尾，中间省略标记；pytest 摘要/编译错误/`</persisted-output>` 闭合在尾部，head-only 会丢） |
| `appendTranscriptPointer` | 装配期 transcript 恢复指针（env-only：`LINGCODE_COMPACTION_TRANSCRIPT_PATH`，落盘摘要保持纯净） |

日志：装载打 `[compact-guard] loaded (touchpoints=7, ...)`；宿主 API 缺失（版本错配）打 load failed 而非静默 no-op。

**默认与回退**：默认装载（默认集成员），compaction 走 ling-harness 语义。`--disable-extensions compact-guard` 后 compaction 即纯 pi 行为（split-turn 双请求、length 硬拒绝、无 Files and Code Sections 摘要节、无指针）——用 `--enable-extensions` 精确白名单对照时，注意白名单里漏掉 compact-guard 的那组配置等于 pi 语义。transcript 指针为 **env-only**（`LINGCODE_COMPACTION_TRANSCRIPT_PATH`，不再回退 session JSONL）：未设 env 时不注入。

### 5.7 bg-shell（Bash 后台执行 + 完成通知）

**文件**：`packages/coding-agent/extensions/lingcode/bg-shell/`（**子目录形式**，入口 `index.ts`；`notification-render.ts` 通知渲染）。

**动机**：长时等待型进程（模型只能靠反复 sleep 轮询，白白烧掉大量墙钟与 token）是纯工具能力缺口。

**形态**：core 的 `bash.ts` 仅在 `run_in_background: true` 时经桥调本扩展；前台路径、cwd 持久化、spill、设置注入完全不经本扩展（回归零 diff）。后台行为全在本扩展：detached spawn、任务注册表、完成通知、状态/增量工具、`agent_settled` 收尾 nudge。

**职责**：注册两个工具——`BashBgStatus`（状态 + 运行中增量 + 列表）、`BashBgStop`（停止运行中后台任务）。

**完成通知（状态投影式，与 subagent 同构）**：通知是注册表状态的投影「`done && !deliveredAt && !consumedAt`」，由三个注入点实时查询、合并投递——`turn_end`（steer，agent-loop 同轮 drain、下一模型调用前注入，busy 期间可达）、`agent_settled`（run 边界补投；aborted/error 轮静默停放不唤醒）、完成时刻且会话 idle 时（followUp + triggerTurn 起一轮）。`deliveredAt` 只在通知 `message_end`（进入会话上下文）时置位，注入失败 / Esc 清队列后由下一注入点自愈重投；`consumedAt` 由 `BashBgStatus` 读取终态任务、或 `BashBgStop` 停止请求置位。

**取输出**：终态输出优先由 `Read` 任务 output 文件取（本仓 `Read` 支持 >10MB 流式范围读，可取尾部）；`Read` 命中日志只置 `outputReadAt`（通知省略尾部但保留 exit code），不置 `consumedAt`。

**与前台 Bash 不同的两处语义**：`timeout` 后台默认不限期（显式传才生效，超时 SIGKILL 树杀 → 通知 exit 137；超大值 clamp 到 timer 上限）；降级——自定义 / 远端 exec 后端（SSH 等）或桥未注册时，后台字段静默无效、前台照跑。

**完成判据**：shell 退出 ≠ 产出结束——shell exit 时进程组仍有成员 → 转 `lingering`（通知 / timeout / 体量照常武装，巡检探组），组空才置 `done`；单文件超 256MB 体量止损。日志按 mtime TTL（默认 72h，对齐 /tmp 水位）在会话启动时清扫，活动任务日志跳过。

**开关**：默认装载（默认集成员）；`--disable-extensions bg-shell` 单关；env `LINGCODE_BG_SHELL=off` 整体关停（不注册任何东西，bash 后台字段退化为前台）。并发后台任务上限 32。

**日志**：`[bg-shell] ...` 走 `logExtensionTelemetry`。

## 六、实现机制（预览通道 + onAssistantResponse 钩子）

output-anomaly-guard 装载后，ling-harness 的流式 assistant 响应走 **guard 模式**：**显示与提交分两条通道** —— 逐字预览实时流出（标记 provisional），只有 accept 的 attempt 才提交、落盘。退化条目仍然零污染（不进 context/state/history/存盘），但用户实时看到模型输出、重采时预览被撤回。

```mermaid
sequenceDiagram
    participant AL as streamAssistantResponse(agent-core)
    participant L as session 监听器(TUI/RPC/SDK)
    participant AR as onAssistantResponse 钩子
    participant R as runner.emitOutputCheck
    participant G as output-anomaly-guard
    AL->>L: message_start/update {provisional:true}<br/>(实时预览; 不 push context.messages)
    AL->>AL: done → finalMessage
    AL->>AR: onAssistantResponse(finalMessage)
    AR->>R: emitOutputCheck({message: finalMessage})
    R->>G: output_check 事件
    G-->>AR: {retry?, message?, retryHint?, keepThinking?, thinkingOff?}
    alt retry(且未 abort)
        AL->>L: message_discard{reason, attempt}<br/>(撤回预览; 仍不 push)
        AL->>AL: 重新采样(guided 则本地追加 badAssistant+hint)
    else accept
        AL->>AL: finalMsg = check.message ?? finalMessage<br/>push + mergeResumedAssistant
        AL->>L: message_start(近空, 非 provisional)
        AL->>L: message_update ×N(缓冲 delta 重放)
        AL->>L: message_end(权威正文)
    end
```

关键点：

- **guard 模式仅在守卫加载时启用**：agent-session 启动时 gate 检查 `runner.hasHandlers("output_check")`，有才装 `onAssistantResponse` 钩子；否则走原始逐字流式，零影响。
- **提交通道 = 守卫前逐事件一致**：accept 时重放该 attempt 的缓冲 delta（近空 start + delta + message_end 权威正文），所以**忽略 provisional/message_discard 的消费方（扩展、旧 RPC 客户端）行为完全不变**；正文只在 `message_end` 落一次（start 不带 content），JSON 轨迹不重复写正文。
- **预览 ≠ 提交**：provisional 事件只是渲染层信号，从未 push `context.messages`；`message_discard` 是撤回信号（TUI 移除气泡与**本次预览创建**的未执行工具组件；历史回灌的 dangling 工具组件不删）。
- **扩展契约不变**：provisional 预览与 `message_discard` **不派发给扩展**（`pi.on("message_start"/"message_update")` 在 accept 时收到提交流，与守卫前一致）；计时锚点（TTFT）挂在首个 provisional delta 上，所以 `[timing:ttft]` 反映首个 token 到达。
- **JSON/RPC 默认过滤预览通道**（provisional + `message_discard`，`PI_LOG_STREAMING=1` 才透出；能力协商留作后续），但两者对提交流的处理不同：**JSON 轨迹**默认连 `message_update` delta 一起滤（旧有口径，只留近空 start + end），**RPC** 默认只滤预览、delta 原样照发（守卫前后逐事件一致，守卫关闭时过滤是 no-op）。TUI 走预览通道实时渲染，并跳过提交回放的重复渲染（`streamingIsPreview`），终渲染由 `message_end` 负责。
- **子代理会话同样受守卫覆盖**：`useOutputGuardBridge: true` 的会话（subagent 工厂）在 runner 无 output_check handler 时由 **output-guard bridge**（扩展经 `pi.registerOutputGuardBridge` 注册，core 仅持模型无关管道）回退装载同一 guard 逻辑；compaction summarization 单发调用则经 bridge 的 `sanitizeAssistant` 做一次净化。guard 未启用时 bridge 未注册，两处零行为。
- **净化原地替换**：守卫返回 `{message: sanitized}`，core 用其替换 finalMessage 后再 commit；预览显示的是原始流（净化差异在提交时体现，如空行折叠/孤 `</think>` 剥离）。
- **task 不走该通道**：它只注册工具+订阅事件，不影响流式机制。

## 七、如何新增内置插件

1. 在 `packages/coding-agent/extensions/lingcode/` 下加 `<name>.ts`，`export default function (pi: ExtensionAPI): void`。
2. 用 `pi.on(...)` 订阅事件 / `pi.registerTool(...)` 注册工具等（标准扩展 API）。
3. loader 自动扫描 `extensions/lingcode/`：平铺 `*.ts` 直接加载，子目录 `<name>/index.ts` 也作为入口加载（如 subagent）。开启 `--lingcode-extensions` 全部加载，`--enable-extensions <name>` 单开、`--disable-extensions <name>` 单关；子目录插件的 name 取目录名。
4. `package.json` 的 `copy-assets`/`copy-binary-assets` 已含复制 `extensions/lingcode/*.ts` 到 dist，无需额外配置。
5. **类型检查**：根 `tsconfig.json` 的 `include` 只收 `packages/*/src|test` 与 `coding-agent/examples`，**不含 `extensions/`**——扩展源码此前只有被测试 `import` 到才进类型检查程序，没被任何测试直接引用的文件（如 `subagent/index.ts`）从未被检查过。现由独立 project [`tsconfig.extensions.json`](../tsconfig.extensions.json) 全量纳入，挂在 `npm run check` 链上（也可单跑 `npm run check:extensions`）。新增扩展无需改配置，glob 已覆盖。

> 注意：此目录每个 `.ts` 都会被扫描加载，**不要放非插件文件**（包括 macOS `._` AppleDouble 元数据文件——打包务必 `COPYFILE_DISABLE=1`，从源头打干净 tar）。
