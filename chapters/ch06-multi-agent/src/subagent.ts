/**
 * 第 6 章 · 子代理
 *
 * DSH 对应：packages/subagent（`SubagentStartRequest` / `SubagentRun` / 命名提供方注册表）
 *          与 packages/subagent/subagent-spawn-in-process、subagent-fork-in-process。
 *
 * 两种子代理，差别只在"初始历史"：
 *   - **spawn**：干净上下文，只带着任务出发（适合独立子任务，互不污染）；
 *   - **fork**：继承父会话已有的事件（适合"接着我刚才的上下文继续"）。
 *
 * 三条隔离原则，本章都守住了：
 *   1. 子代理有自己的日志（父日志里只留一条 tool/result，不混入子会话事件）；
 *   2. 子代理有自己的观测登记（观察是运行时状态，不该跨代理共享）；
 *   3. 子代理的失败是**结果**，不是父循环的异常（父进程仍然能继续）。
 */

import type { LlmAdapter } from './llm.ts'
import type { PromptAssembler, PromptContext } from './prompt.ts'
import type { ToolDefinition } from './tools.ts'
import type { ToolPipeline } from './pipeline.ts'
import type { SandboxMode } from './sandbox.ts'
import { runTurn } from './loop.ts'
import { SessionLog } from './session.ts'
import { Observations } from './observation.ts'
import { RuntimeContext } from './context.ts'

/**
 * 子代理的三种隔离，都体现在这些字段上：
 * - 自己的会话（sessionId / history）：父日志里只留一条 tool/result；
 * - 自己的观测登记（在 spawn 时新建）：写前必读不跨代理；
 * - 自己的失败（status/output）：失败是父级看到的一条结果，不是父循环的异常。
 */
export interface SubagentBase {
  parent: SessionLog
  makeAdapter: () => LlmAdapter
  tools: readonly ToolDefinition[]
  pipeline: ToolPipeline
  sandbox: SandboxMode
  prompt: PromptAssembler
  promptContext: PromptContext
  cwd: string
  maxSteps: number
  maxParallelToolCalls?: number
}

export interface SubagentOptions extends SubagentBase {
  task: string
  fork: boolean
}

export interface AgentRecord {
  name: string
  task: string
  fork: boolean
  sessionId: string
  status: 'running' | 'done' | 'failed'
  output: string
  /** 子会话里的消息条数（fork 时会明显更多） */
  history: number
  startedAt: number
  finishedAt?: number
}

/**
 * 子代理注册表：启动即返回，结果靠 `wait` 取。
 *
 * spawn 与 fork 的差别只有一个：**初始历史**。
 * spawn 从零开始（适合脏活隔离）；fork 复制父会话的完整事件（适合"接着刚才的上下文"），
 * 因为复制的是事件而不是消息，surface 与压缩状态会一起被继承。
 */
export class SubagentRegistry {
  private readonly agents = new Map<string, AgentRecord>()
  private readonly runs = new Map<string, Promise<void>>()
  private counter = 0

  /** 启动子代理；立即返回记录（后台跑），用 `wait` 取结果。 */
  spawn(options: SubagentOptions): AgentRecord {
    this.counter += 1
    const name = `agent-${this.counter}`
    const sessionId = `sub-${name}-${Date.now().toString(36)}`
    // fork：把父会话的完整事件复制给子会话（surface 与压缩状态一起带走）；
    // spawn：干净的日志。
    const session = options.fork ? new SessionLog(sessionId, options.parent.events) : SessionLog.create(sessionId)
    const record: AgentRecord = {
      name,
      task: options.task,
      fork: options.fork,
      sessionId,
      status: 'running',
      output: '',
      history: 0,
      startedAt: Date.now(),
    }
    this.agents.set(name, record)

    const run = (async () => {
      try {
        const result = await runTurn({
          adapter: options.makeAdapter(),
          tools: options.tools,
          session,
          pipeline: options.pipeline,
          sandbox: options.sandbox,
          observations: new Observations(),
          prompt: options.prompt,
          promptContext: { ...options.promptContext },
          runtime: new RuntimeContext(),
          compaction: null,
          cwd: options.cwd,
          task: options.task,
          maxSteps: options.maxSteps,
          ...(options.maxParallelToolCalls === undefined
            ? {}
            : { maxParallelToolCalls: options.maxParallelToolCalls }),
        })
        record.status = 'done'
        record.output = result.answer || '(子代理没有给出答复)'
      } catch (error) {
        record.status = 'failed'
        record.output = error instanceof Error ? error.message : String(error)
      } finally {
        record.finishedAt = Date.now()
        record.history = session.deriveMessages().length
      }
    })()
    this.runs.set(name, run)
    return record
  }

  /** 等某个子代理结束（工具 `wait_agent` 用）。 */
  async wait(name: string): Promise<AgentRecord> {
    const run = this.runs.get(name)
    const record = this.agents.get(name)
    if (run === undefined || record === undefined) throw new Error(`未知子代理: ${name}`)
    await run
    return record
  }

  list(): AgentRecord[] {
    return [...this.agents.values()]
  }

  last(): AgentRecord | undefined {
    return [...this.agents.values()].at(-1)
  }
}
