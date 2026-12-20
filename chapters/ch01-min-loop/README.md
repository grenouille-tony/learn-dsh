# ch01 · 最小 agent 循环

一个能真正干活的 agent，最小需要什么？这个目录就是答案：**6 个文件、约 550 行、零依赖**。

> 详细讲解见 [`docs/01-最小agent循环.md`](../../docs/01-最小agent循环.md)。

## 跑起来

```powershell
# 先离线跑通，不需要 API key（验证循环、工具、错误处理是否正常）
node src/main.ts --mock "看一下这个项目是做什么的"

# 再接真实模型（三种方式，任选）
# 方式 A：仓库根的 .env 放 key，然后从仓库根跑
npm run ch01
# 方式 B：本章目录下 .env（会覆盖根配置）
npm run start
# 方式 C：直接设环境变量
$env:DEEPSEEK_API_KEY="sk-..."
node src/main.ts "看一下这个项目是做什么的，然后告诉我它用了哪些技术"
```

> `.env` 用 **不带 BOM 的 UTF-8** 保存；带 BOM 时 Node 会把首行键读成 `\uFEFFDEEPSEEK_API_KEY`，
> 表现就是"明明写了 key 却说没配"。
>
> **Windows 的 shell**：`run_cmd` 优先找 `pwsh`（PowerShell 7），没有则自动回退系统自带的
> `powershell.exe`（Windows PowerShell 5.1）。5.1 不支持 `&&`、三目 `?:`、`??` 等新语法，
> 模型写这类命令会失败——失败会作为工具结果返回，它会自己换写法。想少踩坑可装 PowerShell 7：
> `winget install Microsoft.PowerShell`。

要求 Node ≥ 22.18（直接执行 `.ts`，不用构建）。本机 v22.22 已验证。

## 文件地图

| 文件 | 职责 | DSH 对应的包（本版本源码中确有） |
|---|---|---|
| `src/types.ts` | 对话词汇表：Message / ToolCall / ToolSpec | `packages/llm/llm` |
| `src/llm.ts` | 适配器：我们 ↔ OpenAI 兼容协议；另含脚本化适配器 | `packages/llm/llm-deepseek`、`packages/test-support/llm-replay` |
| `src/tools.ts` | 工具注册表 + 执行器 + read_file / run_cmd | `packages/core/tools`、`packages/fs/tool-fs`、`packages/shell/tool-pwsh` |
| `src/loop.ts` | 循环主干与事件流 | `packages/core/agent-loop` |
| `src/main.ts` | 入口、系统提示词、过程打印 | `apps/cli` 的一小角 |
| `src/config.ts` | 环境变量配置 | `packages/settings/settings` 的极简版 |

## 验收清单（做到了才算学会这一章）

- [ ] `--mock` 能跑完，输出里能看到"边说边做"（text + tool call 同时出现）。
- [ ] 真实模型能完成一次"读文件 → 得出结论"的任务。
- [ ] 故意把工具参数写错（比如 `read_file` 给个不存在的路径），确认：**程序不崩，模型看到错误后自己换做法**。
- [ ] 把 `MAX_STEPS` 改成 2，确认循环会停下并打印"到达步数上限"，而不是死循环。
- [ ] 说得出：为什么工具结果必须是**独立的一条消息**，而不是拼回 assistant 里？

## 本章刻意没做的事

这些不是遗漏，是后面章节的入口：

| 缺什么 | 会造成什么问题 | 哪一章补 |
|---|---|---|
| 事件日志 | 进程一退出，对话就没了；无法恢复、无法回放、UI 无从渲染 | 第 2 章 |
| 工具执行流水线 | 没有校验、没有并发上限、没有审批、大输出会撑爆上下文 | 第 3 章 |
| 上下文工程 | 长任务一定爆上下文；系统提示词是硬编码的 | 第 4 章 |
| 插件化 | 加一个工具就要改源码 | 第 5 章 |
| 后台任务 / 子代理 | 所有事都串行堵在一个循环里 | 第 6 章 |
| 流式与 UI | 用户只能等最后一次性输出 | 第 7 章 |

## 和 DSH 的对照（读完代码再看这一节）

DSH 的 `agent-loop` 做的是同一件事，只是把每个"决定"都显式化了：

- 它用 **step** 和 **turn** 两层：step 是一次模型请求，turn 从领到第一条输入开始、到"不再欠工作"结束。
- 它把 assistant 输出**流式**地发布（`agent/assistant-stream`），并在结束时提交一条 `assistant/message`。
- 它的"再问一轮"判断**不是**"有没有 toolCalls"，而是这一批工具执行完之后**是否结案**：
  `ctx.tools.execute()` 返回 `concluded`；`step()` 在 `concluded === false` 时返回 `null`，turn 才继续下一 step
  （`packages/core/agent-loop/src/agent.ts` 的 `step()`）。所以某个工具可以一次调用后直接关闭这一轮，
  不必被迫再问模型一次。此外，队列里新到了 next-step 输入也会让 turn 继续。
- 它可以被 `agent/turn-stopping` 拦截，也可以被 `cancel()` 从任意点打断，并且**失败步骤会补一条缺失的 tool/result**（否则日志不完整、下次恢复会错位）。

读它的顺序：`packages/core/agent-loop/README.zh.md` → `src/index.ts`。

## 引用校验

本章所有 DSH 路径都已对源码 `0.2.2-rc.5` 校验过（共 5 处修正，记录在
[`docs/01-最小agent循环.md`](../../docs/01-最小agent循环.md) 第八节）。改完这一章的说明后，跑一次：

```powershell
node scripts/verify-citations.mjs
```
