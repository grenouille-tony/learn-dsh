# 第 1 章 · 最小 agent 循环

> 代码：[`chapters/ch01-min-loop/`](../chapters/ch01-min-loop/) ｜ 上一章：[00 · 怎么用这套笔记](00-这套笔记怎么用.md) ｜ 下一章：02 · 事件日志（待写）

## 这一章要回答的问题

一个"会自己看文件、会跑命令、会看报错再改"的 agent，**去掉所有框架之后**，最小是什么样？

答案是五样东西，缺一不可：

| 部件 | 干什么 | 一句话 |
|---|---|---|
| 词汇表 | `Message` / `ToolCall` / `ToolSpec` | 把"模型说的话"变成程序能处理的结构 |
| 适配器 | 我们的词汇 ↔ 某家 API 的格式 | 换模型时唯一需要动的地方 |
| 工具 | 声明（给模型看）+ 执行（真干活） | 工具的边界就是 agent 的能力边界 |
| 循环 | 请求 → 执行工具 → 把结果交回去 → 再请求 | 整个 agent 的主干，40 行 |
| 入口 | 配置、系统提示词、过程输出 | 决定它"是什么角色、在哪个目录干活" |

对应到 DSH：`packages/llm/llm`、`llm/llm-deepseek`、`core/tools`、`core/agent-loop`、`apps/cli`。

---

## 零、先讲清楚：一个 agent 最小需要什么

先别想框架。想象你雇了一个**只会聊天的实习生**：知识不少，但没有手、没有记忆、不会自己检查结果。
想让他真正干活，需要补四样东西：

| 缺什么 | 补什么 | 本章对应 |
|---|---|---|
| 听不懂"任务=要做的事" | 一套对话词汇（谁说了什么、要调什么工具） | `types.ts` |
| 没有大脑接口 | 能向模型提问、拿到回答 | `llm.ts` |
| 没有手 | 能读文件、跑命令 | `tools.ts` |
| 没有纪律 | 一个循环：问 → 做 → 把结果交回去 → 再问 | `loop.ts` |

这四样就是"最小 agent"的全部。第 1 章刻意不做别的：没有持久化、没有安全边界、没有上下文管理——
它们是后面几章的主题。

### 三个关键认识

1. **控制权在模型，不在程序**。程序不决定"下一步做什么"，它只是执行模型要求的工具、
   把结果交回去。程序能控制的是**边界**（步数上限、超时、权限），那是第 3 章的事。
2. **工具不是"函数库"**。一个工具要能被模型用，必须：有名字和描述、有参数 schema、结果要回喂。
   只写一个函数、不写声明，模型根本不知道它存在。
3. **循环不是 `while (true)`**。必须有停止条件：模型不再要工具（完成）、撞到步数上限（截断）、
   或抛异常（失败）。三种结局要分开处理——本章最后一节会讲。

### 常见误解

| 误解 | 为什么不对 |
|---|---|
| agent = 一段精心写的提示词 | 提示词只是"人设"；没有工具与循环，模型什么也做不了 |
| agent = 调一次模型 API | 没有多轮、没有工具结果回喂，那只是聊天 |
| 工具越多越强 | 每个工具都要占用提示词与模型注意力；边界清晰比数量重要 |

---

## 一、先看它跑起来是什么样

在 `chapters/ch01-min-loop/` 下运行：

```powershell
# 离线（不需要 API key）
node src/main.ts --mock "看一下这个项目是做什么的"

# 真实模型：key 放仓库根 .env（见 docs/00「配置 key」），scripts 已带 --env-file-if-exists
npm run start -- "看一下这个项目是做什么的，然后告诉我它用了哪些技术"
# 等价写法：node --env-file-if-exists=../../.env --env-file-if-exists=.env src/main.ts "…"
```

`node src/main.ts --mock "看一下这个项目是做什么的"`（离线，不调模型）的输出：

```text
[mock 模式] 不调用真实模型，使用脚本化响应
adapter: scripted
cwd    : <repo>\chapters\ch01-min-loop
tools  : read_file, run_cmd
task   : 看一下这个项目是做什么的

── step 1 ──
🤖 我先看看项目根目录的说明文件。
   → read_file {"path":"README.md"}
   ← [ok] # ch01 · 最小 agent 循环 一个能真正干活的 agent，最小需要什么？…

── step 2 ──
🤖 再看一眼 package.json 确认技术栈。
   → read_file {"path":"package.json"}
   ← [ok] { "name": "ch01-min-loop", "private": true, "type": "module", … }

── step 3 ──
🤖 （mock）这是离线演示：我读到了 README.md 和 package.json，确认这是一个最小 agent 循环的教学项目。

=== 最终答复（共 3 步）===
```

请注意 step 1：模型**同时**输出了文字（"我先看看…"）和一次工具调用。这不是装饰——
真实使用中，这段文字就是"过程可见性"，用户靠它判断 agent 有没有跑偏；DSH 的界面上你能看到的
"思考/工具卡片"就是把这些内容渲染出来。

---

## 二、逐层拆解

### 2.1 词汇表：为什么第一步先定类型

见 [`src/types.ts`](../chapters/ch01-min-loop/src/types.ts)。两个设计点值得单独说：

**① assistant 消息可以同时有 text 和 toolCalls。** 如果只允许"要么说话、要么调工具"，你就会丢掉模型
一部分意图，而且用户在等待时会看到一片空白。

**② 工具结果是一条独立的消息**（`role: 'tool'` + `toolCallId`），不是拼回 assistant 里。
原因很简单：模型下一轮需要区分"**谁**要求的事"和"**结果是什么**"。拼在一起后，模型很容易把
工具输出当成自己说过的话。DSH 把它做得更彻底——工具结果是一条独立的 `tool/result` 会话事件。

### 2.2 适配器：换模型的唯一入口

见 [`src/llm.ts`](../chapters/ch01-min-loop/src/llm.ts)。它只做翻译：

```ts
export interface LlmAdapter {
  readonly name: string
  call(req: LlmRequest): Promise<LlmResponse>
}
```

- 真实实现：`createDeepSeekAdapter()`，打 `POST {baseUrl}/chat/completions`；
- 脚本实现：`createScriptedAdapter()`，按顺序返回预设响应。

**为什么值得多写一层？** 因为你马上会遇到这些需求，而它们本来都和循环无关：
换厂商、加 retry、加流式、统计数据、离线复现 bug。DSH 里对应五个包——`packages/llm/llm-deepseek`、
`packages/llm/llm-pi-ai`、`packages/llm/llm-retry`、`packages/test-support/llm-replay`、
`packages/test-support/llm-mock-server`——它们全部挂在同一个 seam 上。

> 注意后两个在 `test-support/` 而不是 `llm/` 下：它们是测试基础设施，不随产品发布。
> 这个位置本身就是信息——"可复现"在 DSH 里是一等公民，但不算产品能力。

一个细节：OpenAI 协议**没有** `isError` 字段，所以 `toOpenAiMessages()` 用 `[工具执行失败]` 前缀把错误
带给模型。这不是优雅做法，恰恰说明"**自己定义一套词汇**"是有价值的：DSH 原生协议里 `isError` 是结构化的。

### 2.3 工具：声明 + 执行 + 边界

见 [`src/tools.ts`](../chapters/ch01-min-loop/src/tools.ts)。每个工具是三段：

```ts
{
  name: 'read_file',
  description: '…',            // ① 给模型看：它决定模型会不会用、怎么用
  parameters: { … },           // ② JSON Schema：模型据此产出参数
  async execute(args, ctx) {}  // ③ 真执行：这里才允许碰真实世界
}
```

三个已经实现、但常常被教程忽略的点：

- **路径边界**：`read_file` 用 `relative(cwd, abs)` 检查越界。这就是"沙箱"最原始的形态——
  第 3 章会把它变成策略（只读 / 工作区可写 / 完全放开），DSH 里叫 `sandboxPolicy`。
- **输出截断**：`read_file` 2 万字符、`run_cmd` 8 千字符。不截断，一次 `cat` 就能把上下文塞满。
  第 3 章会升级成"落盘 + 只回定位符"（DSH 的 `spill`）。
- **超时**：命令 60 秒强制 kill。没有超时的 agent，会卡在一个 `npm install` 上永远不动。

> 实测提示：在受限沙箱/编辑器内置终端里跑，`run_cmd` 会拿到 `spawn EPERM`。代码把它翻译成一句
> 人话返回给模型，而不是崩掉——这本身就是"错误也是一种结果"的示范。请在自己的终端里跑。

### 2.4 循环：只有五步

见 [`src/loop.ts`](../chapters/ch01-min-loop/src/loop.ts)。骨架就这么多：

```ts
for (let step = 1; step <= maxSteps; step++) {
  const res = await adapter.call({ system, messages, tools })   // ① 问模型
  messages.push({ role: 'assistant', text: res.text, toolCalls: res.toolCalls })  // ② 记账
  if (res.toolCalls.length === 0) return res.text               // ③ 没工具调用 = 结束
  for (const call of res.toolCalls) {                           // ④ 执行（串行）
    const outcome = await runTool(tool, call, ctx)
    messages.push({ role: 'tool', text: outcome.content, toolCallId: call.id, isError: outcome.isError })
  }
}                                                               // ⑤ 回到 ①
```

第 ② 步最容易漏：**你必须把 assistant 的工具调用意图也记进历史**，否则下一轮请求里只有工具结果、
没有"谁要求的"，模型会答非所问。

### 2.5 入口：系统提示词的三段

见 [`src/main.ts`](../chapters/ch01-min-loop/src/main.ts) 的 `buildSystemPrompt()`。它只说了三件事：

1. **你是谁**：本地文件系统上的 AI 助手；
2. **你在哪**：`cwd`（agent 的"自我认知"里最重要的一个事实）；
3. **你怎么工作**：先收集事实再下结论、连续调用、把失败当信息、最后用中文总结。

第 4 章会把它拆成"分段组装"（身份 / 环境 / 工具指南 / 技能 / 记忆），并且让不同的段可以分别被
替换、注入、测量——DSH 的 `core/system-prompt` 就是这个思路。

---

## 三、五个关键设计决策

| # | 决策 | 不做会怎样 | DSH 的做法 |
|---|---|---|---|
| 1 | 工具失败是**结果**，不是异常 | 一次 `ENOENT` 就把整个循环打死，模型连纠错机会都没有 | 工具流水线把失败变成带类型的 `ToolResult` |
| 2 | assistant **边说边做** | 用户看不到过程，也丢掉模型的部分意图 | text 与 tool call 同为内容块 |
| 3 | 工具**串行**执行 | 并发会带来结果顺序、取消传播、共享 cwd 状态等一堆问题 | 有并发上限 + 取消信号，且每个调用有独立作用域 |
| 4 | 工具结果**独立成消息** | 模型分不清"我说的"和"工具说的" | 独立 `tool/result` 事件 |
| 5 | `maxSteps` **硬上限** | 模型在两三个工具间来回空转，账单爆炸 | 步数/超时/重复调用提醒（`packages/guard/repeat-tool-reminder`、`packages/guard/timeout-policy`） |

第 3 条值得再说一句：**不是不能并发，而是先串行、把语义做对，再并发**。DSH 的 `ctx.tools.execute()`
接收"一整批调用 + 并发上限"；每个调用各有自己的 `exec.signal`（取消）和一个按调用计时的超时包装
（`packages/guard/timeout-policy`）。但"要不要人工批准"**不在**执行器里，它是另一个 seam
（`ctx.approval` 与 `approval/request` waterfall），由工具或策略在真正动手前主动去问。
先把执行和许可分开，你才知道并发时该保住什么。

---

## 四、一个必须建立的直觉：模型没有记忆

每一轮请求，我们都会把**完整历史**（system + 所有 user/assistant/tool 消息）重新发一遍。
所以：

- "对话记忆"是假的，**是每次重发的结果**；
- 成本随步数**线性增长**（第 10 步的请求里包含前 9 步的全部工具输出）；
- 一次读 100KB 文件，后面每一轮都要为它付钱。

这就是为什么第 3 章要做"大输出落盘"、第 4 章要做"压缩"。**先感受到痛，再学解法**，比先学解法有效得多。
本章可以自己验证：在 `loop.ts` 里打印每轮 `messages.length` 和粗估字符数，跑一个多步任务看曲线。

---

## 五、与 DSH 的差距（也就是后面几章的地图）

| 这里的实现 | DSH 里对应 | 差在哪 | 章节 |
|---|---|---|---|
| `messages` 内存数组 | 只追加的 `SessionEvent` 日志 | 进程退出就全丢；不能恢复、回放、fork、给 UI 渲染 | 02 |
| 直接调用 `tool.execute()` | `tools/pre-execute → execute → post-execute → result` 四段流水线 | 没有策略门禁、审批、指标、结果变换 | 03 |
| `truncate()` | `spill` 落盘 + 定位符 | 截断=丢信息，落盘=可回查 | 03 |
| 相对路径检查 | `sandboxPolicy` + `ConfinedArgv` + Windows ACL | 只有"目录内/外"，没有读/写/执行分级 | 03 |
| 硬编码 prompt | 分段组装 + 运行时上下文注入 | 无法按会话/按 preset 变化 | 04 |
| 没有压缩 | `compaction-basic` + 工具结果剪枝 + 图片外移 | 长任务会爆上下文 | 04 |
| `defaultTools` 常量 | 作用域化注册表 + 条件工具 + MCP | 加工具要改源码 | 05 |
| 串行 | 后台 `jobs` + `subagent` + `workflow` | 大任务无法并行 | 06 |
| `console.log` | 事件流 → 投影 → UI | 没有产品形态 | 07 |

---

## 六、练习（做完再进第 2 章）

1. **加一个工具**：`list_dir`（列目录，输出前 200 项）。要求：参数 schema 写清楚，越界路径要拒绝。
   验收：问"这个目录里有哪些文件"，模型能自己调它而不是猜。
2. **把它改坏**：删掉 `messages.push({ role: 'assistant', … })` 这一行，跑一个需要两步的任务，观察模型
   的反应。**记下它的表现**——这就是"为什么日志必须记录模型可见的一切"的亲身证据。
3. **算成本**：在每轮请求前打印历史字符数，跑一个"读 3 个文件再总结"的任务，画出增长曲线。

---

## 七、参考

- DSH 文档：`docs/subsystems/core.zh.md`（`agent` / `agent-loop` 契约）、`docs/subsystems/tools.zh.md`、
  `docs/subsystems/llm-streaming.zh.md`、`docs/architecture.zh.md`（"轮次流程"一节）
- DSH 源码：`packages/core/agent-loop/README.zh.md` → `src/index.ts`；`packages/core/tools/src/index.ts`
- 跑通后再读 DSH 的 `agent-loop`，重点看两个我们**没有**的东西：`turn` 与 `step` 的两层结构，
  以及"**失败步骤要补一条缺失的 tool/result**"——不为别的，只为日志完整。

---

## 八、对照记录（源码 v0.2.2-rc.5）

本章初稿有 5 处与源码不符，已按 DSH 源码检出（`v0.2.2-rc.5`）修正。
记在这里，因为它说明"凭印象读源码"有多不可靠：

| # | 初稿说法 | 源码实际 | 依据 |
|---|---|---|---|
| 1 | 工具包写成 tool/tool-fs、tool/tool-pwsh | `packages/fs/tool-fs`、`packages/shell/tool-pwsh`——按**职责**分组，没有 `tool/` 这个组 | `packages/` 目录结构 |
| 2 | 设置服务写成 core/settings | `packages/settings/settings` | 同上 |
| 3 | 把 llm-replay / llm-mock-server 归到 `packages/llm/` | 实际在 `packages/test-support/`——是测试基础设施，不随产品发布 | 同上 |
| 4 | "再问一轮"的判断是"有没有 toolCalls" | 判断的是这批工具执行后**是否结案**（见下） | `packages/core/agent-loop/src/agent.ts` 的 `step()` |
| 5 | 把"审批"说成工具流水线的一个通用环节 | 审批是独立 seam：`ctx.approval` + `approval/request` waterfall，由工具/策略在动手前主动请求；执行器只负责执行 | `packages/interaction/user-approval` |

第 4 条尤其值得注意。`step()` 只有三个出口：

- 没有工具调用 → `{ kind: 'completed' }`
- 撞到 max-tokens → `{ kind: 'max-tokens' }`
- 有工具调用 → `result.concluded ? { kind: 'completed' } : null`

也就是说"结不结案"由**工具批次**决定（`ToolBatchResult.concluded`，来自每个结果的
`concludesTurn === true`），而不是"模型有没有调工具"。这样某个工具就能在一次调用后直接关闭这一轮，
而不是被迫再问模型一次。

前 3 条路径错误现在由 `node scripts/verify-citations.mjs` 自动拦截。

---

下一章：[02 · 事件日志与真相](02-事件日志与真相.md)——这一章会把 `messages` 数组换掉，
换来的是恢复、回放、fork 和 UI 的地基。
