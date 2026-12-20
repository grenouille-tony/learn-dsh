/**
 * 第 4 章 · 运行时上下文
 *
 * DSH 对应：packages/context/time-context（时间上下文）
 *          与 packages/core/system-prompt 的 `PromptContext`（"以持久的 user-role 快照落地"）。
 *
 * 关键区别：**系统提示词是"我是谁"，运行时上下文是"此刻是什么情况"。**
 * 后者每隔一步就会变（时间、目录、观测到的文件），所以：
 *   - 它是 user-role 消息，不是系统提示词（系统提示词要稳定，才能命中前缀缓存）；
 *   - 每步**替换**上一条，而不是追加——否则历史会被时间戳撑爆。
 *
 * DSH 的措辞就是"Time sampled while preparing turn N, step M: …"，
 * 并且会算 "Elapsed since the preceding …"。我们照这个形状做，顺便让模型对"过了多久"有感知。
 */

export interface RuntimeFacts {
  turn: number
  step: number
  cwd: string
  sandbox: string
  /** 工作目录里的文件数（演示"上下文可以带运行时事实"） */
  files: number
}

export class RuntimeContext {
  private lastSampledAt?: number
  private lastText?: string

  /** 渲染一次快照；同样的内容重复渲染不会产生新消息（调用方据此跳过）。 */
  render(facts: RuntimeFacts, now: number = Date.now()): string {
    const elapsed = this.lastSampledAt === undefined ? '这是本次会话的第一次采样' : `${now - this.lastSampledAt}ms`
    this.lastSampledAt = now
    this.lastText = [
      `Time sampled while preparing turn ${facts.turn}, step ${facts.step}: ${new Date(now).toISOString()}`,
      `工作目录：${facts.cwd}`,
      `沙箱：${facts.sandbox}`,
      `工作目录文件数：${facts.files}`,
      `Elapsed since the preceding sample: ${elapsed}`,
    ].join('\n')
    return this.lastText
  }

  /** 上一次渲染出来的文本（未渲染过时 undefined）。 */
  previous(): string | undefined {
    return this.lastText
  }
}
