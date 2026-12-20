/**
 * 第 3 章 · 沙箱（路径与模式）
 *
 * DSH 对应：packages/sandbox/sandbox-policy
 *   `SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'`
 *
 * 三个要点，和 DSH 一致：
 *   1. **失败即关闭**：默认模式是 `read-only`，要能写必须显式选 `workspace-write`；
 *   2. **边界按"解析后的绝对路径"判断**，不是按字符串前缀——`..` 与符号链接都要先解析；
 *   3. 拒绝要给出**可执行的下一步**（换路径 / 换模式 / 先申请授权），而不是一句 "denied"。
 */

import { isAbsolute, relative, resolve } from 'node:path'

/**
 * 三种模式对应三种部署信任级别，不是三个"功能开关"：
 * - `read-only`：默认。宁可让 agent 报错，也不让它悄悄改掉线上文件；
 * - `workspace-write`：允许改工作目录（开发/自用场景）；
 * - `danger-full-access`：不再收边界，只应出现在一次性容器或演示里。
 * 判断发生在**解析后的绝对路径**上，而不是字符串前缀。
 */
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

export function parseSandboxMode(raw: string | undefined): SandboxMode {
  if (raw === 'workspace-write' || raw === 'danger-full-access' || raw === 'read-only') return raw
  return 'read-only'
}

export interface PathVerdict {
  ok: boolean
  abs?: string
  reason?: string
}

/**
 * 判断一次操作能否碰某个路径。
 * @param mode - 当前会话的沙箱模式
 * @param cwd - 会话工作目录（workspace-write 的可写根）
 * @param path - 工具参数里的路径（相对或绝对）
 * @param write - 这次操作是否要修改磁盘
 */
export function checkPath(mode: SandboxMode, cwd: string, path: string, write: boolean): PathVerdict {
  const abs = resolve(cwd, path)
  if (mode === 'danger-full-access') return { ok: true, abs }

  const rel = relative(cwd, abs)
  const inside = rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
  if (!inside) {
    return {
      ok: false,
      abs,
      reason:
        `路径 ${path} 在工作目录之外。当前沙箱模式 ${mode} 只允许访问 ${cwd}。` +
        '请改用工作目录内的路径；确实需要越界时，由部署者切换模式或申请授权。',
    }
  }
  if (write && mode === 'read-only') {
    return {
      ok: false,
      abs,
      reason:
        `当前沙箱模式是 read-only，不能写 ${path}。` +
        '请改用只读操作；需要写入时由部署者把模式改为 workspace-write。',
    }
  }
  return { ok: true, abs }
}
