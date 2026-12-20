/**
 * 第 5 章 · 配置（含组合文件）
 *
 * DSH 对应：profile 的 `cordis.patch.yml`（配置决定挂哪些插件/能力）。
 *
 * 本章引入 `agent.config.json`：**用什么模型、挂哪些插件、读哪个技能目录、连哪些 MCP server**
 * 全部写在文件里。改能力不改代码——这就是"组合优于编码"。
 *
 * 未知插件 / 未知 transport 会**加载失败**（而不是静默忽略）：配置错误必须大声失败。
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseSandboxMode, type SandboxMode } from './sandbox.ts'

export interface McpServerConfig {
  name: string
  transport: 'memory' | 'stdio'
  /** stdio 传输要启动的命令 */
  command?: string
  args?: string[]
}

export interface AgentConfigFile {
  provider?: string
  plugins?: string[]
  skillsDirs?: string[]
  mcpServers?: McpServerConfig[]
}

export interface Config {
  apiKey: string
  baseUrl: string
  model: string
  /** 选哪个模型适配器（deepseek / scripted） */
  provider: string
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
  maxContextChars: number
  keepTail: number
  compact: boolean
  /** 单个并行组的上限（有界并发） */
  maxParallelToolCalls: number
  /** 组合：插件名列表 */
  plugins: string[]
  /** 技能目录（相对配置文件所在目录解析） */
  skillsDirs: string[]
  /** MCP server 列表 */
  mcpServers: McpServerConfig[]
  /** 组合文件路径（不存在时用默认值） */
  configPath: string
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
  maxParallelToolCalls?: number
  configPath?: string
}

export function readAgentConfig(path: string): AgentConfigFile {
  if (!existsSync(path)) return {}
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as AgentConfigFile
  for (const server of parsed.mcpServers ?? []) {
    if (server.transport === 'stdio' && (server.command === undefined || server.command === '')) {
      throw new Error(`MCP server "${server.name}" 使用 stdio 但没有配置 command`)
    }
  }
  return parsed
}

export function loadConfig(input: ConfigInput): Config {
  const cwd = resolve(process.env.WORKSPACE_DIR ?? join(process.cwd(), 'workspace'))
  mkdirSync(cwd, { recursive: true })
  // 默认读"章节目录下的 agent.config.json"（相对于本文件，而不是进程 cwd）：
  // 这样从仓库根、章节目录或任意位置启动，都拿到同一份组合配置。
  const chapterConfig = fileURLToPath(new URL('../agent.config.json', import.meta.url))
  const configPath = resolve(input.configPath ?? process.env.AGENT_CONFIG ?? chapterConfig)
  const file = readAgentConfig(configPath)
  const configDir = resolve(configPath, '..')

  return {
    apiKey: process.env.DEEPSEEK_API_KEY ?? '',
    baseUrl: (process.env.LLM_BASE_URL ?? 'https://api.deepseek.com').replace(/\/+$/, ''),
    model: process.env.LLM_MODEL ?? 'deepseek-chat',
    provider: input.mock ? 'scripted' : file.provider ?? 'deepseek',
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
    maxParallelToolCalls: input.maxParallelToolCalls ?? Number(process.env.MAX_PARALLEL_TOOL_CALLS ?? 4),
    plugins: file.plugins ?? [],
    skillsDirs: (file.skillsDirs ?? ['skills']).map((dir) => resolve(configDir, dir)),
    mcpServers: file.mcpServers ?? [],
    configPath,
  }
}
