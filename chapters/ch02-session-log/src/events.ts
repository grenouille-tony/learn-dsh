/**
 * 第 2 章 · 会话事件
 *
 * DSH 对应：packages/core/session/src/types.ts 的 `SessionEventMap` 与 `SessionEvent` 信封
 *          （文档 docs/subsystems/session.zh.md）
 *
 * 第 1 章把对话放在内存数组里，这一章换成**只追加的事件日志**。事件是唯一真相，
 * 对话历史是它投影出来的结果——"模型可见即已记录"（model-visible ⟺ logged）。
 *
 * 与 DSH 的三处有意简化（后面章节会逐个补上）：
 *   1. 我们的 `seq` 是普通 number，DSH 用品牌类型 `SessionSeq` 防止和其它 id 混用；
 *   2. 我们的信封只有 type / seq / time / data，DSH 还有 `surfaceOp`（surface 追加/替换）、
 *      `sourceEventSeqs`（来源事件）和 `ignorable`（未知类型能否安全跳过）；
 *   3. 我们的 `tool/result` 把结果平铺在 data 上，DSH 在 data 里放完整的 `ToolResultMessage`，
 *      并额外带 `error` 身份与 `meta`（工具私有的展示数据）。
 */

import type { ToolCall } from './types.ts'

/**
 * 一轮为什么结束。DSH 的 `TurnEndReasonMap` 有 completed / aborted / blocked / error /
 * max-tokens / interrupted / forked 七种；我们保留前五种里的四种 + interrupted：
 * - `aborted`：被取消（本章用它表示"撞到步数上限"，DSH 里那是 aborted 的一个原因）；
 * - `interrupted`：**只由恢复流程写入**，活的循环永远不会自己产出它。
 */
export type TurnEndReason =
  | { kind: 'completed' }
  | { kind: 'max-tokens' }
  | { kind: 'error'; message: string }
  | { kind: 'aborted'; reason: string }
  | { kind: 'interrupted' }

/** 用户消息的来源：真人输入，还是 agent 自己注入的运行时上下文。 */
export type MessageSource = 'user' | 'runtime-context'

/**
 * 每个事件类型的载荷。新增类型 = 新增一行；这是"日志 schema"的唯一出处。
 *
 * 这些事件分三类，用途完全不同：
 * - **边界**（turn/start、turn/end、step/start、step/end）：用来切分与审计，
 *   不产出消息；一轮可以有零步（例如输入被取消）。
 * - **消息**（system / user / assistant / tool）：模型能看见的内容，必须可重建。
 * - **调用记录**（tool/call、tool/result）：执行事实；tool/call 在**执行前**写，
 *   这样崩溃后才能区分"没开始跑"和"跑了但结果丢了"。
 */
export interface SessionEventMap {
  /** 一轮开始。DSH：在领取首条输入之前打开，领取失败也可能以"零 step"结束。 */
  'turn/start': { turn: number }
  /**
   * 一轮结束，`reason` 说明"为什么结束"。它不是成败布尔值：
   * completed（模型给了最终答复）、max-tokens（输出被截断）、error（请求失败）、
   * aborted（被取消/撞上限）、interrupted（恢复流程补写的闭合）。
   */
  'turn/end': { turn: number; reason: TurnEndReason }
  /** 一个 step = 一次模型请求 + 它发起的工具调用。 */
  'step/start': { turn: number; step: number }
  /** 一步结束。正常步骤与出错的步骤都必须有它，否则日志会停在"半开"状态。 */
  'step/end': { turn: number; step: number }
  /** 模型可见的系统提示词。它也是历史的一部分，所以必须记录（DSH 里它是 surface 的第 0 个节点）。 */
  'system/message': { text: string }
  'user/message': { text: string; source: MessageSource }
  /**
   * 模型这一轮的输出。`text` 与 `toolCalls` **可以同时存在**（模型常说"我先看看…"然后调工具）；
   * `usage` 是这一轮消耗的 token（可选，适配器未必给）。
   * 空 text 且无工具调用的 assistant 事件不会进入历史（例如只带了 usage 的步）。
   */
  'assistant/message': { text: string; toolCalls: ToolCall[]; usage?: { input: number; output: number } }
  /**
   * 工具**开始执行**的记录。单独一条事件的价值：崩溃后能区分
   * "还没开始跑"（可安全重试）和 "跑了但结果没落盘"（结果未知）。
   * 注意 DSH 里 `arguments` 是 JSON 字符串，不是对象——事件必须是纯粹的可序列化数据。
   */
  'tool/call': { turn: number; step: number; callId: string; name: string; args: string }
  'tool/result': {
    /** 归属：哪一轮、哪一步发起的（便于按轮审计与恢复）。 */
    turn: number
    step: number
    /** 与 `tool/call` 的 callId 对应；模型靠它把结果对上"谁要求的"。 */
    callId: string
    name: string
    /** 给模型看的正文（成功是输出，失败是错误说明）。 */
    content: string
    /** 失败也是一种结果：模型要据此换做法，而不是让循环崩掉。 */
    isError: boolean
    /** 失败的结构化身份（如 INVALID_ARGS / TOOL_TIMEOUT）；策略拒绝也会填。 */
    error?: { name: string; code: string }
  }
}

export type SessionEventType = keyof SessionEventMap

/**
 * 一条事件。
 *
 * `seq` 在会话内单调递增（DSH 里带品牌：`SessionSeq`），`time` 是 Unix epoch 毫秒。
 * 这两个字段不是装饰：seq 用来排序与定位，time 让恢复时补出来的合成事件"不发明未来时间"
 * （DSH 的 recovery 直接复用最后一条真实事件的时间）。
 * 
 * // 最终生成的 SessionEvent
  type SessionEvent = 

  | { type: 'turn/start'; seq: number; time: number; data: { turn: number } }
  | { type: 'turn/end'; seq: number; time: number; data: { turn: number; reason: TurnEndReason } }
  | { type: 'system/message'; seq: number; time: number; data: { text: string } }
  // ...
 */
export type SessionEvent = {
  [K in SessionEventType]: {
    type: K
    seq: number
    time: number
    data: SessionEventMap[K]
  }
}[SessionEventType]

/** 会产出模型可见消息的事件类型。其余事件（边界、调用记录）不进历史。 */
export const MESSAGE_EVENT_TYPES: ReadonlySet<SessionEventType> = new Set([
  'system/message',
  'user/message',
  'assistant/message',
  'tool/result',
])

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
      return `system · ${preview(event.data.text, 60)}`
    case 'user/message':
      return `${event.data.source} · ${preview(event.data.text, 60)}`
    case 'assistant/message': {
      const calls = event.data.toolCalls.length
      return `assistant · ${preview(event.data.text, 50)}${calls > 0 ? ` [+${calls} tool call]` : ''}`
    }
    case 'tool/call':
      return `→ ${event.data.name} ${preview(event.data.args, 50)}`
    case 'tool/result': {
      const status = event.data.isError ? `error${event.data.error ? `:${event.data.error.code}` : ''}` : 'ok'
      return `← ${event.data.name} [${status}] ${preview(event.data.content, 50)}`
    }
  }
}

function preview(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat
}
