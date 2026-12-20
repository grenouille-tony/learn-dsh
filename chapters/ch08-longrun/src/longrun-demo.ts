/**
 * 第 8 章 · 演示：目标 / 定时 / 记忆（离线）
 */

import type { Config } from './config.ts'
import { GoalStore, Scheduler, searchMemory } from './longrun.ts'
import { SessionLog } from './session.ts'

export function runLongrunDemo(_config: Config): void {
  console.log('A. 目标（跨轮次，自动续跑）')
  const goals = new GoalStore()
  const goal = goals.create('整理 30 天销售数据并给出环比结论')
  for (let round = 1; round <= 3; round += 1) {
    console.log(`   ${goal.id} 第 ${round} 轮：${goals.nextRoundPrompt(goal.id)?.split('\n')[0]}`)
  }
  goals.update(goal.id, 'blocked', '缺少上周的出库数据，等业务方提供')
  console.log(`   受阻：${goals.get(goal.id).changes.at(-1)?.note}`)
  goals.update(goal.id, 'complete', '数据补齐，报表已交付')
  console.log(`   结束：status=${goals.get(goal.id).status}，共 ${goals.get(goal.id).rounds} 轮，变更记录 ${goals.get(goal.id).changes.length} 条\n`)

  console.log('B. 定时（简化 RRULE）')
  const now = Date.UTC(2026, 11, 11, 0, 0, 0)
  const scheduler = new Scheduler()
  scheduler.add('FREQ=HOURLY;INTERVAL=1', '每小时巡检一次告警', now)
  scheduler.add('FREQ=DAILY;INTERVAL=2', '每两天生成销售日报', now)
  for (const rule of scheduler.list()) {
    console.log(`   ${rule.id} ${rule.rrule.padEnd(24)} 下次 ${new Date(rule.nextAt).toISOString()}`)
  }
  const fired = scheduler.due(now + 3 * 3_600_000)
  console.log(`   +3h 到点：${fired.map((rule) => rule.id).join(', ') || '无'}`)
  console.log(`   推进后下次：${scheduler.list().map((rule) => `${rule.id}=${new Date(rule.nextAt).toISOString()}`).join(' ')}\n`)

  console.log('C. 记忆（跨会话检索）')
  const first = new SessionLog('mem-1')
  first.append('user/message', { text: '上个月的退款政策是什么？', source: 'user' })
  first.append('assistant/message', { text: '退款需在 7 天内且不影响二次销售。', toolCalls: [] })
  const second = new SessionLog('mem-2')
  second.append('user/message', { text: '帮我总结一下退款相关的问题。', source: 'user' })
  second.append('assistant/message', { text: '本月共 3 笔退款，全部因为尺码问题。', toolCalls: [] })
  const hits = searchMemory(
    [first, second].map((session) => ({
      id: session.id,
      messages: session.deriveMessages().map((message) => ({ role: message.role, text: message.text })),
    })),
    '退款',
  )
  for (const hit of hits) console.log(`   [${hit.sessionId}/${hit.role}] ${hit.snippet}`)
}
