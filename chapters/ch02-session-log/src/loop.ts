/**
 * 第 2 章 · 事件驱动的循环
 *
 * DSH 对应：packages/core/agent-loop/src/agent.ts 的 `turn()` / `step()`
 *
 * 两次运行之间的差别，全在这个文件里：
 *   第 1 章：`messages` 数组是状态，循环自己往里 push；
 *   第 2 章：**日志是唯一状态**，循环只负责"追加事件"，历史每次现算。
 *
 * 换来四件事：进程被杀后能恢复；日志能重放；界面/审计只看事件；"模型看到了什么"可断言。
 *
 * 一轮（turn）的边界：从 `turn/start` 到 `turn/end`。
 * 一步（step）的边界：一次模型请求 + 它要求的工具调用，对应 `step/start` / `step/end`。
 * 一轮可以有零到多步；"这一步跑完是否还欠一次请求"决定要不要继续下一步。
 */

import type { LlmAdapter } from './llm.ts'
import type { SessionLog } from './session.ts'
import type { SessionEvent, SessionEventMap, SessionEventType, TurnEndReason } from './events.ts'
import { runTool, toSpecs, type ToolContext, type ToolDefinition } from './tools.ts'

/**
 * 跑一轮所需的全部外部依赖与参数（一轮运行的输入契约）。
 *
 * 循环不拥有任何能力：模型、工具、会话、提示词全是传进来的。
 * 它只做编排与记账——这也是后面加能力时不需要改这个文件的原因。
 */
export interface LoopOptions {
  /** 模型（"大脑"）。换厂商 = 换适配器，循环不变。 */
  adapter: LlmAdapter
  /** 能力清单，也是 agent 的能力边界。 */
  tools: readonly ToolDefinition[]
  /**
   * 这一轮挂在哪份会话日志上。它是**唯一状态载体**：
   * 循环不维护 messages 数组，每步都从会话里投影出历史。
   */
  session: SessionLog
  /** 角色与规矩（你是谁、在哪、失败怎么办）。内容变化时才追加 `system/message`。 */
  system: string
  /** 工作目录：相对路径基准 + 文件工具访问边界。 */
  cwd: string
  /** 这一轮要完成的用户任务，会作为一条 `user/message` 进入日志。 */
  task: string
  /** 步数硬上限：成本与死循环保险。撞到它时这一轮以 `aborted` 结束，而不是 `completed`。 */
  maxSteps: number
  /**
   * 事件旁路（可选）：每追加一条事件就回调一次。
   * 终端打印、UI、指标都挂这里；它**只观察不参与决策**，不传它行为完全一样。
   */
  observe?: (event: SessionEvent) => void
}

/**
 * 一轮运行的结果契约。
 *
 * 注意 `ended` 是"为什么结束"，不是"成功/失败"布尔值：
 * 模型正常答复、撞上限、出错、被取消，都是不同的业务结局，调用方要分别处理。
 */
export interface TurnResult {
  /** 轮次编号（会话内递增）。日志里所有事件都带着它，便于按轮检索。 */
  turn: number
  /** 模型的最终答复；被步数截断或出错时为空。 */
  answer: string
  /** 实际走了几步（成本指标 + 排查线索）。 */
  steps: number
  /** 结束原因。`interrupted` 只会由恢复流程写入，活的循环不会产出它。 */
  ended: TurnEndReason
}

export async function runTurn(opts: LoopOptions): Promise<TurnResult> {
  const { session } = opts

  /** 统一的"写日志 + 通知观察者"入口：保证任何事件都不会只落一半。 */
  const record = <T extends SessionEventType>(type: T, data: SessionEventMap[T]): SessionEvent<T> => {
    const event = session.append(type, data)
    opts.observe?.(event)
    return event
  }

  const turn = session.nextTurn()
  const ctx: ToolContext = { cwd: opts.cwd }
  const specs = toSpecs(opts.tools)

  record('turn/start', { turn })
  // 系统提示词也是模型可见输入，所以它必须是事件；内容没变就不重复记。
  if (session.systemText() !== opts.system) record('system/message', { text: opts.system })
  record('user/message', { text: opts.task, source: 'user' })

  // stepOpen 用于异常路径：出错时要先把已开的 step 关掉，日志才不会停在半路。
  let step = 0
  let stepOpen = false
  try {
    for (step = 1; step <= opts.maxSteps; step += 1) {
      record('step/start', { turn, step })
      stepOpen = true

      // ★ 核心差异：不维护 messages 数组，每步从日志重新投影。
      //   看起来"多绕一道"，但历史因此永远与日志一致——恢复、回放、fork 都靠这一点。
      const messages = session.deriveMessages()
      const res = await opts.adapter.call({ messages, tools: specs })
      record('assistant/message', { text: res.text, toolCalls: res.toolCalls })

      // 没有工具调用 = 模型给出了最终答复 = 这一轮正常结束。
      if (res.toolCalls.length === 0) {
        record('step/end', { turn, step })
        stepOpen = false
        const reason: TurnEndReason = { kind: 'completed' }
        record('turn/end', { turn, reason })
        return { turn, answer: res.text, steps: step, ended: reason }
      }

      for (const call of res.toolCalls) {
        // 先记"开始执行"：崩溃恢复靠它区分"还没跑"（可安全重试）与"跑了但没结果"（结果未知）。
        record('tool/call', {
          turn,
          step,
          callId: call.id,
          name: call.name,
          args: JSON.stringify(call.args),
        })
        const outcome = await runTool(opts.tools, call, ctx)
        record('tool/result', {
          turn,
          step,
          callId: call.id,
          name: call.name,
          content: outcome.content,
          isError: outcome.isError,
        })
      }
      record('step/end', { turn, step })
      stepOpen = false
    }

    // 撞到步数上限：关掉这一轮并写明原因，方便事后审计"它为什么停"。
    const reason: TurnEndReason = { kind: 'aborted', reason: 'max-steps' }
    record('turn/end', { turn, reason })
    return { turn, answer: '', steps: opts.maxSteps, ended: reason }
  } catch (error) {
    // 走到这里的只有"模型请求失败"这类循环级错误：工具失败在 runTool 里已经变成结果。
    // DSH 在同类路径上还会补回本 step 欠下的工具结果（因为它的工具可以并发/后台跑）；
    // 我们串行且工具不抛异常，所以欠账为空。
    if (stepOpen) record('step/end', { turn, step })
    const message = error instanceof Error ? error.message : String(error)
    const reason: TurnEndReason = { kind: 'error', message }
    record('turn/end', { turn, reason })
    throw error
  }
}
