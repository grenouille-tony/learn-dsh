# CHANGELOG

## v1 · 第 3 章：给工具执行加上边界

相对 [`ch02-session-log`](../ch02-session-log) 的改动。

### 新增

| 文件 | 为什么 |
|---|---|
| `src/pipeline.ts` | 把"执行"拆成 校验 → pre-execute → execute → post-execute → result。策略、审批、超时、落盘都挂在这里，循环不用改 |
| `src/policies.ts` | 四个具体策略：沙箱路径、危险命令、人工审批、大输出落盘 |
| `src/schema.ts` | 模型参数是不可信输入，必须在动手前校验（`INVALID_ARGS`） |
| `src/sandbox.ts` | 三种模式的路径边界；DSH 默认 `read-only`，失败即关闭 |
| `src/observation.ts` | 写前必读、写过再过期；观测是运行时状态，不随会话持久化 |
| `src/spill.ts` | 大输出落盘，返回不透明 locator + bytes + hint |
| `src/demo.ts` | 10 个确定性场景，让每道关卡都能被复现，而不是"希望模型触发" |

### 修改

| 文件 | 改了什么 | 为什么 |
|---|---|---|
| `src/tools.ts` | 新增 `write_file`；工具失败改成带码的 `ToolFailure`；`ToolContext` 增加 `signal` / `observations` / `mode`；工具声明 `mutating` 与 `paths` | 失败要能被模型和审计读懂；沙箱需要知道"这次调用碰哪些路径、会不会写" |
| `src/loop.ts` | 工具调用从 `runTool()` 改为 `pipeline.execute()` | 扩展点就该在循环之外：加约束不该改主干 |
| `src/main.ts` | 新增 `demo` 子命令与 `--approve/--read-only/--danger/--timeout/--spill/--verbose` | 这一章的能力必须能被人为触发和观察 |
| `src/config.ts` | 增加沙箱模式、工具超时、落盘阈值、审批开关 | 这些是部署差异，不该写死在代码里（DSH 的 Config 原则） |

### 未改动

`src/events.ts`、`src/session.ts`、`src/persistence.ts`、`src/types.ts`、`src/llm.ts` —— 事件模型没有新增类型：
**被拒绝的调用也只是一条 `tool/result`**（`isError: true` + `error.code`）。
这是一个好信号：安全策略不需要发明新的状态，它只是让结果更诚实。

### 本章的取舍

- **默认 `workspace-write`**：DSH 默认 `read-only`（fail-safe）。教学项目需要能写文件才能演示门禁，
  所以默认放开一档，并在 README/文档里写明差别；`--read-only` 可以复现 DSH 的默认行为。
- **审批是 CLI 回调**：DSH 是 `ctx.approval` 服务 + `approval/request` waterfall + 任意 answerer；
  我们只做"有/无通道"两种形态，`unavailable` 的 fail-closed 语义保持一致。
- **观测门禁写在工具里**：DSH 是工具发 `fs/write-intent` 事件、由独立策略插件裁决。
  位置一致（都在工具体内），但我们的不可替换。
- **只校验输入不校验输出**：DSH 还会按 `tool.output.schema` 校验结果（`ToolOutputError`），
  本章没做——输出坏了通常是工具作者的 bug，不是模型的问题。
