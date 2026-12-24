# Ling-Harness

[English](README.md) | [简体中文](README.zh-CN.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

Ling-Harness 是一个面向长程任务的终端 coding agent：一个可以替你读取、编辑、运行命令并管理会话的交互式 CLI。多数 coding agent 的设计重心在交互式对话，而 Ling-Harness 的重心是那些要跑上数小时的任务——跨越多个文件的大量工具调用、多次上下文压缩——它的原则是：**这类任务所需的纪律应当落在 harness 的确定性逻辑里，而不是写在提示词里指望模型自觉**。

## 快速开始

从[最新 release](https://github.com/inclusionAI/ling-harness/releases/latest) 下载对应平台的归档，解压后把二进制放进 `PATH`：

```bash
mkdir -p ~/apps
tar -xzf lingcode-<platform>.tar.gz -C ~/apps
export PATH="$HOME/apps/lingcode:$PATH"   # 把这一行加进你的 shell profile
```

（`tar.gz` 归档用于 macOS 与 Linux，解压后是一个 `lingcode/` 目录。Windows 发布的是 `.zip` 归档，内容直接位于顶层——请解压到单独目录（例如 `%USERPROFILE%\apps\lingcode`），再把该目录加入 `PATH`。）

归档覆盖 macOS、Linux 与 Windows 的 x64 与 arm64；每个归档自带运行时，不需要 Node.js。没有 npm 包，也没有安装脚本；这个构建不带自更新，升级方式就是下载更新的 release。每个 release 都会在归档旁发布 `SHA256SUMS`，可用于校验下载。

在你希望它工作的项目里启动它，然后直接对话：

```bash
cd /path/to/project
lingcode
```

```
> 查一下登录测试为什么会偶发失败,然后修掉
```

Ling-Harness 自带用于读取、写入、编辑与执行命令的工具，模型用它们来完成你的请求。`lingcode --help` 列出 CLI 参数；[CLI 参考](packages/coding-agent/README.md)覆盖会话内命令与其余内容。

**认证**：要使用模型，用 `/login` 登录——订阅型或 API key 型 provider——或在启动前导出该 provider 的标准环境变量；内置 provider 会自动读取，无需配置。`/logout` 清除已存凭据。

除交互式终端界面外，Ling-Harness 也可以无头运行、作为 RPC server 供进程集成，以及作为 SDK 嵌入到你自己的应用里。

## 主要能力

Ling-Harness 保留 pi 的 agent loop，并在 harness 层补齐面向长程运行的机制。它们以内置插件的形式发布，**默认开启**、可逐个关闭（`--disable-extensions <names>`）；验证闭环为 opt-in。

- **退化输出的修复** —— 检测并修复退化输出，而不是照单全收：先净化，对字面量 tool-call 框架做确定性重建再重试，对部分恢复分级；最后对输出持续重复的同一命令执行阻断——或熔断整次运行。
- **工作流与验证引导** —— 把「探索 → 复现 → 修复 → 验证」固化为上下文事实与契约，而不是依赖模型遵守提示词。
- **压缩保真** —— 目标不是「更短」，而是「不丢任务」：任务原文保持锚定、摘要保留逐字小节、工具输出两端都留、压缩阈值与输出预算联动。
- **工具语义确定性** —— 把长任务最易挂死的几点做成确定性语义——命令超时、工作目录跨命令持久化、退出码语义——另加编辑容错与未命中诊断。
- **子代理** —— 主 agent 可以委派给并行工作的子代理，它们通过会话回报结果。可选的验证闭环在独立只读上下文中做一次复核，其结论可机械核验。

## 文档

- **[docs/lingcode.md](docs/lingcode.md)**（中文）—— 上述机制的详细说明：插件机制、extension 装载/禁用语义，以及它们使用的实现钩子。
- **[docs/lingcode-logging.md](docs/lingcode-logging.md)**（中文）—— 日志参考。
- **[docs/lingcode-upstream.md](docs/lingcode-upstream.md)** —— 本 fork 取自哪些上游基点，以及如何跟进上游。
- **[docs/lingcode-divergence.md](docs/lingcode-divergence.md)** —— 各包相对这些上游基点改了什么。

通用使用文档继承自上游，位于 [`packages/coding-agent/docs/`](packages/coding-agent/docs)——
quickstart、provider 与模型、会话、设置、扩展、SDK、RPC、主题。它描述的是 Ling-Harness 与上游
共有的行为，因此两者不一致时，以上 Ling-Harness 专属页面为准。

你也可以直接让 agent 解释它自己。

## 从源码构建

需要 **Node.js 22.19 或更高版本**（见 `package.json` 的 `engines`）。建议 `PATH` 上备好
[ripgrep](https://github.com/BurntSushi/ripgrep) 与 [fd](https://github.com/sharkdp/fd)：测试在
离线下运行，grep/find 工具无法像正常会话那样按需下载它们，缺少某个二进制时对应用例会被跳过。

```bash
npm install --ignore-scripts  # 安装全部依赖，不执行生命周期脚本
npm run build                 # 构建全部包
npm run check                 # Lint、格式化与类型检查
./test.sh                     # 运行测试（无 API key 时跳过依赖 LLM 的用例）
./lingcode-test.sh            # 从源码运行（可在任意目录执行）
```

构建与测试都不联网：AI 包编译所依据的模型目录随源码提交在 `packages/ai/src/providers/data/`。重新生成它（`npm run generate-models`）是一个显式动作，会从上游拉取数据，产物与其它改动一样需要 review。

## 权限与网络访问

Ling-Harness 不包含用于限制文件系统、进程、网络或凭据访问的内置权限系统。默认情况下，它以启动它的用户与进程的权限运行；如果你需要更强的边界，请自行放在容器或 sandbox 中运行。

它自己发起的网络访问，就是你所配置的模型 provider 和你触发的下载——缺失的辅助工具（从 GitHub 获取），或用 npm / git 安装的 ling-harness 包。这两者都不是背着你发生的。

它没有遥测端点，也没有自己的托管服务。版本检查与内置自更新在本构建中处于失效状态——未配置任何发布端点。出站 provider 请求携带标识 `lingcode` 的标准 `User-Agent`；附加归属头默认关闭，除非你显式开启（`enableInstallTelemetry`）。

设置 `PI_OFFLINE=1` 会禁用上述按需下载；它不影响发往你所配置 provider 的请求。

## 供应链加固

我们像对待代码变更一样对待 npm 依赖变更。

- 直接外部依赖锁定到精确版本；npm 解析时会拒绝最近两天内发布的版本（`min-release-age`）。
- 入库的 lockfile 是依赖的唯一事实来源。`npm run check` 会校验直接依赖的锁定、原生 TypeScript import 兼容性，以及生成的 shrinkwrap 及其生命周期脚本白名单。
- CI 会对生产依赖树做漏洞审计，并对跟踪的工作树与完整历史做密钥扫描。

## 如何贡献

欢迎在 issue tracker 上提交 bug、提问与功能建议。贡献指南见
[CONTRIBUTING.md](CONTRIBUTING.md)，项目专属规则（对人与 agent 均适用）见 [AGENTS.md](AGENTS.md)。
贡献以《蚂蚁集团个人贡献者许可协议》（CLA）方式接受——首次提交 PR 时通过项目的 CLA
助手签署一次即可。

安全问题请勿公开提交，见 [SECURITY.md](SECURITY.md)。

## 致谢

Ling-Harness 是 [pi](https://github.com/earendil-works/pi)（作者 **Mario Zechner**）的衍生作品，
感谢他与 pi 的贡献者所奠定的基础。本项目与 pi 项目无隶属、背书或维护关系；pi 以 MIT
许可证使用，其版权与许可声明已完整、未加修改地保留——见 [LICENSE](LICENSE) 与
[NOTICE](NOTICE)。子包保留上游命名，会被打包进发布产物，运行时并不从 registry 解析。同时
感谢本产品所打包的第三方开源组件的维护者们——见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 开源许可

MIT —— 见 [LICENSE](LICENSE)。