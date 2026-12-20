# CHANGELOG

## v1 · 第 5 章：能力变成注册项

相对 [`ch04-context`](../ch04-context) 的改动。

### 新增

| 文件 | 为什么 |
|---|---|
| `src/registry.ts` | 工具与适配器注册表：注册返回 disposer、重名报错、每个工具带来源 |
| `src/plugins.ts` | 插件模型的两个示例：加工具（`word-count`）与加策略（`secret-guard`） |
| `src/skills.ts` | 技能发现 + `skill` 工具 + 提示词摘要段落（渐进披露） |
| `src/mcp/transport.ts` | JSON-RPC 传输：stdio 与内存两种实现，同一套协议代码 |
| `src/mcp/client.ts` | MCP 客户端：initialize / tools.list / tools.call，含超时与 id 配对 |
| `src/mcp/sample-server.ts` | 教学用 MCP server（add / word_stats），离线可复现 |
| `src/mcp/bridge.ts` | 把 MCP 工具注册进 ToolRegistry，外部工具与本地工具同构 |
| `src/capabilities.ts` | 组合根：配置 → 注册表 → 插件/技能/MCP |
| `src/ext-demo.ts` | 5 个确定性场景，含两条失败路径 |
| `agent.config.json` | 组合文件（provider / plugins / skillsDirs / mcpServers） |
| `skills/sql-review/SKILL.md` | 技能示例（带 frontmatter） |

### 修改

| 文件 | 改了什么 | 为什么 |
|---|---|---|
| `src/prompt.ts` | `PromptContext` 增加 plugins / skills；新增 `skills` 段落（order 25） | 技能摘要要进提示词，正文不进去 |
| `src/config.ts` | 读 `agent.config.json`；provider 可配置；技能目录按配置文件位置解析 | 组合必须是数据 |
| `src/main.ts` | 改为"读配置 → 装配能力 → 交给循环"；新增 `capabilities` / `ext-demo`；provider 走适配器注册表 | 主程序不该知道有哪些能力 |

### 未改动

`src/loop.ts`、`src/session.ts`、`src/events.ts`、`src/pipeline.ts`、`src/tools.ts`、`src/policies.ts`、
`src/sandbox.ts`、`src/observation.ts`、`src/spill.ts`、`src/schema.ts`、`src/compactor.ts`、`src/context.ts`、
`src/persistence.ts`、`src/llm.ts`、`src/types.ts`、`src/demo.ts`。

**循环一行没改**，却多了 4 个工具（插件 1 + 技能 1 + MCP 2）。这是本章的核心证据。

### 本章踩到的坑

1. **TS 参数属性不可用**：`constructor(private readonly x: string)` 在 Node 的类型擦除模式下直接报
   `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`。所有类都改成了显式字段赋值。
2. **相对路径的基准**：技能目录写成相对路径时，基准是**配置文件所在目录**，不是进程 cwd；
   否则从别的目录启动就找不到技能（真实 DSH 的 config 解析也是相对配置文件的）。
3. **MCP 的 id 配对与超时**：没有超时，一个不响应的 server 会让整轮挂死；没有 id 配对，
   并发调用会串结果。

### 本章的取舍

- MCP 只做 tools（resources / prompts / 通知没做）。
- 内存传输用于教学与测试；stdio 传输是真实路径，但受限沙箱里会被 EPERM 挡住（代码给了人话提示）。
- 技能一次性扫描，不支持热加载；插件没有版本/依赖约束。
