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

/**
 * 一次运行时快照要带的事实。它们**每一步都可能变**，所以不能写进系统提示词：
 * 系统提示词要稳定（缓存 + 可复现），而这些是"此刻是什么情况"。
 */
export interface RuntimeFacts {
  turn: number
  step: number
  cwd: string
  sandbox: string
  /** 工作目录里的文件数（演示"上下文可以带运行时事实"） */
  files: number
}

/**
 * 运行时上下文的采样器（进程内状态）。
 *
 * 两个业务约束决定了它的形状：
 * 1. 渲染结果必须作为 **user 消息**进入日志（否则"模型看到的时间"无法事后重建）；
 * 2. 循环会用 `replace` **替换**上一条，而不是每步追加——否则时间戳会把历史撑爆。
 * 采样器本身不进日志，也不持久化；持久的是它渲染出来的那条消息。
 */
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
