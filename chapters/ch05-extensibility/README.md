# ch05 · 可扩展性

前四章每加一种能力，都要改 `main.ts`。这一章把能力变成**注册项**，并把"挂什么"交给配置文件：
内置工具、插件、技能、MCP 工具进同一个注册表，跑同一条流水线。

> 详细讲解见 [`docs/05-可扩展性.md`](../../docs/05-可扩展性.md)。

## 跑起来

```powershell
# 1) 看能力从哪来（builtin / plugin / mcp）
node src/main.ts capabilities

# 2) 离线演示三条扩展路径 + 两条失败路径
node src/main.ts ext-demo

# 3) 真实循环里用它们（技能 → MCP 工具 → 插件工具）
node src/main.ts run --mock

# 4) 改组合，不改代码：把 agent.config.json 里的 "word-count" 删掉，再跑 capabilities
node src/main.ts capabilities
```

## 文件地图

| 文件 | 职责 | DSH 对应的包（本版本源码中确有） |
|---|---|---|
| `src/registry.ts` | 工具/适配器注册表：注册即副作用、重名报错、带来源 | `packages/core/tools`、`packages/llm/llm` |
| `src/plugins.ts` | 两个插件：`word-count`（加工具）、`secret-guard`（加策略） | `docs/user/develop/basic/index.zh.md` 的插件模型 |
| `src/skills.ts` | 技能发现（`SKILL.md` frontmatter）+ `skill` 工具 + 摘要段落 | `packages/skill`、`packages/skill/skill-filesystem`、`packages/skill/tool-skill` |
| `src/mcp/transport.ts` | JSON-RPC 传输：stdio + 内存 | `packages/mcp/mcp-client` |
| `src/mcp/client.ts` | `initialize` / `tools/list` / `tools/call` | 同上 |
| `src/mcp/sample-server.ts` | 教学用 MCP server（2 个工具） | 真实 server 由第三方提供 |
| `src/mcp/bridge.ts` | 把 MCP 工具注册进同一个注册表 | `packages/mcp/mcp-client` |
| `src/capabilities.ts` | 组合根：读配置 → 建注册表 → 挂插件/技能/MCP | `apps/cli` profile 装配 + `cordis.patch.yml` |
| `src/ext-demo.ts` | 5 个确定性场景 | 测试思路来自 `packages/core/tools/tests` |
| `agent.config.json` | 组合文件：provider / plugins / skillsDirs / mcpServers | `packages/bundle/base` 的分层配置 |
| `skills/sql-review/SKILL.md` | 一个真实可用的技能示例 | 技能包格式 |

## 验收清单

- [ ] `capabilities` 里 7 个工具、三种来源；`skill` 工具的 origin 是 `skills`。
- [ ] `ext-demo` 里 5 行：插件工具 ok / MCP ok / **MCP 参数校验 INVALID_ARGS** / 技能加载 ok / 插件策略拦截 DENIED_BY_POLICY。
- [ ] `ext-demo` 最后一行显示"工具重名"错误：能力表必须能解释每个工具的唯一来源。
- [ ] 删掉配置里的 `"word-count"`，`capabilities` 少一个工具，**`main.ts` 一行没改**。
- [ ] `run --mock` 四步：`skill` → `mcp__sample__add` → `word_count` → 总结。
- [ ] 说得出：为什么 MCP 工具"自动"获得了沙箱、审批、超时、落盘？

## 本章刻意没做的事

| 缺什么 | 会造成什么问题 | 哪一章补 |
|---|---|---|
| MCP resources / prompts / 通知 | 只能用 tools，拿不到资源与提示模板 | 不实现 |
| 技能热加载 | 加技能要重启进程 | 不实现 |
| 插件版本/依赖约束 | 插件之间可能不兼容 | 不实现（DSH 有 `engines.dsh`） |
| 配置分层（patch overlay） | 只能一份配置，不能按环境叠加 | 见差距表 |
| 子代理 / 并发 | 扩展点有了，但执行还是一个循环串行跑 | 第 6 章 |

## 和 DSH 的对照

- **注册即副作用**：DSH 里每个注册返回 disposer，插件卸载时自动撤销（HMR 靠它）。本章的
  `ToolRegistry.register()` 返回 disposer，`ext-demo` 里演示了撤销与重名。
- **技能是渐进披露**：提示词里只有 `名字 + 描述`，正文靠 `skill` 工具按需取。
  这正是"能力很多但上下文有限"的解法。
- **MCP 是能力 seam**：传输（stdio / 内存）与客户端分离，客户端只做协议。
  桥接后外部工具与本地工具**不可区分**——所以它们自动获得同一套校验与安全边界。
- **组合优于编码**：DSH 用 `cordis.patch.yml` 分层叠加，我们用一份 `agent.config.json`；
  原理相同：能力列表是数据，不是代码。
