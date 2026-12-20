# CHANGELOG

## v1 · 第 4 章：上下文工程与压缩

相对 [`ch03-tool-pipeline`](../ch03-tool-pipeline) 的改动。

### 新增

| 文件 | 为什么 |
|---|---|
| `src/prompt.ts` | 系统提示词改成"带 name/order 的段落"，可枚举、可排序、重名报错 |
| `src/context.ts` | 运行时上下文（时间/目录/文件数）：它是 user 消息，且每步**替换**而不是追加 |
| `src/compactor.ts` | 压缩：四段事件 + 安全切点 + 摘要器（mock 用模板，真实模型走一次模型调用） |

### 修改

| 文件 | 改了什么 | 为什么 |
|---|---|---|
| `src/events.ts` | 消息事件加 `surfaceOp` / `sourceEventSeqs`；新增 `compaction/start/summary/end`；`MessageSource` 加 `runtime-context`、`compact-checkpoint` | 要能"遮蔽历史"，就必须在事件里表达"这条消息替代了什么" |
| `src/session.ts` | 维护 surface 节点序列；`deriveMessages()` 改为按节点投影；`replace` 插在被遮蔽位置；新增 `eventAt` / `lastRuntimeContextNode` / `currentTurn` | 历史不再等于"所有消息事件"，而是"当前 surface 上的节点" |
| `src/loop.ts` | 每轮组装提示词（变了才写事件）；每步刷新运行时上下文（替换旧的）；step 边界检查预算并压缩 | 这三件事都发生在"请求前"，正是上下文工程的战场 |
| `src/config.ts` | 增加 `maxContextChars` / `keepTail` / `compact` | 预算必须是配置，不是硬编码 |
| `src/main.ts` | 新增 `prompt` 子命令与 `--max-context/--keep-tail/--no-compact`；事件统一走 sink（写文件 + 打印） | 压缩必须能被看见；repair/compaction 写的事件也不该"偷偷发生" |

### 未改动

`src/tools.ts`、`src/pipeline.ts`、`src/policies.ts`、`src/sandbox.ts`、`src/observation.ts`、`src/spill.ts`、
`src/schema.ts`、`src/llm.ts`、`src/types.ts`、`src/persistence.ts`、`src/demo.ts`。

又一次好信号：**上下文层的大改，没有牵动工具执行层**。

### 本章踩到的三个坑（都写进了文档）

1. `replace` 一开始被实现成"从节点列表删掉再 push"——结果摘要跑到了历史末尾，时序全乱。
   正确做法是 **splice 到被遮蔽区间的位置**。
2. 压缩切点落在 `assistant(tool call)` 与 `tool/result` 之间，导致保留的尾巴以孤立 tool 结果开头，
   多数厂商协议会直接拒绝。现在切点会往后多压几条，直到尾巴首条不是 `tool/result`。
3. 离线脚本一开始用"历史里有几条 tool 结果"来数进度——压缩把结果遮蔽后计数归零，脚本无限循环。
   **教训：不要把执行进度存在会被压缩的历史里**（DSH 的循环状态在 `inbox` 与日志边界上，不在消息里）。

### 本章的取舍

- 预算按**字符数**估算（DSH 用固定 token 估算器；真实系统要接 tokenizer）。
- 摘要只在非 mock 时调用模型；mock 用模板，保证离线可复现。
- 只做整段压缩，不做工具结果剪枝、图片外移、手动压缩命令。
