/**
 * 第 6 章 · 并发与多智能体演示（离线）
 *
 * 四个场景，对应本章四块能力：
 *   A. 有界并发：分组、组内并发、结果按调用顺序返回
 *   B. 后台任务：启动后立即返回、结算后通知
 *   C. 子代理：spawn（干净）vs fork（继承历史）
 *   D. 工作流：脚本里 phase / parallel / agent 扇出
 */

import type { Config } from './config.ts'
import type { Capabilities } from './capabilities.ts'
import { planGroups, runGroups } from './concurrency.ts'
import { JobRegistry } from './jobs.ts'
import { SubagentRegistry } from './subagent.ts'
import { runWorkflowScript } from './workflow.ts'
import { ToolPipeline } from './pipeline.ts'
import { PromptAssembler, defaultSections } from './prompt.ts'
import { SessionLog } from './session.ts'
import { createDynamicAdapter } from './llm.ts'

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function runMultiDemo(config: Config, caps: Capabilities): Promise<void> {
  // ---------- A. 有界并发 ----------
  const flags = [true, true, true, false, true, true]
  const groups = planGroups(flags, 2)
  console.log('A. 有界并发')
  console.log(`   并发安全性: ${flags.map((safe) => (safe ? '并行' : '独占')).join(' ')}`)
  console.log(`   分组      : ${groups.map((group) => `[${group.join(',')}]`).join(' ')}（limit=2）`)
  const startedAt = Date.now()
  const order = await runGroups(groups, flags.length, async (index) => {
    await delay(60)
    return index
  })
  console.log(`   结果顺序  : ${order.join(',')}（与调用顺序一致）`)
  console.log(`   耗时      : ${Date.now() - startedAt}ms（4 组 × 60ms 起步）\n`)

  // ---------- B. 后台任务 ----------
  const jobs = new JobRegistry()
  console.log('B. 后台任务')
  const first = jobs.start({ label: '慢任务', run: async (signal) => { await delay(120); void signal; return '慢任务完成' } })
  const second = jobs.start({ label: '快任务', run: async (signal) => { await delay(40); void signal; return '快任务完成' } })
  console.log(`   立即返回  : ${first.id} [${first.status}] / ${second.id} [${second.status}]`)
  console.log(`   马上查看  : ${jobs.list().map((job) => `${job.id}=${job.status}`).join(', ')}`)
  await Promise.all([jobs.wait(first.id), jobs.wait(second.id)])
  const settled = jobs.takeSettled()
  console.log(`   结算通知  : ${settled.map((job) => `${job.id}(${job.label})=${job.output}`).join('；')}`)
  console.log(`   再次收割  : ${jobs.takeSettled().length} 条（通知只投递一次）\n`)

  // ---------- C. 子代理 ----------
  console.log('C. 子代理')
  const parent = new SessionLog('parent-demo')
  parent.append('user/message', { text: '父会话：请准备一份销售报表。', source: 'user' })
  const prompt = new PromptAssembler(defaultSections())
  const pipeline = new ToolPipeline({ pre: caps.preHooks, timeoutMs: 3_000 })
  const makeAdapter = () =>
    createDynamicAdapter('echo', (req) => {
      const lastUser =
        [...req.messages]
          .reverse()
          .find((message) => message.role === 'user' && !message.text.startsWith('Time sampled while preparing'))
          ?.text ?? ''
      return { text: `（子代理回复）${lastUser.slice(0, 40)}`, toolCalls: [] }
    })
  const subagents = new SubagentRegistry()
  const base = {
    parent,
    makeAdapter,
    tools: caps.registry.tools(),
    pipeline,
    sandbox: config.sandbox,
    prompt,
    promptContext: { cwd: config.cwd, sandbox: config.sandbox, tools: caps.registry.names() },
    cwd: config.cwd,
    maxSteps: 2,
  }

  const clean = subagents.spawn({ ...base, task: '独立统计上个月的销量。', fork: false })
  const forked = subagents.spawn({ ...base, task: '在刚才的报表基础上加一列环比。', fork: true })
  const [cleanDone, forkedDone] = await Promise.all([subagents.wait(clean.name), subagents.wait(forked.name)])
  console.log(`   ${cleanDone.name} spawn 历史 ${cleanDone.history} 条 → ${cleanDone.output.slice(0, 30)}`)
  console.log(`   ${forkedDone.name} fork  历史 ${forkedDone.history} 条 → ${forkedDone.output.slice(0, 30)}`)
  console.log(`   fork 多出来的历史来自父会话（父日志不变：${parent.deriveMessages().length} 条）\n`)

  // ---------- D. 工作流 ----------
  console.log('D. 工作流脚本')
  const script = `
    phase('扇出');
    const items = ['a', 'b', 'c'];
    const results = await parallel(items.map((item) => async () => await agent('处理 ' + item)));
    log('全部完成');
    return { count: results.length, first: results[0] };
  `
  const outcome = await runWorkflowScript(script, undefined, {
    runAgent: async (task) => {
      const record = subagents.spawn({ ...base, task, fork: false })
      return (await subagents.wait(record.name)).output
    },
  })
  console.log(`   phases: ${outcome.phases.join(' → ')}`)
  console.log(`   logs  : ${outcome.logs.join(' | ')}`)
  console.log(`   结果  : ${JSON.stringify(outcome.value)}（${outcome.durationMs}ms）`)
}
