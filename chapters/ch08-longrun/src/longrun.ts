/**
 * 第 8 章 · 长时运行：目标、定时、记忆
 *
 * DSH 对应：packages/goal（目标 + round driver）、packages/schedule（RFC5545 重复任务）、
 *          packages/session-query + packages/context/session-reference（跨会话检索与引用）。
 *
 * 三件事共同把 agent 从"一问一答"变成"持续工作"：
 *   goal     跨轮次的目标：每轮自动续跑，完成/阻塞要显式记录
 *   schedule 定时拉起：到点创建（或复用）会话执行
 *   memory   跨会话检索：从旧日志里找证据，而不是让模型凭记忆编
 */

/* ------------------------------ 目标 ------------------------------ */

/**
 * 目标的四种状态。业务上它们决定"要不要继续跑"：
 * active 才有下一轮；paused 等人；blocked 缺外部条件（要写清缺什么）；complete 收工。
 * 没有 "failed"——目标不会"失败"，只会"受阻"或"被放弃（paused）"。
 */
export type GoalStatus = 'active' | 'paused' | 'blocked' | 'complete'

export interface GoalChange {
  at: number
  round: number
  status: GoalStatus
  note?: string
}

/**
 * 目标本身。为什么单独存 `rounds` 而不是"数消息条数"：
 * 历史会被压缩（第 4 章），消息数不等于推进次数；轮次必须显式记账。
 */
export interface Goal {
  id: string
  objective: string
  status: GoalStatus
  /** 已执行的轮数（DSH 用 Round 归属，避免"续跑了多少次"说不清） */
  rounds: number
  createdAt: number
  changes: GoalChange[]
}

/** 目标仓库：状态变更只追加，不覆盖历史（与第 2 章的日志纪律一致）。 */
/**
 * 目标仓库。状态变更**只追加**（`changes`），不覆盖历史——
 * 这样"为什么停、在第几轮停、谁说的"都可查，和日志纪律一致。
 * 真实 DSH 的目标是持久化的（重启后仍 active）；这里为了教学放在内存里。
 */
export class GoalStore {
  private readonly goals = new Map<string, Goal>()
  private counter = 0

  create(objective: string, now = Date.now()): Goal {
    this.counter += 1
    const goal: Goal = {
      id: `goal-${this.counter}`,
      objective,
      status: 'active',
      rounds: 0,
      createdAt: now,
      changes: [{ at: now, round: 0, status: 'active' }],
    }
    this.goals.set(goal.id, goal)
    return goal
  }

  get(id: string): Goal {
    const goal = this.goals.get(id)
    if (goal === undefined) throw new Error(`未知目标: ${id}`)
    return goal
  }

  list(): Goal[] {
    return [...this.goals.values()]
  }

  /** 下一轮的续跑提示；只有 active 才有下一轮。 */
  nextRoundPrompt(id: string): string | null {
    const goal = this.get(id)
    if (goal.status !== 'active') return null
    goal.rounds += 1
    return `继续推进目标：${goal.objective}\n这是第 ${goal.rounds} 轮。完成后说明进展；受阻就调用 update_goal 标记 blocked。`
  }

  update(id: string, status: GoalStatus, note?: string, now = Date.now()): Goal {
    const goal = this.get(id)
    goal.status = status
    goal.changes.push({ at: now, round: goal.rounds, status, ...(note === undefined ? {} : { note }) })
    return goal
  }
}

/* ------------------------------ 定时 ------------------------------ */

export type Frequency = 'MINUTELY' | 'HOURLY' | 'DAILY'

/**
 * 定时规则。`rrule` 是**简化版**（只支持 FREQ + INTERVAL），不是完整 RFC5545；
 * `nextAt` 由调度器推进，而不是每次现算——停机恢复时才能知道"漏了几次"。
 */
export interface ScheduleRule {
  id: string
  /** 简化版 RRULE：FREQ=DAILY;INTERVAL=2（不是完整 RFC5545） */
  rrule: string
  task: string
  /** 下次触发时间（epoch ms） */
  nextAt: number
}

export function parseIntervalMs(rrule: string): number {
  const freq = /FREQ=(MINUTELY|HOURLY|DAILY)/i.exec(rrule)?.[1]?.toUpperCase() as Frequency | undefined
  const interval = Number(/INTERVAL=(\d+)/i.exec(rrule)?.[1] ?? 1)
  if (freq === undefined || !Number.isFinite(interval) || interval < 1) throw new Error(`无法解析 rrule: ${rrule}`)
  const base = freq === 'MINUTELY' ? 60_000 : freq === 'HOURLY' ? 3_600_000 : 86_400_000
  return base * interval
}

/**
 * 调度器。`due(now)` 用**推进式**触发：停机 3 小时恢复后，会把错过的几次都补出来，
 * 而不是"只跑一次然后跳到未来"。业务上这更安全——漏掉巡检比多跑一次更糟。
 */
export class Scheduler {
  private readonly rules = new Map<string, ScheduleRule>()
  private counter = 0

  add(rrule: string, task: string, from = Date.now()): ScheduleRule {
    this.counter += 1
    const rule: ScheduleRule = { id: `sched-${this.counter}`, rrule, task, nextAt: from + parseIntervalMs(rrule) }
    this.rules.set(rule.id, rule)
    return rule
  }

  list(): ScheduleRule[] {
    return [...this.rules.values()].sort((a, b) => a.nextAt - b.nextAt)
  }

  /** 取出到点的规则，并把它们推进到下一次（循环推进，不丢触发）。 */
  due(now: number): ScheduleRule[] {
    const fired: ScheduleRule[] = []
    for (const rule of this.rules.values()) {
      while (rule.nextAt <= now) {
        fired.push({ ...rule, nextAt: rule.nextAt })
        rule.nextAt += parseIntervalMs(rule.rrule)
      }
    }
    return fired
  }
}

/* ------------------------------ 记忆 ------------------------------ */

export interface MemoryHit {
  sessionId: string
  role: string
  snippet: string
}

/** 在一批会话里按关键词检索历史消息（DSH 用 session-query 的全文索引；这里是线性扫描）。 */
/**
 * 跨会话检索：从旧日志里找**证据**，而不是让模型凭印象回答。
 *
 * 返回带 `sessionId` 与原文片段的命中项，是刻意的：模型引用时能标出处，
 * 审计也能回溯到具体会话。真实系统要换成全文索引 + 结果授权（DSH 的 session-query），
 * 但"返回证据而不是结论"这条不变。
 */
export function searchMemory(
  sessions: ReadonlyArray<{ id: string; messages: ReadonlyArray<{ role: string; text: string }> }>,
  keyword: string,
  limit = 3,
): MemoryHit[] {
  const hits: MemoryHit[] = []
  for (const session of sessions) {
    for (const message of session.messages) {
      const index = message.text.toLowerCase().indexOf(keyword.toLowerCase())
      if (index < 0) continue
      const start = Math.max(0, index - 30)
      hits.push({
        sessionId: session.id,
        role: message.role,
        snippet: message.text.slice(start, start + 120).replace(/\s+/g, ' '),
      })
      if (hits.length >= limit) return hits
    }
  }
  return hits
}
