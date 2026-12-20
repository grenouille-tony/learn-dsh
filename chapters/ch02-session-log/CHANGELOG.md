# CHANGELOG

## v1 · 第 2 章：从内存数组到事件日志

相对 [`ch01-min-loop`](../ch01-min-loop) 的改动。

### 新增

| 文件 | 为什么 |
|---|---|
| `src/events.ts` | 定义事件 schema。状态从"消息数组"变成"事件序列"，这张表就是新的数据模型 |
| `src/session.ts` | `append` 是唯一写入口；`deriveMessages()` 从日志投影历史；`openTail()`/`repair()` 处理中断尾部 |
| `src/persistence.ts` | 逐条 fsync 的 JSONL；文件名带格式版本；只容忍最后一行残缺 |

### 修改

| 文件 | 改了什么 | 为什么 |
|---|---|---|
| `src/loop.ts` | 每步用 `session.deriveMessages()` 取历史；所有状态变化都通过 `record()` 追加事件 | 日志必须是唯一真相，否则"恢复"和"回放"就会得到不同的历史 |
| `src/llm.ts` | `LlmRequest` 去掉 `system` 字段，系统提示词作为 `role: 'system'` 消息进入对话 | 系统提示词也是模型可见输入，必须可重建；DSH 里它是 `system/message` 事件（surface 节点 0） |
| `src/main.ts` | 拆成子命令：run / resume / replay / inspect / list / simulate-crash | 这一章的能力是"日志"，日志必须能被看见、被回放、被修复 |
| `src/config.ts` | 增加 `sessionsDir` | 日志要有归属目录 |

### 未改动

`src/types.ts`、`src/tools.ts` —— 词汇表和工具层在本章不需要动。这是好信号：
换存储模型不应该牵动工具。

### 本章的取舍

- **不做 surface**：DSH 的 `surfaceOp: 'replace'` 让压缩能"遮蔽"旧节点；我们只追加，所以压缩留到第 4 章。
- **不做格式迁移**：文件名里的 `v1` 是给未来留的位置；真到 v2 时按 DSH 的规矩**另写新文件**，不改旧文件。
- **一条事件一次 fsync**：比 DSH 的"一批一次 fsync"慢，但让"返回即落盘"在代码里一眼可见。
- **`tool/call` 单独记一条**：有了它，恢复时才能区分"还没开始跑"和"跑了但结果未知"。
