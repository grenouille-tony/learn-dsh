/**
 * 第 3 章 · 工具
 *
 * DSH 对应：packages/core/tools（注册表/流水线）、packages/fs/tool-fs（read/write/edit）、
 *          packages/shell/tool-pwsh（命令执行）
 *
 * 与第 2 章相比，工具这一层多了三个约定：
 *   1. **失败要带错误码**：`ToolFailure(code, message)`；错误码会进 `tool/result` 事件的 `error`，
 *      模型和审计都能据此行动（DSH 里是 `HarnessError` + `ToolErrorInfo`）。
 *   2. **工具自己不知道沙箱和审批**：它们只管执行；拦不拦是流水线（policies）的事。
 *   3. **变更类工具要过观测门禁**：这也放在工具内部（DSH 里是 `fs/write-intent` 事件，
 *      位置同样在工具体内，而不是 pre-execute）。
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { SandboxMode } from './sandbox.ts'
import type { Observations } from './observation.ts'

/** 在 PATH 里找一个可执行文件（只探测，不启动）。 */
function onPath(executable: string): boolean {
  const raw = process.env.PATH ?? process.env.Path ?? ''
  const separator = process.platform === 'win32' ? ';' : ':'
  const extensions = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const dir of raw.split(separator)) {
    if (dir === '') continue
    for (const extension of extensions) {
      if (existsSync(join(dir, executable + extension))) return true
    }
  }
  return false
}

/** Windows 优先 pwsh（PowerShell 7），没有则回退系统自带的 powershell.exe（5.1）。 */
function resolveShellCommand(command: string): { file: string; argv: string[] } {
  if (process.platform === 'win32') {
    const file = onPath('pwsh') ? 'pwsh' : onPath('powershell') ? 'powershell' : 'pwsh'
    return { file, argv: ['-NoProfile', '-NonInteractive', '-Command', command] }
  }
  return { file: 'bash', argv: ['-lc', command] }
}

/**
 * 工具内部抛出的"带码错误"。它会被流水线转成 `tool/result` 的失败结果，
 * 所以 `code` 不只是日志字段——模型会看到它并据此换做法（例如 FS_NOT_OBSERVED → 先读）。
 */
export class ToolFailure extends Error {
  readonly code: string
  readonly infoName: string

  constructor(code: string, message: string, infoName = 'ToolError') {
    super(message)
    this.name = 'ToolFailure'
    this.code = code
    this.infoName = infoName
  }
}

export interface ToolContext {
  cwd: string
  mode: SandboxMode
  observations: Observations
  /** 取消信号：超时、用户取消都会 abort 它 */
  signal: AbortSignal
}

export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  /** 是否会修改磁盘。沙箱策略据此在 read-only 模式下拒绝 */
  mutating?: boolean
  /** 从参数里取出它要碰的路径，交给沙箱策略检查 */
  paths?: (args: Record<string, unknown>) => string[]
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<string>
}

export interface ToolSpec {
  name: string
  description: string
  parameters: Record<string, unknown>
}

function stringArg(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (typeof value !== 'string' || value === '') {
    throw new ToolFailure('INVALID_ARGS', `参数 ${key} 必须是非空字符串`, 'InvalidArgsError')
  }
  return value
}

/* ------------------------------------------------------------------ */
/* read_file                                                            */
/* ------------------------------------------------------------------ */

export const readFileTool: ToolDefinition = {
  name: 'read_file',
  description:
    '读取工作目录下某个文本文件。读取成功会记录一次"已观测"，这是之后修改该文件的前提。' +
    '读取不存在的路径也会记录"确认不存在"，从而允许随后创建它。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '相对于工作目录的文件路径' },
    },
    required: ['path'],
    additionalProperties: false,
  },
  paths: (args) => (typeof args.path === 'string' ? [args.path] : []),
  async execute(args, ctx) {
    const path = stringArg(args, 'path')
    const abs = resolve(ctx.cwd, path)
    let info
    try {
      info = await stat(abs)
    } catch {
      // 读不存在 = 确认不存在；随后写入走"受保护的创建"。
      ctx.observations.record({ path: abs, exists: false, mtimeMs: 0, size: 0 })
      throw new ToolFailure('ENOENT', `read_file: ${path} 不存在（已记录为"确认不存在"）`, 'FileNotFoundError')
    }
    const text = await readFile(abs, 'utf8')
    ctx.observations.record({ path: abs, exists: true, mtimeMs: info.mtimeMs, size: info.size })
    return text
  },
}

/* ------------------------------------------------------------------ */
/* write_file                                                           */
/* ------------------------------------------------------------------ */

async function currentState(abs: string): Promise<{ exists: boolean; mtimeMs: number; size: number }> {
  try {
    const info = await stat(abs)
    return { exists: true, mtimeMs: info.mtimeMs, size: info.size }
  } catch {
    return { exists: false, mtimeMs: 0, size: 0 }
  }
}

/**
 * 写文件。它自己负责**观测门禁**（不是流水线的 pre-execute 做的）：
 * 想改一个文件，必须先在本会话里"看过"它；没看过失败 FS_NOT_OBSERVED，
 * 看过之后文件又被改过则失败 FS_STALE_VERSION。
 * 为什么放在工具里：门禁需要"当前磁盘状态"与"观测记录"做比较，
 * 这属于文件工具的职责；而"路径允不允许"属于沙箱策略（流水线）。
 */
export const writeFileTool: ToolDefinition = {
  name: 'write_file',
  description: '覆盖或创建文件。必须先 read_file 过该路径（不存在的路径读一次也算），否则会被拒绝。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '相对于工作目录的文件路径' },
      content: { type: 'string', description: '要写入的完整内容' },
    },
    required: ['path', 'content'],
    additionalProperties: false,
  },
  mutating: true,
  paths: (args) => (typeof args.path === 'string' ? [args.path] : []),
  async execute(args, ctx) {
    const path = stringArg(args, 'path')
    const content = String(args.content ?? '')
    const abs = resolve(ctx.cwd, path)

    const before = await currentState(abs)
    const verdict = ctx.observations.check(abs, before)
    if (!verdict.ok) throw new ToolFailure(verdict.code, verdict.reason, 'FsObservationError')

    await writeFile(abs, content, 'utf8')
    const after = await currentState(abs)
    ctx.observations.record({ path: abs, exists: true, mtimeMs: after.mtimeMs, size: after.size })
    return `已写入 ${path}（${Buffer.byteLength(content, 'utf8')} 字节）`
  },
}

/* ------------------------------------------------------------------ */
/* run_cmd                                                              */
/* ------------------------------------------------------------------ */

export const runCmdTool: ToolDefinition = {
  name: 'run_cmd',
  description:
    '在工作目录执行一条 shell 命令并返回退出码与输出（Windows 用 PowerShell 语法）。' +
    '超时与取消由流水线控制，工具本身只负责在收到取消信号时终止子进程。',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: '要执行的命令' },
    },
    required: ['command'],
    additionalProperties: false,
  },
  async execute(args, ctx) {
    const command = stringArg(args, 'command')
    const invocation = resolveShellCommand(command)

    return await new Promise<string>((resolvePromise, rejectPromise) => {
      let child
      try {
        child = spawn(invocation.file, invocation.argv, { cwd: ctx.cwd, stdio: ['ignore', 'pipe', 'pipe'] })
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? 'SPAWN_FAILED'
        rejectPromise(new ToolFailure(code === 'EPERM' ? 'SPAWN_EPERM' : 'SPAWN_FAILED',
          `无法启动 ${invocation.file}（${code}）。在受限沙箱里这是预期行为。`, 'SpawnError'))
        return
      }

      let output = ''
      let settled = false
      const finish = (fn: () => void): void => {
        if (settled) return
        settled = true
        ctx.signal.removeEventListener('abort', onAbort)
        fn()
      }
      const onAbort = (): void => {
        child.kill()
        finish(() => rejectPromise(new ToolFailure('TOOL_ABORTED', '命令已被取消', 'AbortError')))
      }
      ctx.signal.addEventListener('abort', onAbort, { once: true })

      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString('utf8')
      })
      child.stderr.on('data', (chunk: Buffer) => {
        output += chunk.toString('utf8')
      })
      child.on('error', (error: NodeJS.ErrnoException) => {
        finish(() => rejectPromise(new ToolFailure('SPAWN_FAILED', `启动失败: ${error.message}`, 'SpawnError')))
      })
      child.on('close', (code: number | null) => {
        finish(() => resolvePromise(`退出码: ${code ?? 'null'}\n${output.trim() || '(无输出)'}`))
      })
    })
  },
}

/* ------------------------------------------------------------------ */
/* 注册表                                                               */
/* ------------------------------------------------------------------ */

export const defaultTools: readonly ToolDefinition[] = [readFileTool, writeFileTool, runCmdTool]

export function toSpecs(tools: readonly ToolDefinition[]): ToolSpec[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }))
}
