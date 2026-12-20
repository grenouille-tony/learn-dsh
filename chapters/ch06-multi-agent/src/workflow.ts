/**
 * 第 6 章 · 工作流脚本
 *
 * DSH 对应：packages/workflow 与 packages/workflow/tool-workflow（模型写一段 JS，
 *          用 `agent()` / `parallel()` / `pipeline()` / `phase()` 扇出子代理）。
 *
 * 这里用 node:vm 执行脚本，注入四个能力：
 *   agent(task)            起一个子代理并等它返回
 *   parallel(thunks)       并发跑多个 thunk
 *   pipeline(items, ...stages)  每个 item 顺序过多个 stage（**没有阶段间屏障**）
 *   log(msg) / phase(title)      过程记录
 *
 * ⚠️ vm 不是安全沙箱（能逃逸）。DSH 在这里有自己的审批与资源限制；
 * 教学版只在 `multi-demo` 与本地实验里用，绝不要把不受信任的脚本喂进来。
 */

import { createContext, runInContext } from 'node:vm'

/**
 * 脚本能用的能力只有一个：`agent(task)`。其余（读文件、跑命令）都由子代理自己做，
 * 脚本本身不该有副作用——这样"编排失败"最多是白跑，不会写坏东西。
 */
export interface WorkflowHost {
  /** 起一个子代理，返回它的最终答复 */
  runAgent(task: string): Promise<string>
}

export interface WorkflowOutcome {
  value: unknown
  logs: string[]
  phases: string[]
  durationMs: number
}

/**
 * 跑一段编排脚本。安全边界必须说清楚：`vm` **不是沙箱**（可逃逸），
 * 只适合本地实验与可信脚本；真实产品要在这里加审批与资源限制（DSH 有自己的策略）。
 * 返回值带上 logs 与 phases，是为了让"脚本怎么跑的"可被审计，而不是只看最终结果。
 */
export async function runWorkflowScript(
  script: string,
  args: unknown,
  host: WorkflowHost,
  timeoutMs = 30_000,
): Promise<WorkflowOutcome> {
  const logs: string[] = []
  const phases: string[] = []
  const startedAt = Date.now()

  const sandbox = {
    args,
    log: (message: unknown) => logs.push(String(message)),
    phase: (title: unknown) => phases.push(String(title)),
    agent: async (task: unknown) => host.runAgent(String(task)),
    parallel: async (thunks: unknown[]) =>
      await Promise.all(thunks.map(async (thunk) => await (thunk as () => Promise<unknown>)())),
    pipeline: async (items: unknown[], ...stages: unknown[]) => {
      const results: unknown[] = []
      for (const item of items) {
        let value: unknown = item
        for (const stage of stages) {
          value = await (stage as (value: unknown, item: unknown) => Promise<unknown>)(value, item)
        }
        results.push(value)
      }
      return results
    },
  }
  const context = createContext(sandbox)
  const wrapped = `(async () => {\n${script}\n})()`
  const value = await runInContext(wrapped, context, { timeout: timeoutMs, filename: 'workflow.js' })
  return { value, logs, phases, durationMs: Date.now() - startedAt }
}
