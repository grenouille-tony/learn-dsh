/**
 * 第 3 章 · 配置
 *
 * 相比第 2 章多了三类"部署差异"——它们本来就不该写死在代码里（DSH 的规矩：
 * 部署可变的选项必须是校验过的 Config 字段）：
 *   - 沙箱模式（read-only / workspace-write / danger-full-access）
 *   - 单次工具调用的时间预算
 *   - 大输出落盘阈值
 */

import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseSandboxMode, type SandboxMode } from './sandbox.ts'

export interface Config {
  apiKey: string
  baseUrl: string
  model: string
  /** agent 的工作目录（默认 <仓库章节>/workspace，测试不会污染源码目录） */
  cwd: string
  sessionsDir: string
  /** 大输出落盘根目录 */
  spillDir: string
  maxSteps: number
  mock: boolean
  sandbox: SandboxMode
  /** 单次工具调用预算（毫秒） */
  timeoutMs: number
  /** 超过多少字符就把结果落盘 */
  spillMaxChars: number
  /** 无人值守地批准所有 ask（等价于 DSH 里配了一个总说 yes 的 answerer） */
  approveAll: boolean
  verbose: boolean
}

export interface ConfigInput {
  mock: boolean
  approveAll: boolean
  verbose: boolean
  sandbox?: string
  timeoutMs?: number
  spillMaxChars?: number
}

export function loadConfig(input: ConfigInput): Config {
  const cwd = resolve(process.env.WORKSPACE_DIR ?? join(process.cwd(), 'workspace'))
  mkdirSync(cwd, { recursive: true })
  return {
    apiKey: process.env.DEEPSEEK_API_KEY ?? '',
    baseUrl: (process.env.LLM_BASE_URL ?? 'https://api.deepseek.com').replace(/\/+$/, ''),
    model: process.env.LLM_MODEL ?? 'deepseek-chat',
    cwd,
    sessionsDir: resolve(process.env.SESSION_DIR ?? join(process.cwd(), '.sessions')),
    spillDir: resolve(process.env.SPILL_DIR ?? join(cwd, '.spills')),
    maxSteps: Number(process.env.MAX_STEPS ?? 20),
    mock: input.mock,
    sandbox: parseSandboxMode(input.sandbox ?? process.env.SANDBOX_MODE ?? 'workspace-write'),
    timeoutMs: input.timeoutMs ?? Number(process.env.TOOL_TIMEOUT_MS ?? 30_000),
    spillMaxChars: input.spillMaxChars ?? Number(process.env.SPILL_MAX_CHARS ?? 4_000),
    approveAll: input.approveAll,
    verbose: input.verbose,
  }
}
