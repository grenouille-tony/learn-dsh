/**
 * 第 3 章 · 观测登记（写前必读）
 *
 * DSH 对应：packages/fs/fs-observation-policy
 *
 * 规则比"写之前必须读过"多一点，都是 DSH 的真实行为：
 *   - 没读过就改 → `FS_NOT_OBSERVED`，并告诉模型"先读再重试"；
 *   - 读过之后文件又变了（mtime/大小不同）→ `FS_STALE_VERSION`，要求重读；
 *   - **读一个不存在的路径 = 确认它不存在**，于是随后的写入是"受保护的创建"，
 *     不会覆盖别人刚建出来的同名文件。
 *
 * 一个容易被忽略的点：DSH 的观测是**运行时状态**，不是会话状态。
 * 恢复会话后观测为空，必须重新读——这是刻意的：重启期间文件可能已经变了。
 */

export interface Observation {
  /** 解析后的绝对路径 */
  path: string
  exists: boolean
  mtimeMs: number
  size: number
}

export type ObservationVerdict =
  | { ok: true }
  | { ok: false; code: 'FS_NOT_OBSERVED' | 'FS_STALE_VERSION'; reason: string }

/**
 * 观测登记表：记录"这个会话看过哪些文件、看到的是什么版本"。
 *
 * 它是**运行时状态**，刻意不持久化：恢复会话后必须重新读——
 * 因为重启期间文件可能已经被别人改了，"我记得它长这样"是危险的记忆。
 * 规则有四条：没读过不许改；读过但文件变了要重读；读不存在的等于确认不存在；
 * 变更成功后自身也刷新观测（否则连续写两次会被自己挡住）。
 */
export class Observations {
  private readonly seen = new Map<string, Observation>()

  /** 记录一次"看过了"：存在（带 mtime/大小）或确认不存在。 */
  record(observation: Observation): void {
    this.seen.set(observation.path, observation)
  }

  get(path: string): Observation | undefined {
    return this.seen.get(path)
  }

  /**
   * 变更前门禁。
   * @param path - 绝对路径
   * @param current - 当前磁盘状态（调用方已 stat 过）
   */
  check(path: string, current: { exists: boolean; mtimeMs: number; size: number }): ObservationVerdict {
    const observed = this.seen.get(path)
    if (observed === undefined) {
      return {
        ok: false,
        code: 'FS_NOT_OBSERVED',
        reason: `cannot modify "${path}": file has not been read — read the file, then retry`,
      }
    }
    if (observed.exists !== current.exists) {
      return {
        ok: false,
        code: 'FS_STALE_VERSION',
        reason: `"${path}" changed since it was read — read it again, then retry`,
      }
    }
    if (observed.exists && (observed.mtimeMs !== current.mtimeMs || observed.size !== current.size)) {
      return {
        ok: false,
        code: 'FS_STALE_VERSION',
        reason: `"${path}" changed since it was read — read it again, then retry`,
      }
    }
    return { ok: true }
  }

  /** 观测是运行时状态：新会话、恢复的会话都从空开始。 */
  clear(): void {
    this.seen.clear()
  }
}
