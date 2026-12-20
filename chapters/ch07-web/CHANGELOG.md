# CHANGELOG

## v1 · 第 7 章：产品化前端

相对 [`ch06-multi-agent`](../ch06-multi-agent) 的改动。

### 新增

| 文件 | 为什么 |
|---|---|
| `src/projection.ts` | 事件 → 视图模型（纯函数）。UI 只读它，不读原始事件 |
| `src/server.ts` | HTTP + SSE：`/api/state` 拉投影、`/api/events` 推事件、`/api/run` 提交任务 |
| `public/index.html` | 最小客户端：渲染投影、EventSource、输入框 |

### 修改

| 文件 | 改了什么 | 为什么 |
|---|---|---|
| `src/session.ts` | 新增 `onEvent()` 监听（与 `attachSink` 并存） | SSE 广播不能抢走落盘的 sink |
| `src/main.ts` | 新增 `serve` / `project` 子命令 | 界面必须能被验证（不开浏览器也能看投影） |

### 未改动

其余全部文件（循环、流水线、注册表、MCP、并发……）。**界面是消费者，不是内核。**

### 本章的坑

1. **推事件、拉投影**：第一版想让客户端自己 fold 事件，立刻出现"两套 fold 逻辑不一致"。
   改成 SSE 只发 `{seq,type}`、客户端收到后拉 `/api/state`——投影只有一份。
2. **sink 与监听分离**：`attachSink` 是落盘（只能一个），SSE 是额外监听（可以多个），
   混在一起会丢日志。
3. **`$HOME` 是只读变量**：验证脚本里用 `$home` 存响应直接报错（PowerShell 变量大小写不敏感），
   换成 `$page`。

### 本章的取舍

- 只推已提交事件，没有 token 级流式（DSH 的 `agent/assistant-stream` 未实现）。
- 单会话、无鉴权、无增量渲染、无审批弹窗。
