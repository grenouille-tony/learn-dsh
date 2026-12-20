/**
 * 第 4 章 · 压缩
 *
 * DSH 对应：packages/compaction/compaction-basic 与 compaction/src/types.ts 的 `compaction/*` 事件。
 *
 * 压缩做了什么（顺序是契约，不能乱）：
 *
 *   compaction/start                         拿锁（log-only，不进 surface）
 *   compaction/summary                       摘要内容 + 被遮蔽范围 + 价格 + 谁写的（log-only）
 *   user/message {source: compact-checkpoint} **紧邻上一条**，带 replace 遮蔽旧节点
 *   compaction/end                           放锁
 *
 * 三个必须解释清楚的点：
 *   1. **旧消息不删除**，只是被遮蔽（surface 里不再出现）；日志仍然可审计、可回放。
 *   2. **摘要也是一条模型可见消息**，所以它必须进日志——"模型可见即已记录"。
 *   3. **被遮蔽的每个节点都要在 sourceEventSeqs 里引用**，这样"这条摘要替代了什么"是可查的，
 *      计费也能按影子价格扣掉旧内容（DSH 的 `compaction/summary` 里就叫 shadowedTokenCount）。
 */

import type { Message } from './types.ts'
import type { SessionLog } from './session.ts'

export type Summarizer = (messages: readonly Message[]) => Promise<string>

/**
 * 压缩的调参口径（都是业务取舍，不是算法参数）：
 * - `maxChars`：何时触发。真实系统用 tokenizer，这里用字符数当代理指标；
 * - `keepTail`：保留最近多少条不压。太小会丢"刚才在做什么"，太大则压不动；
 * - `summarize`：由谁写摘要（mock 用模板，真实模型再调一次模型）；
 * - `provider` / `model`：写进 `compaction/summary`，用于事后回答"这段摘要谁写的"。
 */
export interface CompactionOptions {
  /** 历史超过多少字符就触发 */
  maxChars: number
  /** 保留最近的多少个消息节点不压 */
  keepTail: number
  summarize: Summarizer
  /** 写摘要用的是哪个模型（记进日志，便于复现"谁写的摘要"） */
  provider: string
  model: string
}

export interface CompactionRecord {
  compactionId: string
  shadowedSeqs: number[]
  beforeChars: number
  afterChars: number
}

/** 粗略估算：真实系统用 tokenizer；这里用"字符数"当代理指标（DSH 的 token-meter 用固定估算器）。 */
/**
 * 粗略估算历史体积。这里用字符数当代理，是因为不引入 tokenizer 也能演示"预算—压缩"闭环；
 * 真实系统要按模型分词，否则中文/代码的偏差会很大。
 */
export function estimateChars(messages: readonly Message[]): number {
  let total = 0
  for (const message of messages) total += message.text.length + 8
  return total
}

/**
 * 需要就压一次；不需要返回 null。
 * 只应在 step 边界调用（压缩期间不应有正在进行的请求）。
 */
/**
 * 需要就压一次；不需要返回 null。
 *
 * 业务上它做的是"**把很早的历史换成一段摘要**"，而不是"删除"。顺序是契约：
 * compaction/start（拿锁）→ summary（摘要 + 遮蔽范围 + 影子价格）→
 * 紧邻一条带 replace 的 checkpoint 用户消息 → compaction/end（放锁）。
 *
 * 两个安全边界：
 * - 不能压掉系统提示词节点；
 * - 切点不能落在 assistant(tool call) 与 tool/result 之间——否则保留下来的第一条
 *   会是孤立工具结果，多数厂商协议直接拒绝。
 */
export async function compactIfNeeded(
  session: SessionLog,
  options: CompactionOptions,
): Promise<CompactionRecord | null> {
  const beforeMessages = session.deriveMessages()
  const beforeChars = estimateChars(beforeMessages)
  if (beforeChars <= options.maxChars) return null

  const nodes = [...session.surfaceNodes()]
  // 系统提示词节点不压：它是"我是谁"，每轮都要用。
  const systemNode = nodes[0] !== undefined && session.eventAt(nodes[0])?.type === 'system/message' ? 1 : 0
  const lastShadowable = nodes.length - options.keepTail - 1
  if (lastShadowable - systemNode + 1 < 2) return null

  // ★ 切点必须落在安全的边界上：如果保留下来的第一条是 tool/result，
  //   它就成了一条"没有对应 assistant 调用"的孤立结果，多数厂商协议会直接拒绝。
  //   所以往后多压几条，直到尾巴的第一条不是 tool/result。
  let endIndex = lastShadowable
  while (endIndex < nodes.length - 1) {
    const next = nodes[endIndex + 1]
    if (next === undefined || session.eventAt(next)?.type !== 'tool/result') break
    endIndex += 1
  }

  const shadowedSeqs = nodes.slice(systemNode, endIndex + 1)
  const first = shadowedSeqs[0]
  const last = shadowedSeqs[shadowedSeqs.length - 1]
  if (first === undefined || last === undefined) return null

  const toSummarize: Message[] = []
  for (const seq of shadowedSeqs) {
    const event = session.eventAt(seq)
    if (event === undefined) continue
    // 运行时上下文（时间戳等）不该进摘要：它不是"发生过的事"，只是当时的快照。
    if (event.type === 'user/message' && event.data.source === 'runtime-context') continue
    const message = session.deriveEventMessage(event)
    if (message !== null) toSummarize.push(message)
  }
  // 丢掉开头的孤立工具结果：多数厂商协议要求它必须跟在 assistant 的调用之后。
  while (toSummarize[0]?.role === 'tool') toSummarize.shift()
  if (toSummarize.length === 0) return null

  const summary = (await options.summarize(toSummarize)).trim()
  if (summary === '') return null

  const compactionId = `cmp-${Date.now().toString(36)}`
  const shadowedTokenCount = Math.ceil(estimateChars(toSummarize) / 4)
  session.append('compaction/start', { compactionId, turn: session.currentTurn() })
  session.append('compaction/summary', {
    compactionId,
    summary,
    shadowedRange: { start: first, end: last },
    shadowedSeqs,
    shadowedTokenCount,
    provider: options.provider,
    model: options.model,
  })
  session.append(
    'user/message',
    {
      text:
        `以下是更早对话的摘要（遮蔽了 ${shadowedSeqs.length} 条消息，约 ${shadowedTokenCount} token）：\n\n` +
        summary,
      source: 'compact-checkpoint',
    },
    {
      surfaceOp: { op: 'replace', startSeq: first, endSeq: last },
      sourceEventSeqs: shadowedSeqs,
    },
  )
  session.append('compaction/end', { compactionId })

  return {
    compactionId,
    shadowedSeqs,
    beforeChars,
    afterChars: estimateChars(session.deriveMessages()),
  }
}

/**
 * 教学用的模板摘要器：确定性、离线可用。
 * DSH 的做法是**真的再调一次模型**写摘要，并把 provider/model/usage 一起记进 `compaction/summary`。
 */
export async function templateSummarizer(messages: readonly Message[]): Promise<string> {
  const asks = messages
    .filter((message) => message.role === 'user')
    .map((message) => message.text.replace(/\s+/g, ' ').slice(0, 120))
  const actions = messages.flatMap((message) => message.toolCalls?.map((call) => call.name) ?? [])
  const failures = messages
    .filter((message) => message.role === 'tool' && message.isError)
    .map((message) => message.text.replace(/\s+/g, ' ').slice(0, 100))
  const lines = [
    '（模板摘要，离线演示用；真实 DSH 由一次模型调用生成）',
    asks.length > 0 ? `用户目标：${asks.join(' / ')}` : '用户目标：（未记录）',
    actions.length > 0 ? `执行的工具：${[...new Set(actions)].join(', ')}（共 ${actions.length} 次）` : '未调用工具',
    failures.length > 0 ? `失败记录：${failures.join('；')}` : '没有失败记录',
  ]
  return lines.join('\n')
}
