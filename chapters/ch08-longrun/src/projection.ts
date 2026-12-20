/**
 * 第 7 章 · 投影（projection）
 *
 * DSH 对应：packages/session/session-projection（纯函数折叠已提交事件 → 客户端视图）。
 *
 * 核心约定：**UI 只读 projection，不读原始事件、更不读循环内部状态。**
 * 好处是同一个投影能被终端、Web、测试共用；事件格式变了，只改投影，不改三个消费者。
 */

import type { SessionLog } from './session.ts'

export type ViewItem =
  | {
      kind: 'message'
      seq: number
      role: 'system' | 'user' | 'assistant' | 'tool'
      text: string
      /** tool 卡片才有：工具名与是否失败 */
      tool?: string
      isError?: boolean
      at: number
    }
  | { kind: 'notice'; seq: number; text: string; at: number }
  | { kind: 'compaction'; seq: number; shadowed: number; at: number }

export interface ViewModel {
  sessionId: string
  items: ViewItem[]
  status: {
    state: 'idle' | 'running' | 'ended'
    turn: number | null
    step: number | null
    endedWith?: string
  }
  counts: { events: number; nodes: number; messages: number; compactions: number }
}

/** 把会话投影成 UI 视图。纯函数：同一份日志永远得到同一个界面。 */
export function project(session: SessionLog): ViewModel {
  const items: ViewItem[] = []
  let state: ViewModel['status']['state'] = 'idle'
  let turn: number | null = null
  let step: number | null = null
  let endedWith: string | undefined

  for (const seq of session.surfaceNodes()) {
    const event = session.eventAt(seq)
    if (event === undefined) continue
    switch (event.type) {
      case 'system/message':
        break // 系统提示词不进聊天气泡（真实产品放在"详情"里）
      case 'user/message':
        items.push({
          kind: event.data.source === 'user' ? 'message' : 'notice',
          seq,
          ...(event.data.source === 'user'
            ? { role: 'user' as const, text: event.data.text }
            : { text: `[${event.data.source}] ${event.data.text}` }),
          at: event.time,
        })
        break
      case 'assistant/message':
        if (event.data.text) {
          items.push({ kind: 'message', seq, role: 'assistant', text: event.data.text, at: event.time })
        }
        break
      case 'tool/result':
        items.push({
          kind: 'message',
          seq,
          role: 'tool',
          text: event.data.content,
          tool: event.data.name,
          isError: event.data.isError,
          at: event.time,
        })
        break
      default:
        break
    }
  }

  for (const event of session.events) {
    switch (event.type) {
      case 'turn/start':
        state = 'running'
        turn = event.data.turn
        step = 0
        break
      case 'step/start':
        step = event.data.step
        break
      case 'turn/end':
        state = 'ended'
        endedWith = event.data.reason.kind
        break
      case 'compaction/summary':
        items.push({ kind: 'compaction', seq: event.seq, shadowed: event.data.shadowedSeqs.length, at: event.time })
        break
      default:
        break
    }
  }

  const stats = session.stats()
  return {
    sessionId: session.id,
    items,
    status: { state, turn, step, ...(endedWith === undefined ? {} : { endedWith }) },
    counts: {
      events: stats.events,
      nodes: stats.nodes,
      messages: stats.messages,
      compactions: stats.compactions,
    },
  }
}
