# ch02 · 事件日志即真相

第 1 章的对话活在一个数组里：进程一退出就没了。这一章把它换成**只追加的事件日志**——
日志是唯一真相，模型历史是它的投影。

> 详细讲解见 [`docs/02-事件日志与真相.md`](../../docs/02-事件日志与真相.md)。

## 跑起来

```powershell
# 1) 跑一轮（离线，不需要 API key）
node src/main.ts run --mock "看一下这个项目是做什么的"

# 2) 看日志与投影
node src/main.ts list
node src/main.ts inspect s-20261210-155023-c0lt
node src/main.ts replay  s-20261210-155023-c0lt

# 3) 造一个"工具执行到一半被 kill"的现场，然后恢复
node src/main.ts simulate-crash
node src/main.ts inspect <崩溃会话id>
node src/main.ts resume  <崩溃会话id> --mock
```

真实模型：`$env:DEEPSEEK_API_KEY="sk-..."` 后去掉 `--mock`。

## 文件地图

| 文件 | 职责 | DSH 对应的包（本版本源码中确有） |
|---|---|---|
| `src/events.ts` | 事件 schema：`SessionEventMap`、信封（type/seq/time/data）、`TurnEndReason` | `packages/core/session/src/types.ts` |
| `src/session.ts` | 追加、`deriveMessages()` 投影、`openTail()`、`repair()` | `packages/core/session`、`packages/core/session/src/repair.ts` |
| `src/persistence.ts` | JSONL 落盘：头部、逐条 fsync、残缺尾行、列表 | `packages/session/session-persistence-jsonl` |
| `src/loop.ts` | 事件驱动的循环：每步从日志投影历史 | `packages/core/agent-loop` |
| `src/main.ts` | 子命令：run / resume / replay / inspect / list / simulate-crash | `apps/cli` 的一角 |
| `src/llm.ts` | 适配器（第 2 章起 `system` 也走消息，不再单独传参） | `packages/llm/llm-deepseek` |
| `src/tools.ts` | 工具注册表与执行器（未改动） | `packages/core/tools`、`packages/fs/tool-fs`、`packages/shell/tool-pwsh` |
| `src/types.ts` | 消息词汇表（未改动） | `packages/llm/llm` |

## 验收清单

- [ ] `run --mock` 跑完，`inspect` 里的 seq 从 0 连续无缺口，且末尾是 `turn/end completed`。
- [ ] `replay` 不调用模型，却能完整复述那一轮对话。
- [ ] 手动删掉日志最后 3 行，`replay` 仍能工作（尾部残缺不影响已提交前缀）。
- [ ] `simulate-crash` 后 `inspect` 显示"尾部: 未闭合"。
- [ ] `resume` 先补出 `tool/result(error) → step/end → turn/end(interrupted)`，**再**跑新一轮。
- [ ] 说得出：为什么恢复时不能直接重跑那个工具调用？

## 本章刻意没做的事

| 缺什么 | 会造成什么问题 | 哪一章补 |
|---|---|---|
| surface（替换/遮蔽） | 压缩、系统提示词改写无法表达，只能一直追加 | 第 4 章 |
| 格式版本迁移 | 事件结构一变，旧日志就读不了 | 暂不实现（见文档"差距"一节） |
| 压缩与校验和 | 日志大了占空间，也没法发现位翻转 | 不实现（DSH 用 zstd 帧 + 校验和） |
| 工具结果落盘（大输出） | 一次 `cat` 就把会话文件撑到几十 MB | 第 3 章 |
| 并发与取消 | 一条命令卡住，整轮都没法中断 | 第 3 / 6 章 |

## 和 DSH 的对照

- DSH 的 `deriveMessages()` 走 **surface**（消息产生事件的序列），支持 `replace` 遮蔽与插件投影；
  我们对"只追加"的日志用最小 fold，结果等价。
- DSH 的恢复入口是 `openTurnClosers()` / `interruptedTurnClosers()`：先补欠账的 `tool/result`
  （错误码 `TOOL_NOT_STARTED` / `TOOL_OUTCOME_UNKNOWN`），再补 `step/end`、`turn/end`
  （reason `interrupted`）；合成事件复用最后一条真实事件的 `time`，seq 接着往下排。
- DSH 的文件名带格式版本（`session.vN.jsonl`），已提交的代际**永不改写**，崩溃只处理尾部；
  我们照搬了这条纪律，但只保留单代、未压缩。
