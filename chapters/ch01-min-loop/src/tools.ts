/**
 * 工具：模型能"做"的事（read_file / run_cmd）
 *
 * DSH 对应：packages/core/tools（注册表 + 执行流水线）、packages/fs/tool-fs、packages/shell/tool-pwsh
 *
 * 一个工具由两部分组成：
 * - 声明（name / description / parameters）：给模型看，决定它会不会用、怎么用；
 * - 执行（execute）：真干活，只在这里碰真实世界。
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { ToolCall, ToolSpec } from './types.ts'

/* ------------------------------------------------------------------ *
 * 一、工具契约
 * ------------------------------------------------------------------ */

/** 工具执行时能拿到的环境。目前只有工作目录，后续章节会加沙箱模式、取消信号等。 */
export interface ToolContext {
  /** 所有相对路径的基准目录，也是"允许访问的边界" */
  cwd: string
}

/** 一个工具的完整定义。 */
export interface ToolDefinition extends ToolSpec {
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<string>
}

/** 工具执行结果。第 1 章只有内容与是否失败；第 3 章会加上错误码等。 */
export interface ToolOutcome {
  content: string
  isError: boolean
}

/** 输出上限：不截断的话，一次 `cat` 就能把上下文塞满。 */
const MAX_OUTPUT_CHARS = 8_000
const MAX_READ_CHARS = 20_000

/** 截断并注明省略了多少字符——让模型知道"还有更多"，而不是以为自己看全了。 */
function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text
  const omitted = text.length - limit
  return `${text.slice(0, limit)}\n…[已截断，省略 ${omitted} 字符]`
}

/** 构造一个"失败"结果（而不是抛异常——原因见文件末尾 runTool 的注释）。 */
function fail(message: string): ToolOutcome {
  return { content: message, isError: true }
}

/* ------------------------------------------------------------------ *
 * 二、read_file
 * ------------------------------------------------------------------ */

export const readFileTool: ToolDefinition = {
  name: 'read_file',
  description:
    '读取工作目录下某个文本文件的内容。路径必须相对于工作目录，输出超过 20000 字符会被截断。',
  // parameters 是一个 JSON Schema：模型据此产出参数，第 3 章会真正按它校验。
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '相对于工作目录的文件路径，例如 src/main.ts' },
    },
    required: ['path'],
    additionalProperties: false,
  },
  async execute(args, ctx) {
    const path = String(args.path ?? '')
    if (!path) throw new Error('缺少参数 path')

    // 边界检查：解析后的路径必须落在工作目录内。
    // 先 resolve 再 relative，才能挡住 ../ 和绝对路径——这是"沙箱"最原始的形态。
    const abs = resolve(ctx.cwd, path)
    const rel = relative(ctx.cwd, abs)
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`拒绝访问工作目录之外的路径: ${path}`)
    }

    const text = await readFile(abs, 'utf8')
    return truncate(text, MAX_READ_CHARS)
  },
}

/* ------------------------------------------------------------------ *
 * 三、run_cmd
 * ------------------------------------------------------------------ */

/** 单次命令的硬超时：没有超时的 agent 会卡在一个 `npm install` 上永远不动。 */
const COMMAND_TIMEOUT_MS = 60_000

/** 在 PATH 里找一个可执行文件（不真的启动它，仅用于选 shell）。 */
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

/**
 * 按平台选 shell：Windows 优先 PowerShell 7（pwsh），没有就退回系统自带的
 * Windows PowerShell 5.1（powershell.exe，家里/公司机器上通常只有它）。
 * 其它平台用 bash。
 *
 * 注意：5.1 不支持 `&&`、三目 `?:` 等新语法，模型写的命令可能需要调整——
 * 这类失败会作为工具结果返回，模型会自己换写法。
 */
export function shellInvocation(command: string): { file: string; args: string[] } {
  if (process.platform === 'win32') {
    const file = onPath('pwsh') ? 'pwsh' : onPath('powershell') ? 'powershell' : 'pwsh'
    return { file, args: ['-NoProfile', '-NonInteractive', '-Command', command] }
  }
  return { file: 'bash', args: ['-lc', command] }
}

/**
 * 把"启动子进程失败"翻译成一句人能读懂的话。
 *
 * spawn 有两种失败形态：参数非法/被沙箱禁止时**同步抛错**，启动后失败才走 'error' 事件。
 * 两条路径都要接，否则会漏掉最常见的那种。
 */
function explainSpawnError(err: NodeJS.ErrnoException, file: string): Error {
  if (err.code === 'EPERM') {
    return new Error(
      'spawn EPERM：当前进程不允许创建子进程（常见于沙箱、受限容器或编辑器内置终端）。' +
        '这不是代码 bug，请在自己的终端里运行教学项目。',
    )
  }
  if (err.code === 'ENOENT') {
    return new Error(
      `找不到可执行文件 ${file}。Windows 上需要 PowerShell：优先 pwsh（PowerShell 7），` +
        '没有则用系统自带的 powershell.exe（Windows PowerShell 5.1）；请确认它在 PATH 中。',
    )
  }
  return err
}

export const runCmdTool: ToolDefinition = {
  name: 'run_cmd',
  description:
    '在工作目录执行一条 shell 命令并返回 stdout/stderr 与退出码（超时 60 秒，输出超过 8000 字符会被截断）。' +
    'Windows 上用 PowerShell：优先 pwsh（7.x），没有则回退 Windows PowerShell 5.1（不支持 && 等新语法）；' +
    '其它平台用 bash。',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: '要执行的命令' },
    },
    required: ['command'],
    additionalProperties: false,
  },
  async execute(args, ctx) {
    const command = String(args.command ?? '')
    if (!command) throw new Error('缺少参数 command')
    const { file, args: shellArgs } = shellInvocation(command)

    // 用 Promise 包住回调式的子进程 API：谁先发生（结束 / 失败 / 超时）谁决定结果。
    return await new Promise<string>((resolvePromise, rejectPromise) => {
      let child: ReturnType<typeof spawn>
      try {
        child = spawn(file, shellArgs, { cwd: ctx.cwd, stdio: ['ignore', 'pipe', 'pipe'] })
      } catch (error) {
        rejectPromise(explainSpawnError(error as NodeJS.ErrnoException, file))
        return
      }

      // 累积输出；done 保证"结束 / 出错 / 超时"三条路径里只有第一条生效。
      let out = ''
      let done = false

      // 超时路径：杀掉子进程，别留孤儿；把已经产出的输出一起交回去，方便排查。
      const timer = setTimeout(() => {
        if (done) return
        done = true
        child.kill()
        resolvePromise(`[超时 ${COMMAND_TIMEOUT_MS}ms，已终止]\n${truncate(out, MAX_OUTPUT_CHARS)}`)
      }, COMMAND_TIMEOUT_MS)

      // stdout 与 stderr 合并成一份输出：模型关心的是"命令说了什么"，不关心是哪个流。
      child.stdout.on('data', (d: Buffer) => {
        out += d.toString('utf8')
      })
      child.stderr.on('data', (d: Buffer) => {
        out += d.toString('utf8')
      })

      // 启动失败（例如 ENOENT）走这里；与上面的同步 catch 各自负责一种失败形态。
      child.on('error', (err: NodeJS.ErrnoException) => {
        if (done) return
        done = true
        clearTimeout(timer)
        rejectPromise(explainSpawnError(err, file))
      })

      // 正常结束：退出码 + 输出（空输出也要给一句，否则模型会以为工具没返回内容）。
      child.on('close', (code: number | null) => {
        if (done) return
        done = true
        clearTimeout(timer)
        const body = truncate(out.trim(), MAX_OUTPUT_CHARS) || '(无输出)'
        resolvePromise(`退出码: ${code ?? 'null'}\n${body}`)
      })
    })
  },
}

/* ------------------------------------------------------------------ *
 * 四、注册表与执行器
 * ------------------------------------------------------------------ */

export const defaultTools: readonly ToolDefinition[] = [readFileTool, runCmdTool]

/** 把工具定义转成给模型的 schema 列表（只挑模型需要的字段）。 */
export function toSpecs(tools: readonly ToolDefinition[]): ToolSpec[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }))
}

/**
 * 执行一次工具调用。
 *
 * 最重要的约定：**除了进程级灾难，一切失败都变成 ToolOutcome（isError: true）返回**。
 * 因为对模型来说，"工具报错"是它下一步行动的依据；而抛异常会直接终止整个循环，
 * 模型连纠错的机会都没有。
 */
export async function runTool(
  tools: readonly ToolDefinition[],
  call: ToolCall,
  ctx: ToolContext,
): Promise<ToolOutcome> {
  // 未知工具：不要抛异常，回一条"可用工具有哪些"，模型下一轮就能自己改。
  const tool = tools.find((t) => t.name === call.name)
  if (!tool) return fail(`未知工具: ${call.name}（可用: ${tools.map((t) => t.name).join(', ')}）`)

  // 模型偶尔会给出坏 JSON：同样当成结果返回，而不是炸掉循环。
  if ('__parseError' in call.args) {
    return fail(`工具参数不是合法 JSON，无法执行: ${String(call.args.__parseError).slice(0, 200)}`)
  }

  try {
    return { content: await tool.execute(call.args, ctx), isError: false }
  } catch (error) {
    // 工具内部抛错（例如文件不存在）也统一转成失败结果。
    const message = error instanceof Error ? error.message : String(error)
    return fail(`${tool.name} 执行失败: ${message}`)
  }
}
