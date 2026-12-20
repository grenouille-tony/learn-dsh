/**
 * 第 2 章 · 会话日志
 *
 * DSH 对应：packages/core/session（`Session.append` / `snapshotEvents` / `deriveMessages`）
 *          以及 packages/core/session/src/repair.ts（崩溃恢复的合成事件）
 *
 * 这个文件只做四件事：
 *   1. 追加事件（唯一写入口）；
 *   2. 从事件投影出模型历史（`deriveMessages`）；
 *   3. 判断"日志尾部是否停在半路"（`openTail`）；
 *   4. 补合成事件把尾部关掉（`repair`）。
 *
 * 为什么"投影"必须是纯函数：同一份日志，无论实时、恢复、回放还是 fork，都必须得到同一段历史。
 * DSH 用属性测试守住这条（packages/core/session/tests/properties.spec.ts）。
 */

import type { Message, ToolCall } from './types.ts'
import type { SessionEvent, SessionEventMap, SessionEventType } from './events.ts'

/** 一条"已发出但还没拿到结果"的工具调用。 */
export interface PendingCall {
  callId: string
  name: string
  turn: number
  step: number
  /** 是否已经记录过 `tool/call`（决定恢复时告诉模型"结果未知"还是"还没开始"） */
  started: boolean
}

/** 日志尾部的未闭合状态。`null` 表示日志是"闭合"的。 */
export interface OpenTail {
  turn: number
  /** 未闭合的 step；turn 打开但还没开 step 时为 null */
  step: number | null
  pending: PendingCall[]
}

/**
 * 合成结果的模型可见措辞。DSH 的原文在 packages/core/session/src/repair.ts，
 * 核心意思是：结果未知时不要盲目重试，先判断副作用。
 */
const CLOSER_TEXT: Record<'started' | 'notStarted', string> = {
  started:
    '这次工具调用已记录为开始，但没有记录到结果，执行结果未知。请按工具的语义判断：' +
    '只读或幂等的操作可以重试；可能产生副作用的，先核实外部状态或询问用户，不要盲目重试。',
  notStarted: '这次工具调用在记录到开始之前就中断了，结果不存在。如果仍然需要，请重试。',
}

/**
 * 一个会话 = 一份只追加的事件日志 + 一个按需重建的内存视图。
 *
 * 生命周期：由调用方创建（新会话或从磁盘加载），活到进程结束；
 * **持久化不在这里**——`attachSink` 把"每条事件立刻落盘"注入进来，
 * 这样日志对象本身不依赖文件系统，测试可以直接在内存里跑。
 *
 * 谁能改它：只有 `append`（以及基于它的 `repair`）。没有 update/delete 方法，
 * 因为"改写历史"只能靠追加带替换语义的事件（第 4 章的 surface）。
 */
export class SessionLog {
  readonly id: string
  private readonly log: SessionEvent[] = []
  /** 写穿回调：每次追加后立刻落盘（由 persistence 注入）。 */
  private writeThrough?: (event: SessionEvent) => void

  constructor(id: string, seed: readonly SessionEvent[] = []) {
    this.id = id
    this.log.push(...seed)
  }

  static create(id: string): SessionLog {
    return new SessionLog(id)
  }

  /** 绑定落盘回调。放在构造之后，是为了让 `SessionLog` 不依赖文件系统。 */
  attachSink(sink: (event: SessionEvent) => void): void {
    this.writeThrough = sink
  }

  /**
   * 原始事件的只读视图。给 inspect / replay / 持久化这类"要全部事实"的消费者用；
   * 想要"模型看到的历史"，用 deriveMessages()，两者不要混用。
   */
  get events(): readonly SessionEvent[] {
    return this.log
  }

  /** 下一条事件的 seq。加载回来的日志沿用它的序号空间，插入合成事件也不会撞号。 */
  private nextSeq(): number {
    const last = this.log.at(-1)
    return last === undefined ? 0 : last.seq + 1
  }

  /**
   * 追加一条事件。这是**唯一**的写入口——没有 update、没有 delete。
   * 需要"修改"既有内容时，DSH 的做法是追加一条带替换语义的事件（surfaceOp: 'replace'），
   * 而不是改写旧行；我们本章还没做替换，只做追加。
   */
  append<T extends SessionEventType>(type: T, data: SessionEventMap[T]): SessionEvent<T> {
    const event = { type, seq: this.nextSeq(), time: Date.now(), data } as SessionEvent<T>
    this.log.push(event as SessionEvent)
    this.writeThrough?.(event as SessionEvent)
    return event
  }

  /**
   * 从日志投影出模型历史。
   *
   * DSH 的 `deriveMessages()` 不是简单 fold：它走 **surface**（消息产生事件的序列，支持替换/遮蔽），
   * 并对空内容的 assistant 消息返回 null（例如只带了 usage 的 max-tokens 步骤），
   * 还会应用插件注册的"消息投影"。我们这里是最小 fold，行为对"只追加"的日志完全一致。
   */
  deriveMessages(): Message[] {
    const messages: Message[] = []
    for (const event of this.log) {
      switch (event.type) {
        case 'system/message':
          if (event.data.text) messages.push({ role: 'system', text: event.data.text })
          break
        case 'user/message':
          messages.push({ role: 'user', text: event.data.text })
          break
        case 'assistant/message': {
          const { text, toolCalls } = event.data
          // 空 assistant（没有文字也没有工具调用）不进历史，对应 DSH 里返回 null 的情形。
          if (!text && toolCalls.length === 0) break
          messages.push({
            role: 'assistant',
            text,
            toolCalls: toolCalls.length > 0 ? [...toolCalls] : undefined,
          })
          break
        }
        case 'tool/result':
          messages.push({
            role: 'tool',
            text: event.data.content,
            toolCallId: event.data.callId,
            isError: event.data.isError,
          })
          break
        default:
          // 边界与调用记录事件不产出消息。
          break
      }
    }
    return messages
  }

  /** 最近一次记录的、非空的系统提示词。 */
  systemText(): string | undefined {
    for (let i = this.log.length - 1; i >= 0; i -= 1) {
      const event = this.log[i]
      if (event?.type === 'system/message' && event.data.text) return event.data.text
    }
    return undefined
  }

  /** 下一轮的编号。 */
  nextTurn(): number {
    let last = 0
    for (const event of this.log) {
      if (event.type === 'turn/start') last = Math.max(last, event.data.turn)
    }
    return last + 1
  }

  /**
   * 扫描日志，判断尾部是否停在半路。
   * 规则与 DSH 的 `ToolCallRecovery.observe` 一致：turn/step 结束会清空待办调用，
   * assistant 消息登记工具调用，tool/call 标记"已开始"，tool/result 销账。
   */
  openTail(): OpenTail | null {
    let turn: number | null = null
    let step: number | null = null
    const pending = new Map<string, PendingCall>()

    for (const event of this.log) {
      switch (event.type) {
        case 'turn/start':
          turn = event.data.turn
          step = null
          pending.clear()
          break
        case 'turn/end':
          turn = null
          step = null
          pending.clear()
          break
        case 'step/start':
          step = event.data.step
          break
        case 'step/end':
          step = null
          pending.clear()
          break
        case 'assistant/message':
          for (const call of event.data.toolCalls) {
            pending.set(call.id, {
              callId: call.id,
              name: call.name,
              turn: turn ?? 0,
              step: step ?? 0,
              started: false,
            })
          }
          break
        case 'tool/call': {
          const entry = pending.get(event.data.callId)
          if (entry) entry.started = true
          break
        }
        case 'tool/result':
          pending.delete(event.data.callId)
          break
        default:
          break
      }
    }

    if (turn === null) return null
    return { turn, step, pending: [...pending.values()] }
  }

  /**
   * 修复中断的尾部：先给每个欠结果的调用补一条**错误结果**，再补 `step/end`、`turn/end`。
   *
   * 顺序不能变。模型侧（以及大多数厂商协议）不接受"assistant 里声明了调用、却没有任何结果"的历史；
   * 日志侧若不闭合，下一次恢复会重复扫描到同一个半开 turn。
   * DSH 的对应实现见 packages/core/session/src/repair.ts 的 `openTurnClosers`。
   *
   * @returns 本次补上的合成事件（调用方可以打印出来给用户看）。
   */
  repair(): SessionEvent[] {
    const tail = this.openTail()
    if (tail === null) return []

    const closers: SessionEvent[] = []
    for (const call of tail.pending) {
      const code = call.started ? 'TOOL_OUTCOME_UNKNOWN' : 'TOOL_NOT_STARTED'
      closers.push(
        this.append('tool/result', {
          turn: call.turn,
          step: call.step,
          callId: call.callId,
          name: call.name,
          content: CLOSER_TEXT[call.started ? 'started' : 'notStarted'],
          isError: true,
          error: {
            name: call.started ? 'ToolOutcomeUnknownError' : 'ToolNotStartedError',
            code,
          },
        }),
      )
    }
    if (tail.step !== null) {
      closers.push(this.append('step/end', { turn: tail.turn, step: tail.step }))
    }
    closers.push(this.append('turn/end', { turn: tail.turn, reason: { kind: 'interrupted' } }))
    return closers
  }

  /** `inspect` 用：各类事件计数。 */
  stats(): {
    events: number
    turns: number
    steps: number
    toolCalls: number
    toolResults: number
    toolErrors: number
    messages: number
  } {
    let turns = 0
    let steps = 0
    let toolCalls = 0
    let toolResults = 0
    let toolErrors = 0
    for (const event of this.log) {
      switch (event.type) {
        case 'turn/start':
          turns += 1
          break
        case 'step/start':
          steps += 1
          break
        case 'tool/call':
          toolCalls += 1
          break
        case 'tool/result':
          toolResults += 1
          if (event.data.isError) toolErrors += 1
          break
        default:
          break
      }
    }
    return {
      events: this.log.length,
      turns,
      steps,
      toolCalls,
      toolResults,
      toolErrors,
      messages: this.deriveMessages().length,
    }
  }
}

/** 只读工具调用的便捷类型（导出给 loop 用）。 */
export type ToolCalls = readonly ToolCall[]
