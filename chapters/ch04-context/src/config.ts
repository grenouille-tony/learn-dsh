/**
 * 第 4 章 · 配置
 *
 * 新增三项与"上下文预算"有关的配置：
 *   - `maxContextChars`：历史超过多少字符就压缩；
 *   - `keepTail`：压缩时保留最近多少个消息节点；
 *   - `compact`：总开关。
 *
 * 它们都是部署差异，不该写死（DSH 的 `Config` 原则：可配置项必须校验后从配置来）。
 */

import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseSandboxMode, type SandboxMode } from './sandbox.ts'

export interface Config {
  apiKey: string
  baseUrl: string
  model: string
  cwd: string
  sessionsDir: string
  spillDir: string
  maxSteps: number
  mock: boolean
  sandbox: SandboxMode
  timeoutMs: number
  spillMaxChars: number
  approveAll: boolean
  verbose: boolean
  /** 历史超过多少字符触发压缩 */
  maxContextChars: number
  /** 压缩时保留的尾部消息节点数 */
  keepTail: number
  /** 是否启用压缩 */
  compact: boolean
}

export interface ConfigInput {
  mock: boolean
  approveAll: boolean
  verbose: boolean
  sandbox?: string
  timeoutMs?: number
  spillMaxChars?: number
  maxContextChars?: number
  keepTail?: number
  compact?: boolean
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
    maxContextChars: input.maxContextChars ?? Number(process.env.MAX_CONTEXT_CHARS ?? 4_000),
    keepTail: input.keepTail ?? Number(process.env.KEEP_TAIL ?? 4),
    compact: input.compact ?? true,
  }
}
