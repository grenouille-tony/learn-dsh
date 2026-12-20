/**
 * 第 6 章 · 循环（有界并发 + 后台通知 + 子代理）
 *
 * DSH 对应：packages/core/agent-loop/src/agent.ts 的 `step()`（把整批调用交给 `ctx.tools.execute`）
 *          与 `inbox` 的"下一步输入"（后台任务完成通知就是从这里进来的）。
 *
 * 第 5 章的循环是 `for (const call of toolCalls) await ...`：一条一条来。
 * 这一章改成三件事：
 *   1. **分组并发**：连续的并发安全调用进同一组（组内最多 N 个），独占调用自成一组；
 *   2. **结果按调用顺序落账**：即使 B 比 A 先跑完，日志里 A 的结果仍在 B 前面；
 *   3. **每步开头收割通知**：后台任务/子代理结算后产生一条 `job-notice` 消息。
 */

import type { LlmAdapter } from './llm.ts'
import type { SessionLog } from './session.ts'
import type { SessionEvent, SessionEventMap, SessionEventType, TurnEndReason } from './events.ts'
import type { ToolDefinition } from './tools.ts'
import type { ToolPipeline } from './pipeline.ts'
import type { SandboxMode } from './sandbox.ts'
import type { Observations } from './observation.ts'
import type { PromptAssembler, PromptContext } from './prompt.ts'
import { RuntimeContext } from './context.ts'
import { compactIfNeeded, type Summarizer } from './compactor.ts'
import { planGroups, runGroups } from './concurrency.ts'

export interface CompactionConfig {
  maxChars: number
  keepTail: number
  summarize: Summarizer
  provider: string
  model: string
}

/**
 * 一轮运行的依赖（第 6 章新增两项）：
 * - `maxParallelToolCalls`：并行组的上限；未声明并发安全的调用永远独占；
 * - `drainNotices`：每步开头收割后台任务/子代理的通知——通知是**注入**，不是轮询。
 */
export interface LoopOptions {
  adapter: LlmAdapter
  tools: readonly ToolDefinition[]
  session: SessionLog
  pipeline: ToolPipeline
  sandbox: SandboxMode
  observations: Observations
  prompt: PromptAssembler
  promptContext: PromptContext
  runtime: RuntimeContext
  compaction: CompactionConfig | null
  cwd: string
  task: string
  maxSteps: number
  filesCount?: () => number
  /** 单个并行组的上限 */
  maxParallelToolCalls?: number
  /** 每步开头收割的通知（后台任务/子代理完成） */
  drainNotices?: () => string[]
}

export interface TurnResult {
  turn: number
  answer: string
  steps: number
  ended: TurnEndReason
}

export async function runTurn(opts: LoopOptions): Promise<TurnResult> {
  const { session } = opts
  const record = <T extends SessionEventType>(type: T, data: SessionEventMap[T]): SessionEvent<T> =>
    session.append(type, data)

  const turn = session.nextTurn()
  const specs = opts.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }))
  const limit = opts.maxParallelToolCalls ?? 4

  record('turn/start', { turn })
  const assembly = opts.prompt.assemble(opts.promptContext)
  if (session.systemText() !== assembly.text) record('system/message', { text: assembly.text })
  record('user/message', { text: opts.task, source: 'user' })

  let step = 0
  let stepOpen = false
  try {
    for (step = 1; step <= opts.maxSteps; step += 1) {
      record('step/start', { turn, step })
      stepOpen = true

      // ① 收割通知：后台任务结算后，下一条用户可见消息就是它。
      for (const text of opts.drainNotices?.() ?? []) {
        record('user/message', { text, source: 'job-notice' })
      }

      // ② 运行时上下文（同第 4 章：替换而不是追加）。
      const contextText = opts.runtime.render({
        turn,
        step,
        cwd: opts.cwd,
        sandbox: opts.sandbox,
        files: opts.filesCount?.() ?? 0,
      })
      const previous = session.lastRuntimeContextNode()
      if (previous === undefined) {
        record('user/message', { text: contextText, source: 'runtime-context' })
      } else if (session.eventAt(previous)?.data.text !== contextText) {
        session.append(
          'user/message',
          { text: contextText, source: 'runtime-context' },
          { surfaceOp: { op: 'replace', startSeq: previous, endSeq: previous }, sourceEventSeqs: [previous] },
        )
      }

      const messages = session.deriveMessages()
      const res = await opts.adapter.call({ messages, tools: specs })
      record('assistant/message', { text: res.text, toolCalls: res.toolCalls })

      if (res.toolCalls.length === 0) {
        record('step/end', { turn, step })
        stepOpen = false
        const reason: TurnEndReason = { kind: 'completed' }
        record('turn/end', { turn, reason })
        return { turn, answer: res.text, steps: step, ended: reason }
      }

      // ③ 计算并发安全性与分组。这一步只是"排计划"，还没有任何调用开始执行。
      const safe = res.toolCalls.map((call) => {
        const tool = opts.tools.find((candidate) => candidate.name === call.name)
        return tool?.isConcurrencySafe?.(call.args) === true
      })
      const groups = planGroups(safe, limit)

      // ④ 逐组执行：组间串行、组内并发。
      //
      //    日志时机对齐 DSH（packages/core/tools/src/batch.ts 的 startCall / commitReady）：
      //    - `tool/call` 只在**这一组真正开始执行时**才写，而不是整批预先写；
      //    - 一组全部结束后，再按调用顺序写 `tool/result`（结果顺序 = 模型给出的顺序）。
      //    为什么不整批先写：如果进程在第一批跑完前崩溃，预写的调用会被恢复流程当成
      //    "已开始但结果未知"，而这些调用其实还没开始——语义就错了。
      for (const group of groups) {
        for (const index of group) {
          const call = res.toolCalls[index]
          if (call === undefined) throw new Error(`内部错误：缺少调用 ${index}`)
          record('tool/call', { turn, step, callId: call.id, name: call.name, args: JSON.stringify(call.args) })
        }

        const outcomes = await runGroups([group], res.toolCalls.length, async (index) => {
          const call = res.toolCalls[index]
          if (call === undefined) throw new Error(`内部错误：缺少调用 ${index}`)
          return await opts.pipeline.execute({
            call,
            tools: opts.tools,
            cwd: opts.cwd,
            sessionId: session.id,
            turn,
            step,
            run: (args, exec, signal) =>
              exec.tool.execute(args, {
                cwd: opts.cwd,
                mode: opts.sandbox,
                observations: opts.observations,
                signal,
              }),
          })
        })

        for (const index of group) {
          const call = res.toolCalls[index]
          const outcome = outcomes[index]
          if (call === undefined || outcome === undefined) continue
          record('tool/result', {
            turn,
            step,
            callId: call.id,
            name: call.name,
            content: outcome.content,
            isError: outcome.isError,
            ...(outcome.error === undefined ? {} : { error: outcome.error }),
          })
        }
      }

      record('step/end', { turn, step })
      stepOpen = false

      if (opts.compaction !== null) await compactIfNeeded(session, opts.compaction)
    }

    const reason: TurnEndReason = { kind: 'aborted', reason: 'max-steps' }
    record('turn/end', { turn, reason })
    return { turn, answer: '', steps: opts.maxSteps, ended: reason }
  } catch (error) {
    if (stepOpen) record('step/end', { turn, step })
    const message = error instanceof Error ? error.message : String(error)
    const reason: TurnEndReason = { kind: 'error', message }
    record('turn/end', { turn, reason })
    throw error
  }
}
