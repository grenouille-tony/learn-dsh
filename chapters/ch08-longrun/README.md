# ch08 · 长时与自驱动

目标（goal）、定时（schedule）、跨会话记忆（memory）——把 agent 从"一问一答"变成"持续工作"。

> 详细讲解见 [`docs/08-长时与自驱动.md`](../../docs/08-长时与自驱动.md)。

## 跑起来

```powershell
node src/main.ts longrun      # 三个场景一次看完（离线）
```

## 文件地图

| 文件 | 职责 | DSH 对应的包（本版本源码中确有） |
|---|---|---|
| `src/longrun.ts` | `GoalStore` / `Scheduler`（简化 RRULE）/ `searchMemory` | `packages/goal`、`packages/schedule`、`packages/session-query` |
| `src/longrun-demo.ts` | 三个场景的确定性演示 | — |

其余文件与第 7 章一致（本快照仍可 `run` / `serve` / `project`）。

## 验收清单

- [ ] 目标：active 才有下一轮提示；blocked/complete 之后不再续跑；变更记录可查。
- [ ] 定时：`+3h 到点` 补发 3 次，且推进后下次时间正确。
- [ ] 记忆：命中带会话 id、角色、原文片段。
- [ ] 说得出：为什么 `rounds` 不能靠"消息条数"推断？

## 和 DSH 的对照

- DSH 的目标有持久化与 `goal-round-driver` 自动续跑；这里是内存态 + 手动调用。
- DSH 的 `schedule` 用完整 RFC5545 与三种投递目标；这里只有 FREQ+INTERVAL。
- DSH 的记忆走 SQLite FTS 与授权（`session-reference`）；这里是线性扫描、无授权。
