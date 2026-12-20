# ch04 · 上下文工程与压缩

第 2 章的日志只能追加，所以历史只会越来越长。这一章给日志补上 **surface**（`replace` 遮蔽），
换来三件事：分段组装的系统提示词、每步刷新的运行时上下文、以及真正可用的**压缩**。

> 详细讲解见 [`docs/04-上下文工程与压缩.md`](../../docs/04-上下文工程与压缩.md)。

## 跑起来

```powershell
# 1) 看提示词怎么被分段组装
node src/main.ts prompt

# 2) 连续读 4 份资料撑爆预算，触发压缩（离线）
node src/main.ts run --mock

# 3) 看 surface：哪些节点被遮蔽、压缩了几次
node src/main.ts inspect <会话id>

# 4) 从日志重放压缩后的历史（不调模型）
node src/main.ts replay <会话id>

# 5) 恢复：压缩结果已经在日志里，恢复后模型看到的就是压缩后的历史
node src/main.ts resume <会话id> --mock
```

预算开关：`--max-context=4000`、`--keep-tail=4`、`--no-compact`。

## 文件地图

| 文件 | 职责 | DSH 对应的包（本版本源码中确有） |
|---|---|---|
| `src/prompt.ts` | 分段提示词：`name` / `order` / 组装 / 重名报错 | `packages/core/system-prompt` |
| `src/context.ts` | 运行时上下文：时间、目录、文件数；每步替换 | `packages/context/time-context` |
| `src/compactor.ts` | 压缩：四段事件 + 切点边界 + 摘要器 | `packages/compaction/compaction-basic`、`packages/compaction/compaction` |
| `src/events.ts` | 新增 `surfaceOp`、`sourceEventSeqs`、`compaction/*` | `packages/core/session/src/types.ts` |
| `src/session.ts` | surface 节点序列；`replace` **插在被遮蔽的位置** | `packages/core/session/src/surface.ts` |
| `src/loop.ts` | 组装提示词 → 刷新上下文 → 跑 step → 超预算压缩 | `packages/core/agent-loop` |
| `src/config.ts` | 新增 `maxContextChars` / `keepTail` / `compact` | `packages/settings/settings` |
| `src/main.ts` | 新增 `prompt` 子命令与预算开关；事件统一走 sink | `apps/cli` 的一角 |

## 验收清单

- [ ] `prompt` 输出的段落顺序与字符数稳定可复现；改一个段落的 `order`，拼接顺序跟着变。
- [ ] `run --mock` 里只出现**一次**压缩（4 份资料 ≈ 4.4k 字符 vs 阈值 4000）。
- [ ] `inspect` 里能看到被遮蔽的节点标了"已被遮蔽"，且 `compaction/start → summary → checkpoint → end` 顺序正确。
- [ ] `replay` 显示 `36 条事件 / 8 个 surface 节点 → 8 条模型消息`：事件数远多于消息数。
- [ ] `resume` 后模型收到的历史里仍有那条压缩摘要（压缩是持久事实，不是运行时小技巧）。
- [ ] 把 `--keep-tail=1` 再跑一次，确认它不会把 `tool/result` 留在历史开头（否则厂商会拒绝请求）。

## 本章刻意没做的事

| 缺什么 | 会造成什么问题 | 哪一章补 |
|---|---|---|
| 真实 tokenizer | 按字符估算，对中文/代码都不准 | 不实现（DSH 用固定估算器） |
| 真实 LLM 摘要 | mock 下用模板摘要；真实模型下才走模型 | 已实现（非 mock 时） |
| 手动压缩命令 | 只能等预算触发 | 不实现（DSH 有 `command-compact`） |
| 工具结果剪枝 / 图片外移 | 只做整段摘要，没做"只替换某条工具结果" | 不实现（DSH 有 `compaction-tool-result-pruner`） |
| 前缀缓存 | 系统提示词每轮重写会破坏缓存 | 见差距表 |

## 和 DSH 的对照

- **surface 节点顺序**：`replace` 的节点插在被遮蔽区间的位置，不是接到末尾。
  这一点错了，摘要会跑到历史最后面，模型看到的时间顺序就乱了。
- **压缩的契约**：`compaction/start`（拿锁）→ `compaction/summary`（摘要 + 范围 + 影子价格）→
  **紧邻**一条带 `replace` 的 `user/message`（`source: compact-checkpoint`）→ `compaction/end`。
- **切点安全**：不能让保留下来的第一条是 `tool/result`（孤立结果会被协议拒绝）。
- **摘要也是模型可见输入**：所以它必须在日志里（我们就是一条 `user/message`）。
- **观测/运行时上下文不进摘要**：它们只是快照，不是事实。
