/**
 * 第 4 章 · 会话事件（加上 surface）
 *
 * DSH 对应：packages/core/session/src/types.ts 的 `SurfaceOp` / `SurfaceIntent`，
 *          以及 packages/compaction/compaction/src/types.ts 的 `compaction/*` 事件。
 *
 * 第 2 章的日志只能"追加"。但有两件事必须能"改写历史"：
 *   1. **压缩**：把很早的对话换成一段摘要；
 *   2. **运行时上下文刷新**：时间、工作目录这类快照每一步都会变，不该每步追加一条。
 *
 * 解法不是删行，而是给消息事件加一个 `surfaceOp`：
 *   - `'append'`：接到消息序列尾部；
 *   - `{ op: 'replace', startSeq, endSeq }`：用这条消息**遮蔽**区间内的旧节点。
 * 旧行永远留在磁盘上（可审计、可回放），只是不再进入模型历史。
 *
 * 这就是 DSH 那句"日志是唯一真相，历史是投影"的完整含义。
 */

import type { ToolCall } from './types.ts'

export type TurnEndReason =
  | { kind: 'completed' }
  | { kind: 'max-tokens' }
  | { kind: 'error'; message: string }
  | { kind: 'aborted'; reason: string }
  | { kind: 'interrupted' }

/** 用户消息的来源。第 4 章新增两种：运行时上下文、压缩检查点。 */
export type MessageSource = 'user' | 'runtime-context' | 'compact-checkpoint'

/**
 * 这条消息如何进入消息序列。
 * `replace` 的区间是**消息节点的 seq**（不是全部事件），两端都包含。
 */
/**
 * 一条消息如何进入"模型可见的历史"。
 *
 * - `append`：正常追加（绝大多数消息）。
 * - `replace`：**遮蔽**区间内的旧节点，用这一条替代它们。
 *   注意它不是"删除"：旧事件仍在磁盘上、仍可审计与回放，只是不再进入 deriveMessages()。
 *   这是压缩与"运行时上下文原位刷新"能成立的原因——日志依然只追加。
 */
export type SurfaceOp =
  | 'append'
  | { op: 'replace'; startSeq: number; endSeq: number }

/**
 * 追加一条消息时附带的"入面意图"。
 *
 * `sourceEventSeqs` 在 replace 时**必须**列出被遮蔽的每个节点：它让
 * "这条摘要替代了哪些原始消息"可查（审计），也给了计费一个影子价格。
 */
export interface SurfaceIntent {
  surfaceOp: SurfaceOp
  /** replace 时必须列出被遮蔽的全部节点 seq，方便审计与计费 */
  sourceEventSeqs?: number[]
}

export interface SessionEventMap {
  'turn/start': { turn: number }
  'turn/end': { turn: number; reason: TurnEndReason }
  'step/start': { turn: number; step: number }
  'step/end': { turn: number; step: number }
  'system/message': { text: string }
  'user/message': { text: string; source: MessageSource }
  'assistant/message': { text: string; toolCalls: ToolCall[]; usage?: { input: number; output: number } }
  'tool/call': { turn: number; step: number; callId: string; name: string; args: string }
  'tool/result': {
    turn: number
    step: number
    callId: string
    name: string
    content: string
    isError: boolean
    error?: { name: string; code: string }
  }

  /* ---------------- 压缩：三条 log-only 事件 + 一条替换消息 ---------------- */
  /** 压缩开始（可理解为拿锁）。turn 为 null 表示发生在两轮之间的手动压缩。 */
  /**
   * 压缩开始（拿锁）。`turn` 为空表示发生在两轮之间的手动压缩。
   * 这三条 compaction 事件都是 **log-only**：它们记录"发生过压缩"，
   * 真正进入历史的是紧随其后的那条 `user/message`（source: compact-checkpoint，带 replace）。
   */
  'compaction/start': { compactionId: string; turn: number | null }
  /** 摘要完成：记录摘要内容、被遮蔽的范围与代价，以及是哪个模型写的。 */
  'compaction/summary': {
    compactionId: string
    summary: string
    shadowedRange: { start: number; end: number }
    shadowedSeqs: number[]
    /** 被遮蔽内容的估算 token 数（DSH 用固定估算器算"影子价格"） */
    shadowedTokenCount: number
    provider: string
    model: string
  }
  'compaction/end': { compactionId: string; error?: string }
}

export type SessionEventType = keyof SessionEventMap

export type SessionEvent = {
  [K in SessionEventType]: {
    type: K
    seq: number
    time: number
    data: SessionEventMap[K]
    /** 只有消息事件能带：它如何进入消息序列 */
    surfaceOp?: SurfaceOp
    /** replace 时被遮蔽的节点 seq */
    sourceEventSeqs?: number[]
  }
}[SessionEventType]

/** 会产出模型可见消息的事件类型（其余事件不进 surface）。 */
export const SURFACE_EVENT_TYPES: ReadonlySet<SessionEventType> = new Set([
  'system/message',
  'user/message',
  'assistant/message',
  'tool/result',
])

export function isSurfaceEventType(type: SessionEventType): boolean {
  return SURFACE_EVENT_TYPES.has(type)
}

/** 给 `inspect` 用的一行摘要。 */
export function describeEvent(event: SessionEvent): string {
  switch (event.type) {
    case 'turn/start':
      return `turn ${event.data.turn}`
    case 'turn/end':
      return `turn ${event.data.turn} · ${event.data.reason.kind}`
    case 'step/start':
    case 'step/end':
      return `turn ${event.data.turn} step ${event.data.step}`
    case 'system/message':
      return `system · ${preview(event.data.text, 50)}`
    case 'user/message':
      return `${event.data.source} · ${preview(event.data.text, 50)}`
    case 'assistant/message': {
      const calls = event.data.toolCalls.length
      return `assistant · ${preview(event.data.text, 40)}${calls > 0 ? ` [+${calls} tool call]` : ''}`
    }
    case 'tool/call':
      return `→ ${event.data.name} ${preview(event.data.args, 40)}`
    case 'tool/result': {
      const status = event.data.isError ? `error${event.data.error ? `:${event.data.error.code}` : ''}` : 'ok'
      return `← ${event.data.name} [${status}] ${preview(event.data.content, 40)}`
    }
    case 'compaction/start':
      return `compaction ${event.data.compactionId} 开始`
    case 'compaction/summary':
      return `摘要 ${event.data.shadowedSeqs.length} 个节点 → 约 ${event.data.shadowedTokenCount} token`
    case 'compaction/end':
      return `compaction ${event.data.compactionId} 结束${event.data.error === undefined ? '' : `（${event.data.error}）`}`
  }
}

function preview(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat
}
