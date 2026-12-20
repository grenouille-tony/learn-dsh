/**
 * 第 1 章 · agent 循环
 *
 * DSH 对应：packages/core/agent-loop（文档 docs/subsystems/core.zh.md）
 *
 * 这个文件是全书的主干。它只做一件事，反复做：
 *   问模型 → 模型要用工具就执行 → 把结果交回去 → 直到模型不再要工具。
 *
 * 循环本身**不拥有**任何能力：模型是传进来的（adapter）、工具是传进来的（tools）、
 * 工作目录与任务是传进来的（cwd / task）。它只负责编排顺序与记账。
 * 这也是后面所有章节能不断加能力、却不改这个文件的原因。
 *
 * 三种结局，调用方必须区分：
 *   1. 正常完成（返回 answer，且没有 stopped）；
 *   2. 撞到步数上限（返回 stopped: 'max-steps'，answer 为空）；
 *   3. 过程中的异常（例如模型请求失败）直接抛出，不放进返回值——失败不该被当成结果。
 */

import type { LlmAdapter } from './llm.ts'
import { runTool, toSpecs, type ToolContext, type ToolDefinition } from './tools.ts'
import type { Message, ToolCall } from './types.ts'

/**
 * 循环过程中对外播报的"过程事件"。
 *
 * 它不是持久记录（持久化是第 2 章的事），而是给**运行中的观察者**看的：
 * 终端打印、界面渲染、测试断言都订阅它。事件只描述"发生了什么"，不参与决策。
 */
export type LoopEvent =
  /** 第 step 步开始：即将请求模型 */
  | { kind: 'step-start'; step: number }
  /** 模型这一轮说了什么、要求了哪些工具 */
  | { kind: 'assistant'; step: number; text: string; toolCalls: readonly ToolCall[] }
  /** 即将执行某个工具调用 */
  | { kind: 'tool-call'; step: number; call: ToolCall }
  /** 某个工具执行完了（成功或失败都算结果） */
  | { kind: 'tool-result'; step: number; call: ToolCall; content: string; isError: boolean }
  /** 正常结束：模型给出了最终答复 */
  | { kind: 'done'; step: number; answer: string }
  /** 非正常结束：撞到步数上限，循环被截断 */
  | { kind: 'stopped'; reason: 'max-steps'; steps: number }

/**
 * 跑一次循环所需的**全部外部依赖与参数**（一次 agent 运行的输入契约）。
 *
 * 把这些放在一个对象里传，而不是十个位置参数，有三个实际好处：
 * 调用方能一眼看全"这次运行依赖什么"；新增参数不会破坏既有调用；测试可以只替换其中一项。
 */
export interface LoopOptions {
  /** 模型（"大脑"）。换厂商 = 换一个适配器，循环一行不用改。 */
  adapter: LlmAdapter
  /** 能力清单。它既是"模型能做什么"，也是"agent 的能力边界"。 */
  tools: readonly ToolDefinition[]
  /** 角色与规矩：你是谁、在哪个目录、能用哪些工具、失败怎么办。第 4 章会把它拆成"分段组装"。 */
  system: string
  /** 工作目录。既是相对路径的基准，也是文件工具的访问边界（agent 的"我在哪"）。 */
  cwd: string
  /** 这一次要完成的用户任务——循环的起点，会被作为第一条 user 消息。 */
  task: string
  /**
   * 步数硬上限：成本与"死循环"的保险丝。
   * 撞到它时循环会停，但这不代表任务完成——调用方要按"被截断"处理（见 LoopResult.stopped）。
   */
  maxSteps: number
  /**
   * 过程事件的订阅口（可选）。终端打印、UI、测试都挂在这里。
   * 它**只观察、不参与决策**：不传它，循环行为完全一样，只是你看不到过程。
   */
  onEvent?: (event: LoopEvent) => void
}

/**
 * 一次循环运行的**结果契约**（调用方据此展示、审计或继续追问）。
 *
 * 注意这里没有 `error` 字段：失败通过抛异常表达。返回值只描述"跑完了，结果是什么"。
 */
export interface LoopResult {
  /** 模型的最终答复（最后一条没有要求工具的消息）。被步数截断时为空字符串。 */
  answer: string
  /**
   * 这次运行结束时的完整对话（含所有工具结果）。
   * 调用方可以拿它做审计或接着追问；第 2 章起它会被事件日志取代——日志才是真相。
   */
  messages: Message[]
  /** 实际走了多少步（一步 = 一次模型请求 + 它要求的工具调用）。既是成本指标，也是排查线索。 */
  steps: number
  /**
   * 只有"被步数上限截断"时才存在，值为 'max-steps'。
   * 它表示"没干完，但不是失败"——这正是调用方最容易搞错的地方。
   */
  stopped?: 'max-steps'
}

export async function runAgentLoop(opts: LoopOptions): Promise<LoopResult> {
  const emit = (event: LoopEvent): void => {
    opts.onEvent?.(event)
  }
  const ctx: ToolContext = { cwd: opts.cwd }
  const messages: Message[] = [{ role: 'user', text: opts.task }]
  const specs = toSpecs(opts.tools)

  for (let step = 1; step <= opts.maxSteps; step += 1) {
    emit({ kind: 'step-start', step })

    // ① 请求模型。注意传进去的是"到目前为止的完整对话 + 工具清单"。
    //    模型没有记忆，它的"记忆"就是每次重新喂进去的这段历史。
    const res = await opts.adapter.call({ system: opts.system, messages, tools: specs })
    emit({ kind: 'assistant', step, text: res.text, toolCalls: res.toolCalls })

    // ② 先把 assistant 这一轮记下来（包含它的工具调用意图）。
    //    如果漏了这一步，下一轮请求里就只剩 tool 结果、没有"谁要求的"，模型会困惑。
    messages.push({
      role: 'assistant',
      text: res.text,
      toolCalls: res.toolCalls.length > 0 ? res.toolCalls : undefined,
    })

    // ③ 没有工具调用 = 这一轮是最终答复 = 循环结束。
    if (res.toolCalls.length === 0) {
      emit({ kind: 'done', step, answer: res.text })
      return { answer: res.text, messages, steps: step }
    }

    // ④ 执行工具。注意是串行 for 循环：本章刻意不并发，
    //    因为"并发执行工具"会引入结果顺序、取消传播、共享 cwd 状态等一堆问题——第 6 章再说。
    for (const call of res.toolCalls) {
      emit({ kind: 'tool-call', step, call })
      const outcome = await runTool(opts.tools, call, ctx)
      emit({ kind: 'tool-result', step, call, content: outcome.content, isError: outcome.isError })
      messages.push({
        role: 'tool',
        text: outcome.content,
        toolCallId: call.id,
        isError: outcome.isError,
      })
    }
    // ⑤ 回到循环开头：带着工具结果再问模型一次。
  }

  // 走完 for 还没返回 = 步数用尽。给出"被截断"的结果，而不是假装完成。
  emit({ kind: 'stopped', reason: 'max-steps', steps: opts.maxSteps })
  return { answer: '', messages, steps: opts.maxSteps, stopped: 'max-steps' }
}
