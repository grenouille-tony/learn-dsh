/**
 * 第 6 章 · 后台任务（jobs）
 *
 * DSH 对应：packages/jobs（`JobId`、producer 约定、`ctx.jobs`）与 packages/jobs/tool-jobs
 *          （模型可调的 `job_list` / `job_output` / `job_kill`）。
 *
 * 为什么需要它：有些操作要跑几十秒。让整轮等它，模型就只能干瞪眼；
 * 让它"后台跑 + 完成后通知"，循环才能继续做别的事。
 *
 * 关键设计：**任务完成不是"轮询发现"，而是"通知注入"**——
 * job 结算时把一条消息排进队列，下一 step 开头作为 `job-notice` 消息进入历史
 * （DSH 用 `agent.inject()` 做同样的事）。
 */

/**
 * 一个后台任务在业务上的四种状态。注意 `killed` 不是 `failed`：
 * 前者是"人主动停的"，后者是"它自己坏了"——审计与重试策略完全不同。
 */
export type JobStatus = 'running' | 'done' | 'failed' | 'killed'

export interface JobRecord {
  id: string
  label: string
  status: JobStatus
  /** 完成后可读的输出（失败时是错误信息） */
  output: string
  startedAt: number
  finishedAt?: number
  /** 是否已经把完成通知投递给会话 */
  notified: boolean
}

export interface JobStartOptions {
  label: string
  run: (signal: AbortSignal) => Promise<string>
}

/**
 * 任务注册表：让"跑得慢的活"不堵住整轮对话。
 *
 * 三条业务约束：
 * 1. `start` 立即返回 id，调用方不等待；
 * 2. 结算后不是"等模型来轮询"，而是进 `takeSettled()` 队列，由循环在下一步开头注入通知；
 * 3. 通知**只投递一次**（`notified` 标记），否则同一件事会刷满历史。
 */
export class JobRegistry {
  private readonly jobs = new Map<string, JobRecord>()
  private readonly controllers = new Map<string, AbortController>()
  private readonly runs = new Map<string, Promise<void>>()
  private counter = 0

  /** 启动一个后台任务；立即返回 job id，不等它跑完。 */
  start(options: JobStartOptions): JobRecord {
    this.counter += 1
    const id = `job-${this.counter}`
    const record: JobRecord = {
      id,
      label: options.label,
      status: 'running',
      output: '',
      startedAt: Date.now(),
      notified: false,
    }
    this.jobs.set(id, record)
    const controller = new AbortController()
    this.controllers.set(id, controller)
    this.runs.set(
      id,
      (async () => {
        try {
          record.output = await options.run(controller.signal)
          record.status = 'done'
        } catch (error) {
          record.status = controller.signal.aborted ? 'killed' : 'failed'
          record.output = error instanceof Error ? error.message : String(error)
        } finally {
          record.finishedAt = Date.now()
        }
      })(),
    )
    return record
  }

  list(): JobRecord[] {
    return [...this.jobs.values()]
  }

  get(id: string): JobRecord | undefined {
    return this.jobs.get(id)
  }

  /** 等一个任务结算（工具 `job_output` 的"等待"模式用）。 */
  async wait(id: string): Promise<JobRecord> {
    await this.runs.get(id)
    const record = this.jobs.get(id)
    if (record === undefined) throw new Error(`未知任务: ${id}`)
    return record
  }

  kill(id: string): boolean {
    const controller = this.controllers.get(id)
    if (controller === undefined) return false
    controller.abort()
    return true
  }

  /** 取出所有"已结算但还没通知"的任务，并标记为已通知（按结算时间排序）。 */
  takeSettled(): JobRecord[] {
    const settled: JobRecord[] = []
    for (const record of this.jobs.values()) {
      if (record.notified) continue
      if (record.status === 'running') continue
      record.notified = true
      settled.push(record)
    }
    return settled.sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0))
  }
}
