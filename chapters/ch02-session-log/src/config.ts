/**
 * 第 2 章 · 配置
 *
 * 相比第 1 章多了一个 `sessionsDir`：会话日志落盘的位置。
 * DSH 里对应 settings 的 `sessionPersistence` 配置（`packages/session/session-persistence-jsonl`
 * 的必填字段就是一个根目录）。
 */

import { join } from 'node:path'

export interface Config {
  apiKey: string
  baseUrl: string
  model: string
  /** agent 的工作目录：文件路径的解析基准，也是会话日志归属的项目目录 */
  cwd: string
  /** 会话日志根目录；默认 <cwd>/.sessions */
  sessionsDir: string
  maxSteps: number
  mock: boolean
}

export function loadConfig(cwd: string, mock: boolean): Config {
  return {
    apiKey: process.env.DEEPSEEK_API_KEY ?? '',
    baseUrl: (process.env.LLM_BASE_URL ?? 'https://api.deepseek.com').replace(/\/+$/, ''),
    model: process.env.LLM_MODEL ?? 'deepseek-chat',
    cwd,
    sessionsDir: process.env.SESSION_DIR ?? join(cwd, '.sessions'),
    maxSteps: Number(process.env.MAX_STEPS ?? 20),
    mock,
  }
}
