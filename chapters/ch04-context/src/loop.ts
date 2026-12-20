/**
 * 第 4 章 · 循环（提示词组装 + 运行时上下文 + 压缩）
 *
 * DSH 对应：packages/core/agent-loop/src/agent.ts 的 `step()`
 *   - `this.loopCtx.systemPrompt.refreshContext(assembly, …)`：运行时上下文按次刷新
 *   - 系统提示词通过 `system/message` 进入历史
 *   - 压缩发生在 step 边界
 *
 * 第 4 章的三处改动，都发生在"请求前"这一段：
 *   1. 系统提示词改为**分段组装**（每轮组装一次，变了才写事件）；
 *   2. 运行时上下文**替换**上一条，而不是每步追加（否则时间戳会把历史撑爆）；
 *   3. 每个 step 结束后检查一次预算，超了就压缩（遮蔽旧节点 + 写一条摘要消息）。
 */

import type { LlmAdapter } from './llm.ts'
import type { SessionLog } from './session.ts'
import type { SessionEvent, SessionEventMap, SessionEventType, TurnEndReason } from './events.ts'
import type { ToolDefinition } from './tools.ts'
import type { ToolPipeline } from './pipeline.ts'
import type { SandboxMode } from './sandbox.ts'
import type { Observations } from './observation.ts'
import { PromptAssembler, type PromptContext } from './prompt.ts'
import { RuntimeContext } from './context.ts'
import { compactIfNeeded, type Summarizer } from './compactor.ts'

export interface CompactionConfig {
  maxChars: number
  keepTail: number
  summarize: Summarizer
  provider: string
  model: string
}

/**
 * 一轮运行的依赖（第 4 章新增四项，全是"上下文工程"的部件）：
 * - `prompt` + `promptContext`：每轮组装系统提示词（内容变了才落一条事件）；
 * - `runtime`：运行时上下文采样器（每步刷新、替换而非追加）；
 * - `compaction`：压缩配置；为 null 表示本轮不压缩（便于对比实验）。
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
  /** 供运行时上下文使用的"工作目录文件数" */
  filesCount?: () => number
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

  record('turn/start', { turn })

  // ① 分段组装系统提示词；只有内容变了才写事件（DSH 也是"变化才追加"）。
  const assembly = opts.prompt.assemble(opts.promptContext)
  if (session.systemText() !== assembly.text) record('system/message', { text: assembly.text })
  record('user/message', { text: opts.task, source: 'user' })

  let step = 0
  let stepOpen = false
  try {
    for (step = 1; step <= opts.maxSteps; step += 1) {
      record('step/start', { turn, step })
      stepOpen = true

      // ② 运行时上下文：有旧的节点就**替换**它，没有才追加。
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
      } else if (session.eventAt(previous)?.type === 'user/message' && session.eventAt(previous)?.data.text !== contextText) {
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

      for (const call of res.toolCalls) {
        record('tool/call', {
          turn,
          step,
          callId: call.id,
          name: call.name,
          args: JSON.stringify(call.args),
        })
        const outcome = await opts.pipeline.execute({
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
      record('step/end', { turn, step })
      stepOpen = false

      // ③ step 边界：超预算就压缩。压缩本身也会写事件（start/summary/checkpoint/end）。
      if (opts.compaction !== null) {
        await compactIfNeeded(session, opts.compaction)
      }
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
