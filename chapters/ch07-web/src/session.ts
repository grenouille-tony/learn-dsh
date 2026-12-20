/**
 * 第 4 章 · 会话日志（带 surface）
 *
 * DSH 对应：packages/core/session/src/index.ts（`deriveMessages` 走 surface）
 *          与 surface.ts（节点序列、replace 遮蔽）。
 *
 * 第 2 章：消息历史 = 过滤事件。
 * 第 4 章：消息历史 = **surface 节点序列**过滤后投影。
 *
 * 差别只在一点，但它是压缩、运行时上下文刷新、以及未来任何"改写历史"的前提：
 * 一条消息可以用 `{ op: 'replace', startSeq, endSeq }` 遮蔽一段旧节点。
 * 被遮蔽的事件仍留在日志里（可审计、可回放），只是不再进入模型历史。
 */

import type { Message } from './types.ts'
import type { SessionEvent, SessionEventMap, SessionEventType, SurfaceIntent, SurfaceOp } from './events.ts'
import { isSurfaceEventType } from './events.ts'

export interface PendingCall {
  callId: string
  name: string
  turn: number
  step: number
  started: boolean
}

export interface OpenTail {
  turn: number
  step: number | null
  pending: PendingCall[]
}

const CLOSER_TEXT: Record<'started' | 'notStarted', string> = {
  started:
    '这次工具调用已记录为开始，但没有记录到结果，执行结果未知。请按工具的语义判断：' +
    '只读或幂等的操作可以重试；可能产生副作用的，先核实外部状态或询问用户，不要盲目重试。',
  notStarted: '这次工具调用在记录到开始之前就中断了，结果不存在。如果仍然需要，请重试。',
}

export class SessionLog {
  readonly id: string
  private readonly log: SessionEvent[] = []
  /** surface：消息节点的 seq，按顺序。replace 会从这里移除被遮蔽的节点。 */
  private nodes: number[] = []
  private writeThrough?: (event: SessionEvent) => void
  private readonly listeners: Array<(event: SessionEvent) => void> = []

  constructor(id: string, seed: readonly SessionEvent[] = []) {
    this.id = id
    this.log.push(...seed)
    this.rebuildSurface()
  }

  static create(id: string): SessionLog {
    return new SessionLog(id)
  }

  attachSink(sink: (event: SessionEvent) => void): void {
    this.writeThrough = sink
  }

  /** 额外监听（第 7 章：SSE 广播用；不影响落盘）。 */
  /**
   * 额外监听：第 7 章给 SSE 广播用。
   * 与 `attachSink` 分开是刻意的——落盘只能有一个写入者，广播可以有多个观察者；
   * 混在一起会出现"SSE 抢走落盘"或"广播被漏掉"。
   */
  onEvent(listener: (event: SessionEvent) => void): () => void {
    this.listeners.push(listener)
    return () => {
      const index = this.listeners.indexOf(listener)
      if (index >= 0) this.listeners.splice(index, 1)
    }
  }

  get events(): readonly SessionEvent[] {
    return this.log
  }

  /** 当前 surface 的节点序列（消息事件的 seq）。 */
  surfaceNodes(): readonly number[] {
    return this.nodes
  }

  /** 按 seq 取事件（seq 在会话内唯一且连续）。 */
  eventAt(seq: number): SessionEvent | undefined {
    return this.log[seq]
  }

  private rebuildSurface(): void {
    this.nodes = []
    for (const event of this.log) {
      if (event.surfaceOp !== undefined) this.applySurface(event.seq, event.surfaceOp)
    }
  }

  private applySurface(seq: number, op: SurfaceOp): void {
    if (op === 'append') {
      this.nodes.push(seq)
      return
    }
    const startIndex = this.nodes.indexOf(op.startSeq)
    const endIndex = this.nodes.indexOf(op.endSeq)
    if (startIndex === -1 || endIndex === -1 || endIndex < startIndex) {
      throw new Error(`replace 区间 [${op.startSeq}, ${op.endSeq}] 不是有效的 surface 区间`)
    }
    // ★ 关键：替换节点**插在被遮蔽区间的位置**，而不是接到末尾。
    //   否则压缩后的摘要会跑到历史最后面，顺序就错了。
    this.nodes.splice(startIndex, endIndex - startIndex + 1, seq)
  }

  private nextSeq(): number {
    const last = this.log.at(-1)
    return last === undefined ? 0 : last.seq + 1
  }

  /**
   * 追加一条事件。
   *
   * 消息事件可以传 `intent` 决定它如何进入 surface；不传就默认追加。
   * （DSH 要求消息事件**显式**带 surfaceOp，我们为了向后兼容默认 `append`。）
   */
  append<T extends SessionEventType>(
    type: T,
    data: SessionEventMap[T],
    intent?: SurfaceIntent,
  ): SessionEvent<T> {
    if (intent !== undefined && !isSurfaceEventType(type)) {
      throw new Error(`${type} 不产出消息，不能带 surfaceOp`)
    }
    const surfaceOp: SurfaceOp | undefined = isSurfaceEventType(type)
      ? intent?.surfaceOp ?? 'append'
      : undefined

    if (surfaceOp !== undefined && surfaceOp !== 'append') {
      const startIndex = this.nodes.indexOf(surfaceOp.startSeq)
      const endIndex = this.nodes.indexOf(surfaceOp.endSeq)
      if (startIndex === -1 || endIndex === -1 || endIndex < startIndex) {
        throw new Error(`replace 区间 [${surfaceOp.startSeq}, ${surfaceOp.endSeq}] 内没有有效的 surface 节点`)
      }
      const shadowed = this.nodes.slice(startIndex, endIndex + 1)
      const cited = new Set(intent?.sourceEventSeqs ?? [])
      for (const node of shadowed) {
        if (!cited.has(node)) throw new Error(`replace 没有引用被遮蔽的节点 #${node}`)
      }
    }

    const seq = this.nextSeq()
    const event = {
      type,
      seq,
      time: Date.now(),
      data,
      ...(surfaceOp === undefined ? {} : { surfaceOp }),
      ...(intent?.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: intent.sourceEventSeqs }),
    } as SessionEvent<T>

    this.log.push(event as SessionEvent)
    if (surfaceOp !== undefined) this.applySurface(seq, surfaceOp)
    this.writeThrough?.(event as SessionEvent)
    for (const listener of this.listeners) listener(event as SessionEvent)
    return event
  }

  /** 最近一个"运行时上下文"节点的 seq（用来原地替换，而不是每步追加）。 */
  lastRuntimeContextNode(): number | undefined {
    for (let i = this.nodes.length - 1; i >= 0; i -= 1) {
      const seq = this.nodes[i]
      if (seq === undefined) continue
      const event = this.log[seq]
      if (event?.type === 'user/message' && event.data.source === 'runtime-context') return seq
    }
    return undefined
  }

  /** 把一条消息事件投影成模型消息；不产出消息时返回 null。 */
  deriveEventMessage(event: SessionEvent): Message | null {
    switch (event.type) {
      case 'system/message':
        return event.data.text ? { role: 'system', text: event.data.text } : null
      case 'user/message':
        return { role: 'user', text: event.data.text }
      case 'assistant/message': {
        const { text, toolCalls } = event.data
        if (!text && toolCalls.length === 0) return null
        return { role: 'assistant', text, toolCalls: toolCalls.length > 0 ? [...toolCalls] : undefined }
      }
      case 'tool/result':
        return {
          role: 'tool',
          text: event.data.content,
          toolCallId: event.data.callId,
          isError: event.data.isError,
        }
      default:
        return null
    }
  }

  /** 从 surface 投影出模型历史。 */
  deriveMessages(): Message[] {
    const messages: Message[] = []
    for (const seq of this.nodes) {
      const event = this.log[seq]
      if (event === undefined) continue
      const message = this.deriveEventMessage(event)
      if (message !== null) messages.push(message)
    }
    return messages
  }

  systemText(): string | undefined {
    for (let i = this.log.length - 1; i >= 0; i -= 1) {
      const event = this.log[i]
      if (event?.type === 'system/message' && event.data.text) return event.data.text
    }
    return undefined
  }

  nextTurn(): number {
    let last = 0
    for (const event of this.log) {
      if (event.type === 'turn/start') last = Math.max(last, event.data.turn)
    }
    return last + 1
  }

  /** 当前打开着的 turn（用于压缩时标注归属）。 */
  currentTurn(): number | null {
    let turn: number | null = null
    for (const event of this.log) {
      if (event.type === 'turn/start') turn = event.data.turn
      else if (event.type === 'turn/end') turn = null
    }
    return turn
  }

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
          error: { name: call.started ? 'ToolOutcomeUnknownError' : 'ToolNotStartedError', code },
        }),
      )
    }
    if (tail.step !== null) closers.push(this.append('step/end', { turn: tail.turn, step: tail.step }))
    closers.push(this.append('turn/end', { turn: tail.turn, reason: { kind: 'interrupted' } }))
    return closers
  }

  /** `inspect` 用：各类事件计数 + surface 状态。 */
  stats(): {
    events: number
    turns: number
    steps: number
    toolCalls: number
    toolResults: number
    toolErrors: number
    messages: number
    nodes: number
    compactions: number
    shadowed: number
  } {
    let turns = 0
    let steps = 0
    let toolCalls = 0
    let toolResults = 0
    let toolErrors = 0
    let compactions = 0
    let shadowed = 0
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
        case 'compaction/summary':
          compactions += 1
          shadowed += event.data.shadowedSeqs.length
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
      nodes: this.nodes.length,
      compactions,
      shadowed,
    }
  }
}
