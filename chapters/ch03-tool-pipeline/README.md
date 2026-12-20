# ch03 · 工具流水线与安全边界

第 2 章的 `runTool` 只有"执行"：模型说什么就做什么。这一章加的是"**该不该执行**"——
校验、沙箱、审批、超时、落盘，全部挂在流水线的扩展点上，循环一行都不用改。

> 详细讲解见 [`docs/03-工具流水线与安全边界.md`](../../docs/03-工具流水线与安全边界.md)。

## 跑起来

```powershell
# 不调用模型，逐个触发每道关卡（推荐先看这个）
node src/main.ts demo

# 真实走一遍循环（离线）：写 → 被拒 → 读 → 再写 → 成功
node src/main.ts run --mock --verbose

# 看看被拒绝的调用在日志里留下了什么
node src/main.ts inspect <会话id>
```

真实模型：`$env:DEEPSEEK_API_KEY="sk-..."` 后去掉 `--mock`。

常用开关：`--read-only`（fail-safe 沙箱）、`--approve`（自动批准）、`--timeout=300`、`--spill=1000`。

## 文件地图

| 文件 | 职责 | DSH 对应的包（本版本源码中确有） |
|---|---|---|
| `src/pipeline.ts` | 四段流水线：校验 → pre-execute → execute → post-execute → result | `packages/core/tools` |
| `src/policies.ts` | 沙箱、危险命令、审批、大输出落盘四个策略 | `packages/sandbox/sandbox-policy`、`packages/guard/timeout-policy`、`packages/spill/spill-policy` |
| `src/schema.ts` | JSON Schema 子集校验（`INVALID_ARGS`） | `packages/core/tools/src/schema.ts` |
| `src/sandbox.ts` | 路径边界与 `read-only` / `workspace-write` / `danger-full-access` | `packages/sandbox/sandbox-policy` |
| `src/observation.ts` | 写前必读、读过再过期（`FS_NOT_OBSERVED` / `FS_STALE_VERSION`） | `packages/fs/fs-observation-policy` |
| `src/spill.ts` | 大输出落盘，返回 `locator` / `bytes` / `hint` | `packages/spill/spill` |
| `src/tools.ts` | read_file / write_file / run_cmd，失败带错误码 | `packages/fs/tool-fs`、`packages/shell/tool-pwsh` |
| `src/loop.ts` | 循环：工具调用从"直接执行"改为"过流水线" | `packages/core/agent-loop` |
| `src/demo.ts` | 10 个确定性场景，逐条验证关卡 | （测试思路来自 `packages/core/tools/tests`） |

## 验收清单

- [ ] `demo` 10 行全是 ✓。
- [ ] `run --mock --verbose` 里能看到 `pre-execute → post-execute → result` 三行阶段，以及
      `FS_NOT_OBSERVED → ENOENT → ok` 的修复过程。
- [ ] `run --mock --read-only` 时第一次写入直接被沙箱拒绝（`DENIED_BY_POLICY`），连观测门禁都轮不到。
- [ ] `inspect` 里每条被拒调用都留下了 `tool/result`，并带 `error.code`。
- [ ] 手动改一下 `workspace/notes.md` 的 mtime 再让 agent 写，能触发 `FS_STALE_VERSION`。
- [ ] 说得出：为什么 `ask` 在没有审批通道时必须**拒绝**，而不是默认放行？

## 本章刻意没做的事

| 缺什么 | 会造成什么问题 | 哪一章补 |
|---|---|---|
| 并发执行 + 并发上限 | 多个工具只能串行，慢调用拖住整轮 | 第 6 章 |
| 真正的取消（用户按停止） | 只有超时能中断，人不能随时喊停 | 第 6 章 |
| 工具输出 schema 校验 | 只校验了输入，输出坏了没人管 | 不实现（见差距表） |
| 文件系统 `fs/*` 事件 seam | 观测门禁写在工具里，不能独立替换 | 第 5 章 |
| 上下文压缩 | 落盘只解决"单次输出"，不解决"历史太长" | 第 4 章 |

## 和 DSH 的对照

- DSH 的顺序是 `tool/call 事件 → pre-execute → 单调 guard →（ask → ctx.approval）→ execute → 工具体
  （内部 fs/write-intent）→ post-execute → finalize → tools/result → tool/result 事件`，
  我们照抄了主干，省略了 `finalizeContent` 与 output schema 校验。
- **guard 是单调的**：它只能拒绝、不能放行，所以监听器顺序不会把一次拒绝翻回许可（`packages/core/tools/src/contracts.ts`）。
- **审批是独立 seam**（`ctx.approval` + `approval/request`），执行器只问不判；三个失败码分别是
  `APPROVAL_REJECTED` / `APPROVAL_CANCELLED` / `APPROVAL_UNAVAILABLE`，没有应答者就 fail-closed。
- **观测是运行时状态**：DSH 的观测不随会话持久化，恢复后必须重新读（`packages/fs/fs-observation-policy/README.md`）。
- **沙箱默认 fail-safe**：DSH 的默认模式是 `read-only`，要写必须显式 `workspace-write`。
  本项目为了教学默认 `workspace-write`（写在 `CHANGELOG.md` 里），用 `--read-only` 可以看 fail-safe 行为。
