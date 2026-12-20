<div align="center">
  <img src="assets/banner.png" alt="从零开始学习 DSH（DeepSeek Harness）" width="100%" />
</div>

# 从零开始学习 DSH（DeepSeek Harness）

**📚 学习文档 + 💻 可运行代码** —— 一边读真实开源实现，一边把 agent 亲手搭出来。

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Chapters](https://img.shields.io/badge/chapters-8-blue.svg)](docs/00-这套笔记怎么用.md)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.18-339933?logo=node.js&logoColor=white)](package.json)
[![Dependencies](https://img.shields.io/badge/dependencies-0-orange.svg)](package.json)
[![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5-4D6BFE.svg)](docs/00-这套笔记怎么用.md)

> 本项目**不是** DSH 的复刻，也不是它的子集。DSH 的包结构是为"处处可替换"设计的，不适合第一遍读；
> 这里按**能力演进的顺序**重写同样的问题，让你先踩坑，再看 DSH 怎么解。

## 这是什么

一套**"学习文档 + 代码实践"双轨**的教程：每章一份可读的学习笔记（`docs/`），配一份**可直接运行**的代码快照（`chapters/`），
代码里有业务向注释，笔记里对照 **DeepSeek Harness（DSH）v0.2.2-rc.5** 的真实源码讲清楚"为什么"。

- 📖 **文档先行**：每章从"要解决什么问题"出发，先讲概念（生活类比 / 术语表 / 常见误解），再看代码；
  有"逐层拆解"告诉你**按什么顺序读哪些文件**，最后有与 DSH 的差距和练习。
- 💻 **代码可跑**：零第三方依赖、无需构建，Node ≥ 22.18 直接运行 `.ts`；
  每章支持 `--mock` 离线跑通，也能接真实模型（DeepSeek / 任意 OpenAI 兼容端点）。
- 🔗 **每章都有 DSH 对照**：笔记里所有 `packages/...` 路径都由 `scripts/verify-citations.mjs`
  对着源码自动校验，不会出现"按图索骥扑空"。
- 🧭 **能力递进**：从"40 行的循环"一路加到事件日志、工具流水线、上下文压缩、插件 / MCP、并发与子代理、
  Web 前端、长时运行。每一章都在上一章的快照上继续改，`CHANGELOG.md` 记录相对上一章改了什么、为什么。

## 适合谁 & 前置知识

- 后端 / 全栈工程师，或**任何语言背景**想学 AI Agent 的开发者（示例是 TypeScript，但注释只讲业务语义，不要求精通 TS）。
- 需要会读代码、用过命令行；了解模型、提示词、工具调用这些基本概念。
- **如果觉得入门还是有难度**：建议先到 [Datawhale 的 hello-agents](https://github.com/datawhalechina/hello-agents)
  学习理论知识（《从零开始构建智能体》），建立 Agent 的整体框架；再回来跟着本项目读真实工程实现、动手写代码，
  会顺很多。

| 项目 | 定位 | 语言 | 内容 |
|---|---|---|---|
| [hello-agents](https://github.com/datawhalechina/hello-agents) | 系统性智能体**理论**教程 | Python | 从零实现 ReAct / Plan-and-Solve / Reflection，记忆与检索、上下文工程、通信协议等 |
| **learn-dsh（本项目）** | 真实 harness **源码拆解 + 代码实践** | TypeScript（零依赖） | 对照 DSH v0.2.2-rc.5，按能力演进顺序拆 8 个主题，每章可运行 |

## ✨ 你将收获什么

- 看懂一个真实 agent harness 的骨架：**循环 → 事件日志 → 工具边界 → 上下文工程 → 扩展 → 并发 → 前端 → 长时运行**。
- 理解工程取舍，而不只是 API：为什么事件日志是唯一真相、为什么工具失败要作为结果返回、
  为什么压缩是"遮蔽"而不是删除、为什么注册要可撤销、为什么只有显式声明并发安全才并行……
- 亲手验证：每章都有自检命令与确定性 demo（`--mock` 不需要 API key）。
- 建立对照 DSH 源码的能力：知道一个概念在真实工程里落在哪个包、为什么这么拆。

## 📖 内容导航

| 章 | 主题 | 学习文档 | 可运行代码 | 对应的 DSH 包（节选） |
|---|---|---|---|---|
| 01 | 最小 agent 循环 | [01 · 最小 agent 循环](docs/01-最小agent循环.md) | [`ch01-min-loop/`](chapters/ch01-min-loop/) | `packages/core/agent-loop`、`packages/core/tools`、`packages/llm/llm` |
| 02 | 事件日志与真相（恢复 / 回放 / 修复） | [02 · 事件日志与真相](docs/02-事件日志与真相.md) | [`ch02-session-log/`](chapters/ch02-session-log/) | `packages/core/session`、`packages/session/session-persistence-jsonl` |
| 03 | 工具流水线与安全边界 | [03 · 工具流水线与安全边界](docs/03-工具流水线与安全边界.md) | [`ch03-tool-pipeline/`](chapters/ch03-tool-pipeline/) | `packages/core/tools`、`packages/sandbox/sandbox-policy`、`packages/spill/spill`、`packages/fs/fs-observation-policy` |
| 04 | 上下文工程与压缩 | [04 · 上下文工程与压缩](docs/04-上下文工程与压缩.md) | [`ch04-context/`](chapters/ch04-context/) | `packages/core/system-prompt`、`packages/compaction/compaction-basic`、`packages/core/session` |
| 05 | 可扩展性（注册表 / 插件 / 技能 / MCP） | [05 · 可扩展性](docs/05-可扩展性.md) | [`ch05-extensibility/`](chapters/ch05-extensibility/) | `packages/core/tools`、`packages/skill/skill`、`packages/mcp/mcp-client` |
| 06 | 并发与多智能体 | [06 · 并发与多智能体](docs/06-并发与多智能体.md) | [`ch06-multi-agent/`](chapters/ch06-multi-agent/) | `packages/jobs/jobs`、`packages/subagent/subagent`、`packages/workflow/workflow` |
| 07 | 产品化前端（投影 / SSE / Web） | [07 · 产品化前端](docs/07-产品化前端.md) | [`ch07-web/`](chapters/ch07-web/) | `packages/session/session-projection`、`packages/host/webserver`、`packages/client/ui-slots` |
| 08 | 长时与自驱动（目标 / 定时 / 记忆） | [08 · 长时与自驱动](docs/08-长时与自驱动.md) | [`ch08-longrun/`](chapters/ch08-longrun/) | `packages/goal/goal-round-driver`、`packages/schedule/tool-schedule`、`packages/session-query/session-query-sqlite` |

另外两篇：

- [00 · 这套笔记怎么用](docs/00-这套笔记怎么用.md)：学习循环、环境与规矩、目录约定；
- [附 · 与 DSH 的工程差距](docs/附-与DSH的工程差距.md)：八章之后还缺什么工程能力、先补哪三件。

## 🚀 快速开始

要求：**Node ≥ 22.18**（直接执行 TypeScript，无需构建）；零第三方依赖。

```powershell
# 克隆或下载本仓库后，在仓库根目录：
npm run ch01:mock                 # 离线跑第 1 章，不需要 API key

# 也可以进入某章单独跑（每章都是可独立运行的快照）：
cd chapters/ch01-min-loop
node src/main.ts --mock "看一下这个项目是做什么的"
```

### 接真实模型

```powershell
# 1) 在仓库根放一份 .env（已被 .gitignore 忽略），填入你的 key：
#    DEEPSEEK_API_KEY=sk-...
#    或直接设环境变量：$env:DEEPSEEK_API_KEY="sk-..."
# 2) 用根脚本运行任意章节：
npm run ch01                      # 第 1 章真实运行
npm run ch03:demo                 # 第 3 章 10 个安全场景（不调模型）
npm run ch06:demo                 # 第 6 章并发 / 子代理 / 工作流演示
```

- 环境变量优先级：进程环境变量 → 仓库根 `.env` → 当前章节目录的 `.env`。
- 接任何 OpenAI 兼容端点：`LLM_BASE_URL` / `LLM_MODEL`（见 `.env.example`）。
- **每章的具体命令以对应 `docs/NN` 为准**（章节目录的 `README.md` 只做速查索引）。

## 🗺️ 推荐学习路线

1. 先读 [00 · 这套笔记怎么用](docs/00-这套笔记怎么用.md)，了解目录、环境与做题方式；
2. 每章按这个顺序：
   - **§零 / 概念先行** → 明白"这一章要解决什么问题"（生活类比 + 术语 + 常见误解）；
   - **§一 先看效果** → 跑一遍 `--mock` / demo，建立直觉；
   - **逐层拆解** → 这是本节最该看的：新增 / 修改了哪些文件、按什么顺序读；
   - **概念深潜** → 设计取舍与一个真实踩过的坑；
   - **与 DSH 的差距** → 对照真实包，知道哪里被简化了；
   - **练习** → 改一改、跑一跑。
3. 别只看文档：改参数、加一个工具 / 策略 / 场景，让它坏一次再修好；
4. 卡住时对照 DSH 源码（v0.2.2-rc.5）或回查概念，再回来读代码；
5. 读完一章写一句话总结：**它解决了第几章留下的什么隐患？**

## 📁 仓库结构

```text
learn-dsh/
├── docs/                    # 学习文档（主阅读材料）
│   ├── 00-这套笔记怎么用.md
│   ├── 01 … 08-*.md         # 每章一篇：概念 → 逐层拆解 → 深潜 → 差距 → 练习 → 对照
│   ├── 注释进度.md
│   └── 附-与DSH的工程差距.md
├── chapters/                # 可运行代码快照（每章一份，可单独复制出去跑）
│   ├── ch01-min-loop/       # 最小循环：read_file + run_cmd
│   ├── ch02-session-log/    # 事件日志 + 恢复 / 回放 / 修复
│   ├── ch03-tool-pipeline/  # 校验 / 沙箱 / 审批 / 超时 / 落盘
│   ├── ch04-context/        # 分段提示词 / 运行时上下文 / surface / 压缩
│   ├── ch05-extensibility/  # 注册表 / 插件 / 技能 / MCP
│   ├── ch06-multi-agent/    # 有界并发 / 后台任务 / 子代理 / 工作流
│   ├── ch07-web/            # 投影 / SSE / 最小 Web 客户端
│   └── ch08-longrun/        # 目标 / 定时 / 记忆
├── assets/banner.png        # 本 README 的横幅图
├── scripts/verify-citations.mjs   # 校验 DSH 引用路径真实存在
├── package.json             # 根脚本：npm run chNN / chNN:mock / chNN:demo …
└── .env.example             # 环境变量模板
```

每章的 `CHANGELOG.md` 记录"相对上一章改了什么、为什么"；每个 `chapters/chNN-*` 都可以独立运行。

## ✅ 质量与校验

- **引用校验**：笔记里所有 DSH 包路径都对照真实源码验证，且只写完整 `packages/<group>/<pkg>`：

```powershell
node scripts/verify-citations.mjs
# 对照源码：git clone https://github.com/deepseek-ai/deepseek-harness.git 并检出 v0.2.2-rc.5
# 放到本仓库同级目录（../deepseek-harness），或设置 $env:DSH_SOURCE="<path>"
```

- **8 章冒烟**：每章都有确定性 demo 或 `--mock` 路径（不需要 API key），
  例如第 3 章的 10 个安全场景、第 2 章的崩溃修复、第 6 章的并发分组。
- **文档与代码同源**：每章文档的"自检 / 验证"小节给出的命令，都可以在对应章节目录直接执行。

## 学习边界（刻意精简）

本项目面向**理解结构**，不是生产级实现。一些简化是刻意的：

- 第 2 章只做 append，不做 `replace`（第 4 章才引入 surface）；
- 不做完整的会话格式迁移 / 压缩校验 / 并发发布；
- 第 8 章的目标、定时、记忆只做到最小可运行模型，未接入自动 round driver。

这些差距的清单与优先级见 [附 · 与 DSH 的工程差距](docs/附-与DSH的工程差距.md)；
想要继续动手，可以在理解本书内容后，在一个真实应用里逐项补齐。

## 🤝 参与贡献 / 反馈

- 发现文档与源码不符、或者命令跑不通：欢迎开 Issue 或 PR（请附上你的 Node 版本、命令与实际输出）。
- 提 PR 时请保持：
  1. 引用写完整包路径，并通过 `node scripts/verify-citations.mjs`；
  2. 注释写业务含义与"为什么"，不写语法教学；
  3. 改动保持章节快照可独立运行。
- 章节编号与文件名（`docs/NN-*.md`、`chapters/chNN-*`）请勿重排。

## 🙏 致谢

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 开源实现（v0.2.2-rc.5，MIT）：本项目的对照基线；
- [Datawhale hello-agents](https://github.com/datawhalechina/hello-agents)：智能体理论入门推荐；
- 所有在 issue / PR 里指出问题的朋友。

## 📄 许可

本项目为学习用途的原创代码与文档，采用 [MIT](LICENSE) 许可。
文中引用的 DSH 包名、文档路径归 DeepSeek Harness 项目所有（MIT）。
