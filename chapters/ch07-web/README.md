# ch07 · 产品化前端

前面每一章的"界面"都是 `console.log`。这一章加三层：**投影**（事件 → 视图模型）、
**SSE 服务**（事件实时推送）、**最小客户端**（HTML 渲染 + 提交任务）。

> 详细讲解见 [`docs/07-产品化前端.md`](../../docs/07-产品化前端.md)。

## 跑起来

```powershell
node src/main.ts run --mock          # 先生成一个会话
node src/main.ts project <id>        # 不开浏览器看投影
node src/main.ts serve 3131 --mock   # 起 Web UI → http://127.0.0.1:3131
```

页面里输入任务回车即可。接口：

| 路由 | 作用 |
|---|---|
| `GET /` | 最小客户端（HTML + 原生 JS） |
| `GET /api/state` | 当前投影（UI 唯一数据源） |
| `GET /api/events` | SSE：新事件实时推送 |
| `POST /api/run` | `{task}` → 在会话里跑一轮 |

## 文件地图

| 文件 | 职责 | DSH 对应的包（本版本源码中确有） |
|---|---|---|
| `src/projection.ts` | 纯函数：surface 节点 → 视图模型 | `packages/session/session-projection` |
| `src/server.ts` | HTTP + SSE：推事件、拉投影、提交任务 | `packages/host/webserver`、`packages/web` |
| `public/index.html` | 最小客户端：渲染视图模型、EventSource | `packages/client`（简化为单文件） |
| `src/session.ts` | 新增 `onEvent()`（SSE 广播用，不影响落盘） | — |

## 验收清单

- [ ] `project <id>` 输出的条目顺序与 `inspect` 的 surface 节点顺序一致。
- [ ] `serve` 后 `/` 返回 200，且包含 `api/run` 与 `api/events`。
- [ ] `POST /api/run` 返回 202；随后 `/api/state` 的 `status.state` 变成 `ended`。
- [ ] 页面上每来一条事件就刷新一次：工具卡片随执行出现，而不是最后一次性出现。
- [ ] 说得出：为什么客户端不自己 fold 事件，而是问 `/api/state`？

## 本章刻意没做的事

| 缺什么 | 会造成什么问题 | 哪一章补 |
|---|---|---|
| 真正的 token 流 | 助手消息要等整段完成才出现 | DSH 的 `agent/assistant-stream` 是瞬态事件，本章未做 |
| 增量渲染 / 虚拟列表 | 长会话全量重渲染会卡 | 不实现 |
| 审批弹窗 | `ask` 在 CLI 里有，Web 没有 | 不实现（DSH 有 `client-ui-approval`） |
| 多会话 / 工作区 | 一个进程只有一个会话 | 不实现 |
| 鉴权 | 只能监听 127.0.0.1 | 不实现 |

## 和 DSH 的对照

- **投影是一等公民**：DSH 的 `SessionProjectionMap` 让每个 UI 视图是一个纯函数折叠单元；
  本章的 `project()` 就是它的最小形态。
- **推事件、拉投影**：SSE 只告诉我们"有新事件"，渲染数据仍从 `/api/state` 取——
  避免客户端与服务端两套 fold 逻辑漂移。
- **瞬态 vs 持久**：DSH 的 `agent/assistant-stream` 是**不落日志**的实时帧；
  本章只推已提交事件，助手文本因此是"整段出现"。这是本章最明显的差距。
