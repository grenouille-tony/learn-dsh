# ch06 · 并发与多智能体

前五章只有一条时间线：一个循环、一个上下文、一次一个工具。这一章给三种"并行"：
**有界并发的工具调用**、**后台任务**（完成通知）、**子代理**（spawn / fork）与**脚本编排**。

> 详细讲解见 [`docs/06-并发与多智能体.md`](../../docs/06-并发与多智能体.md)。

## 跑起来

```powershell
# 离线：四个场景一次看完（并发分组 / 后台任务 / 子代理 / 工作流）
node src/main.ts multi-demo

# 直接看"并行组的日志顺序"：两个并行调用先 call 后 result，独占调用 call/result 紧挨
node src/main.ts parallel-log

# 真实循环：派两个子代理（一个 spawn、一个 fork），等它们返回
node src/main.ts run --mock

# 调并发上限
node src/main.ts run --mock --parallel=2
```

## 文件地图

| 文件 | 职责 | DSH 对应的包（本版本源码中确有） |
|---|---|---|
| `src/concurrency.ts` | 分组：连续并发安全调用成组，独占自成一组 | `packages/core/tools/src/batch.ts` |
| `src/jobs.ts` | 后台任务注册表 + 一次性结算通知 | `packages/jobs`、`packages/jobs/tool-jobs` |
| `src/subagent.ts` | 子代理：spawn（干净）/ fork（继承事件） | `packages/subagent`、`subagent-spawn-in-process`、`subagent-fork-in-process` |
| `src/workflow.ts` | vm 脚本编排：`agent` / `parallel` / `pipeline` / `phase` | `packages/workflow`、`packages/workflow/tool-workflow` |
| `src/multi-tools.ts` | 8 个模型可见工具（后台 4 + 子代理 3 + 工作流 1） | 同上四组 |
| `src/multi-demo.ts` | 四个场景的离线演示 | 测试思路同前 |
| `src/loop.ts` | 改为分组执行 + 每步收割通知 | `packages/core/agent-loop` |

## 验收清单

- [ ] `multi-demo` 的 A 段：分组 `[0,1] [2] [3] [4,5]`，结果顺序 `0,1,2,3,4,5`。
- [ ] B 段：两个任务启动即返回 `running`，结算通知只投递一次，且按**结算时间**排序。
- [ ] C 段：fork 子代理的历史条数 > spawn，父日志不变（子会话事件不污染父日志）。
- [ ] D 段：脚本返回 `{count:3,…}`，phases/logs 都有值。
- [ ] `run --mock` 里 `wait_agent {}` 一次等回**两个**子代理。
- [ ] 说得出：为什么 `write_file` 不能进并行组，而 `read_file` 可以？

## 本章刻意没做的事

| 缺什么 | 会造成什么问题 | 哪一章补 |
|---|---|---|
| 真正的取消树 | 子代理只能等，不能中途叫停 | 不实现（DSH 有 AbortSignal 传播） |
| 子代理跨进程 | 本章是进程内并发，不是多进程隔离 | 不实现（DSH 有 in-process 与 external 提供方） |
| Agent Teams 任务板 | 多个 agent 没有共享任务 DAG | 不实现（`packages/team`） |
| 工作流安全沙箱 | `vm` 可逃逸 | 不实现（DSH 有自己的限制） |
| 并发写冲突检测 | 两个写同一文件不会互斥 | 第 3 章只有"写前必读" |

## 和 DSH 的对照

- **并发只在明确声明时发生**：`isConcurrencySafe(...) === true` 才进并行组；未声明 = 独占。
  DSH 的调度器也是这个规则（`packages/core/tools/src/batch.ts`）。
- **结果顺序 = 调用顺序**：并发完成顺序不影响日志顺序，否则模型会看到"因果倒置"的历史。
- **通知是注入，不是轮询**：任务结算后成为下一条 `job-notice` user 消息（DSH 用 `agent.inject()`）。
- **子代理隔离**：自己的日志、自己的观测登记、失败只作为父级的一条 tool/result。
- **fork 是"复制事件"，不是"复制消息"**：这样 surface 与压缩状态一起被继承。
