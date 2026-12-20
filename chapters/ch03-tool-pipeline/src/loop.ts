/**
 * 第 3 章 · 循环（把工具调用交给流水线）
 *
 * DSH 对应：packages/core/agent-loop/src/agent.ts 的 `step()` 里那句
 *   `await this.loopCtx.tools.execute({ calls, signal, agent, log, maxParallelToolCalls, toolSet })`
 *
 * 循环本身几乎没变：它仍然只做"请求模型 → 记 assistant → 执行工具 → 记结果"。
 * 变的是"执行工具"这一步——从直接调 `tool.execute()` 变成交给流水线，
 * 于是校验、策略、审批、超时、落盘全部发生在循环之外。**这就是"扩展点"的价值**：
 * 加一层约束，不需要改循环。
 */

import type { LlmAdapter } from './llm.ts'
import type { SessionLog } from './session.ts'
import type { SessionEvent, SessionEventMap, SessionEventType, TurnEndReason } from './events.ts'
import type { ToolDefinition } from './tools.ts'
import type { ToolPipeline } from './pipeline.ts'
import type { SandboxMode } from './sandbox.ts'
import type { Observations } from './observation.ts'

/**
 * 跑一轮所需的依赖与参数。
 *
 * 与第 2 章相比多了三样，都是"安全边界"需要的**运行时对象**，而不是循环自己该管的事：
 * 流水线（怎么执行）、沙箱模式（允许碰哪里）、观测登记（哪些文件被读过）。
 * 循环只是把它们传给流水线，不解释它们。
 */
export interface LoopOptions {
  /** 模型（"大脑"）；换厂商不改循环。 */
  adapter: LlmAdapter
  /** 能力清单，也是能力边界。 */
  tools: readonly ToolDefinition[]
  /** 唯一状态载体：循环只追加事件，历史从它投影。 */
  session: SessionLog
  /** 执行的唯一入口：校验、策略、审批、超时、结果改写都在里面。 */
  pipeline: ToolPipeline
  /** 本会话的沙箱模式；工具体执行时用它判断能不能写。 */
  sandbox: SandboxMode
  /** 观测登记（写前必读）：它属于"本会话运行时"，不随日志持久化。 */
  observations: Observations
  /** 角色与规矩；内容变化时才记一条 `system/message`。 */
  system: string
  /** 工作目录：路径基准 + 文件边界。 */
  cwd: string
  /** 这一轮的用户任务。 */
  task: string
  /** 步数硬上限：撞到它按 aborted 收尾，而不是假装完成。 */
  maxSteps: number
  /** 事件旁路（只观察不决策）。 */
  observe?: (event: SessionEvent) => void
}

/** 一轮的结果契约：`ended` 说明"为什么结束"，不是成败布尔值。 */
export interface TurnResult {
  turn: number
  answer: string
  steps: number
  ended: TurnEndReason
}

export async function runTurn(opts: LoopOptions): Promise<TurnResult> {
  const { session } = opts
  const record = <T extends SessionEventType>(type: T, data: SessionEventMap[T]): SessionEvent<T> => {
    const event = session.append(type, data)
    opts.observe?.(event)
    return event
  }

  const turn = session.nextTurn()
  const specs = opts.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }))

  record('turn/start', { turn })
  if (session.systemText() !== opts.system) record('system/message', { text: opts.system })
  record('user/message', { text: opts.task, source: 'user' })

  let step = 0
  let stepOpen = false
  try {
    for (step = 1; step <= opts.maxSteps; step += 1) {
      record('step/start', { turn, step })
      stepOpen = true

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

        // ★ 第 3 章的唯一改动点：从"直接执行"变成"过流水线"。
        //   `run` 只负责"把参数交给工具体"，至于外面套了什么（策略/审批/超时/落盘），循环不关心。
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
