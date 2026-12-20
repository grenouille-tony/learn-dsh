/**
 * 第 6 章 · 多智能体工具
 *
 * DSH 对应：packages/jobs/tool-jobs、packages/subagent/tool-subagent、
 *          packages/subagent/tool-subagent-control、packages/workflow/tool-workflow。
 *
 * 八个工具，三组能力：
 *   后台任务：bg_task / job_list / job_output / job_kill
 *   子代理：  subagent / wait_agent / list_agents
 *   编排：    workflow（脚本里用 agent / parallel / pipeline 扇出）
 */

import type { SessionLog } from './session.ts'
import type { JobRegistry } from './jobs.ts'
import type { SubagentBase, SubagentRegistry } from './subagent.ts'
import type { ToolDefinition } from './tools.ts'
import { runWorkflowScript } from './workflow.ts'

/**
 * 多智能体工具的装配依赖。
 *
 * `spawnBase` 是**子代理的出厂配置**：注意它是在注册这些工具**之前**取的快照——
 * 子代理因此拿不到 subagent/workflow 工具，从根上断掉"无限派生子代理"的递归。
 */
export interface MultiDeps {
  parent: SessionLog
  jobs: JobRegistry
  subagents: SubagentRegistry
  spawnBase: SubagentBase
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new Error('已取消'))
      return
    }
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        reject(new Error('已取消'))
      },
      { once: true },
    )
  })
}

/**
 * 造出 8 个模型可见工具，分三组：
 * - 后台任务：`bg_task` / `job_list` / `job_output` / `job_kill`
 * - 子代理：`subagent` / `wait_agent` / `list_agents`
 * - 编排：`workflow`（脚本里扇出多个子代理）
 *
 * 它们全部通过普通 ToolDefinition 暴露，因此自动获得校验、沙箱、超时与落盘——
 * 多智能体不是"另一个执行通道"，只是更多工具。
 */
export function createMultiTools(deps: MultiDeps): ToolDefinition[] {
  const backgroundTask: ToolDefinition = {
    name: 'bg_task',
    description: '启动一个后台任务（睡 N 秒后完成）。立即返回任务 id，完成后会收到一条通知。',
    parameters: {
      type: 'object',
      properties: {
        seconds: { type: 'number', description: '睡多少秒（0.05 ~ 5）' },
        label: { type: 'string', description: '任务名，便于识别' },
      },
      required: ['seconds'],
      additionalProperties: false,
    },
    async execute(args) {
      const seconds = Math.min(5, Math.max(0.05, Number(args.seconds)))
      const label = String(args.label ?? `sleep-${seconds}s`)
      const job = deps.jobs.start({
        label,
        run: async (signal) => {
          await sleep(seconds * 1000, signal)
          return `睡完 ${seconds}s`
        },
      })
      return `已启动后台任务 ${job.id}（${label}）。它会异步完成，完成后你会收到通知；也可以先用 job_list 查看。`
    },
  }

  const jobList: ToolDefinition = {
    name: 'job_list',
    description: '列出所有后台任务及其状态。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const jobs = deps.jobs.list()
      if (jobs.length === 0) return '（没有后台任务）'
      return jobs
        .map((job) => `${job.id} [${job.status}] ${job.label}${job.output ? `：${job.output}` : ''}`)
        .join('\n')
    },
  }

  const jobOutput: ToolDefinition = {
    name: 'job_output',
    description: '读取后台任务的输出；wait=true 时等它结束再返回。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '任务 id' },
        wait: { type: 'boolean', description: '是否等它结束（默认 false）' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    async execute(args) {
      const id = String(args.id)
      const record = args.wait === true ? await deps.jobs.wait(id) : deps.jobs.get(id)
      if (record === undefined) throw new Error(`未知任务: ${id}`)
      return `${record.id} [${record.status}] ${record.output || '(还没有输出)'}`
    },
  }

  const jobKill: ToolDefinition = {
    name: 'job_kill',
    description: '终止一个后台任务。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: '任务 id' } },
      required: ['id'],
      additionalProperties: false,
    },
    async execute(args) {
      const id = String(args.id)
      const ok = deps.jobs.kill(id)
      return ok ? `已请求终止 ${id}` : `找不到任务 ${id}`
    },
  }

  const subagentTool: ToolDefinition = {
    name: 'subagent',
    description:
      '启动一个子代理在后台执行任务。spawn（默认）给它干净上下文；fork=true 让它继承当前会话的历史。' +
      '用 wait_agent 取结果。',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '交给子代理的任务' },
        fork: { type: 'boolean', description: '是否继承当前会话历史（默认 false）' },
      },
      required: ['task'],
      additionalProperties: false,
    },
    async execute(args) {
      const record = deps.subagents.spawn({
        ...deps.spawnBase,
        task: String(args.task),
        fork: args.fork === true,
      })
      return `已启动子代理 ${record.name}（${record.fork ? 'fork' : 'spawn'}，会话 ${record.sessionId}）。用 wait_agent 取结果。`
    },
  }

  const waitAgent: ToolDefinition = {
    name: 'wait_agent',
    description: '等待子代理结束并返回结果；不传 name 时等**所有**子代理（演示里更方便）。',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', description: '子代理名，例如 agent-1' } },
      additionalProperties: false,
    },
    async execute(args) {
      if (args.name !== undefined) {
        const record = await deps.subagents.wait(String(args.name))
        return `${record.name} [${record.status}] 历史 ${record.history} 条消息\n${record.output}`
      }
      const agents = deps.subagents.list()
      if (agents.length === 0) throw new Error('还没有启动任何子代理')
      const done = await Promise.all(agents.map(async (agent) => await deps.subagents.wait(agent.name)))
      return done
        .map((record) => `${record.name} [${record.status}] 历史 ${record.history} 条消息\n${record.output}`)
        .join('\n\n')
    },
  }

  const listAgents: ToolDefinition = {
    name: 'list_agents',
    description: '列出子代理及其状态。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const agents = deps.subagents.list()
      if (agents.length === 0) return '（没有子代理）'
      return agents
        .map((agent) => `${agent.name} [${agent.status}] ${agent.fork ? 'fork' : 'spawn'} · ${agent.task.slice(0, 40)}`)
        .join('\n')
    },
  }

  const workflowTool: ToolDefinition = {
    name: 'workflow',
    description:
      '执行一段编排脚本。可用：agent(task)、parallel(thunks)、pipeline(items, ...stages)、log(msg)、phase(title)、args。' +
      '每个 agent() 会启动一个子代理并等待它。',
    parameters: {
      type: 'object',
      properties: {
        script: { type: 'string', description: 'JS 脚本（顶层可用 await，最后 return 结果）' },
        args: { type: 'string', description: '可选的 JSON 参数' },
      },
      required: ['script'],
      additionalProperties: false,
    },
    async execute(args) {
      let parsedArgs: unknown = undefined
      if (typeof args.args === 'string' && args.args.trim() !== '') {
        try {
          parsedArgs = JSON.parse(args.args)
        } catch {
          parsedArgs = args.args
        }
      }
      const outcome = await runWorkflowScript(String(args.script), parsedArgs, {
        runAgent: async (task) => {
          const record = deps.subagents.spawn({ ...deps.spawnBase, task, fork: false })
          const done = await deps.subagents.wait(record.name)
          return done.output
        },
      })
      return [
        `phases: ${outcome.phases.join(' → ') || '(无)'}`,
        `logs: ${outcome.logs.join(' | ') || '(无)'}`,
        `耗时: ${outcome.durationMs}ms`,
        `结果: ${JSON.stringify(outcome.value)}`,
      ].join('\n')
    },
  }

  return [
    backgroundTask,
    jobList,
    jobOutput,
    jobKill,
    subagentTool,
    waitAgent,
    listAgents,
    workflowTool,
  ]
}
