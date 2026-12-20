# CHANGELOG

## v2 · 日志时机修正（对齐 DSH）

`src/loop.ts`：不再"整批先写 `tool/call`"，改为**逐组**写——组开始时才给该组调用记 `tool/call`，
组结束后按调用顺序记 `tool/result`。

原因：整批预写会在崩溃时产生假事实——把"还没开始"的调用写成"已开始但结果未知"。
DSH 的对应实现是 `packages/core/tools/src/batch.ts` 的 `startCall()`（逐条写 `tool/call`）
与 `commitReady()`（按模型顺序提交 `tool/result`）。

## v1 · 第 6 章：并发与多智能体

相对 [`ch05-extensibility`](../ch05-extensibility) 的改动。

### 新增

| 文件 | 为什么 |
|---|---|
| `src/concurrency.ts` | 有界并发：分组屏障（连续并发安全调用成组，独占自成一组） |
| `src/jobs.ts` | 后台任务注册表：启动即返回、结算一次性通知、kill |
| `src/subagent.ts` | 子代理：spawn（干净日志）/ fork（复制父事件），各自独立日志与观测 |
| `src/workflow.ts` | 用 vm 跑编排脚本：`agent` / `parallel` / `pipeline` / `log` / `phase` |
| `src/multi-tools.ts` | 8 个模型可见工具：bg_task、job_list/output/kill、subagent、wait_agent、list_agents、workflow |
| `src/multi-demo.ts` | 四个场景的确定性演示 |

### 修改

| 文件 | 改了什么 | 为什么 |
|---|---|---|
| `src/loop.ts` | 串行工具循环 → 分组并发；每步开头收割通知（`job-notice`）；结果按调用顺序落账 | 并发必须"有界 + 有序"，否则日志会因果倒置 |
| `src/tools.ts` | `ToolDefinition` 增加 `isConcurrencySafe`；`read_file` 声明为安全 | 并发安全必须显式声明，未知一律独占 |
| `src/plugins.ts`、`src/skills.ts` | `word_count`、`skill` 声明并发安全 | 只读工具可以并行 |
| `src/events.ts` | `MessageSource` 增加 `job-notice` | 通知必须可被重建，所以要进日志 |
| `src/config.ts` | 增加 `maxParallelToolCalls`（`--parallel` / 环境变量） | 并发上限是部署差异 |
| `src/main.ts` | 装配多智能体工具（注册为 plugin · multi）；默认任务改为子代理演示 | 工具进同一个注册表/流水线，不另开路径 |

### 未改动

`src/session.ts`、`src/pipeline.ts`、`src/policies.ts`、`src/sandbox.ts`、`src/observation.ts`、
`src/spill.ts`、`src/schema.ts`、`src/compactor.ts`、`src/context.ts`、`src/prompt.ts`、`src/registry.ts`、
`src/capabilities.ts`、`src/mcp/*`、`src/persistence.ts`、`src/llm.ts`、`src/types.ts`、`src/demo.ts`、`src/ext-demo.ts`。

### 本章踩到的坑

1. **运行时上下文被当成任务**：子代理的 echo 适配器取"最后一条 user 消息"，拿到的是
   `Time sampled while preparing…`。`deriveMessages()` 丢掉了 `source`，适配器只能猜。
   （真实 DSH 的 Message 带 source，不需要猜；这是本章最值得记住的差异。）
2. **通知必须去重**：`takeSettled()` 如果不清标记，同一个任务会每步通知一次，历史被刷屏。
3. **递归注册**：如果子代理的 `tools` 快照包含 `subagent` 工具，子代理会无限派生子代理。
   本章在注册多智能体工具**之前**取快照，明确断掉递归。
4. **wait_agent 等的语义**：不传 name 时等**所有**子代理（演示方便）；DSH 是等指定 agent。
   语义差异写进了工具描述，避免误用。

### 本章的取舍

- 进程内并发，不是多进程；子代理共享进程（因此共享内存里的 MCP 连接与注册表）。
- 没有取消树：`job_kill` 只能杀后台任务，子代理只能等。
- `vm` 不是安全沙箱；只在演示里用。
- 并发写同一文件没有互斥——只有第 3 章的"写前必读"。
