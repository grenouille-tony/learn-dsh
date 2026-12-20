/**
 * 第 3 章 · 入口
 *
 * 新增的东西：
 *   - 子命令 `demo`：不调用模型，逐个触发每道关卡（校验/沙箱/审批/落盘/超时）；
 *   - 参数 `--approve`（自动批准）、`--read-only`、`--danger`、`--timeout=MS`、`--spill=CHARS`；
 *   - 每次调用都会打印它在流水线里经过了哪些阶段（加 `--verbose`）。
 */

import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { loadConfig, type Config } from './config.ts'
import {
  createDeepSeekAdapter,
  createDynamicAdapter,
  type LlmAdapter,
  type LlmRequest,
  type LlmResponse,
} from './llm.ts'
import { runTurn, type TurnResult } from './loop.ts'
import { defaultTools } from './tools.ts'
import { Observations } from './observation.ts'
import { ToolPipeline, type Phase, type ToolExecution } from './pipeline.ts'
import { commandPolicy, sandboxPolicy, spillPolicy } from './policies.ts'
import { SessionLog } from './session.ts'
import {
  SessionFile,
  createSessionId,
  listSessions,
  readSessionFile,
  sessionPath,
} from './persistence.ts'
import { describeEvent, type SessionEvent } from './events.ts'
import { runDemo } from './demo.ts'
import type { Message } from './types.ts'

const USAGE = `用法:
  node src/main.ts run [任务]              新建会话并跑一轮
  node src/main.ts resume <id> [任务]      恢复会话并再跑一轮
  node src/main.ts replay <id>             从日志重放对话（不调模型）
  node src/main.ts inspect <id>            查看事件表与派生结果
  node src/main.ts list                    列出会话
  node src/main.ts simulate-crash          造一个崩溃现场
  node src/main.ts demo                    演示每道关卡（模型不参与）

选项:
  --mock              不调用真实模型
  --approve           自动批准所有需要审批的调用
  --read-only         沙箱切到 read-only（拒绝一切变更）
  --danger            沙箱切到 danger-full-access（不要在生产这么用）
  --timeout=MS        单次工具调用预算（默认 30000）
  --spill=CHARS       大输出落盘阈值（默认 4000）
  --verbose           打印流水线阶段`

interface Flags {
  mock: boolean
  approveAll: boolean
  verbose: boolean
  sandbox?: string
  timeoutMs?: number
  spillMaxChars?: number
}

function parseArgs(argv: readonly string[]): { flags: Flags; rest: string[] } {
  const flags: Flags = { mock: false, approveAll: false, verbose: false }
  const rest: string[] = []
  for (const arg of argv) {
    if (arg === '--mock') flags.mock = true
    else if (arg === '--approve') flags.approveAll = true
    else if (arg === '--verbose') flags.verbose = true
    else if (arg === '--read-only') flags.sandbox = 'read-only'
    else if (arg === '--danger') flags.sandbox = 'danger-full-access'
    else if (arg.startsWith('--timeout=')) flags.timeoutMs = Number(arg.slice('--timeout='.length))
    else if (arg.startsWith('--spill=')) flags.spillMaxChars = Number(arg.slice('--spill='.length))
    else rest.push(arg)
  }
  return { flags, rest }
}

function buildSystemPrompt(cwd: string, toolNames: string[]): string {
  return [
    '你是一个在本地工作目录里工作的 AI 助手。',
    `当前工作目录：${cwd}`,
    `可用工具：${toolNames.join(', ')}。`,
    '',
    '硬规则：',
    '1. 改文件之前必须先 read_file 该路径；如果文件还不存在，也先读一次（这表示确认它不存在），然后再创建。',
    '2. 只能使用工作目录内的路径；越界会被拒绝。',
    '3. 工具会返回错误码，例如 INVALID_ARGS（参数不对）、FS_NOT_OBSERVED（没读过就要写）、',
    '   DENIED_BY_POLICY（被策略拒绝）、APPROVAL_REQUIRED（需要人工批准）、TOOL_TIMEOUT（超时）。',
    '   按错误提示修正做法，不要重复同一个调用。',
    '4. 如果结果提示"已落盘"，说明内容太大；确实需要细节时再读取它给出的路径。',
    '5. 任务完成后用简洁中文说明你做了什么、结论是什么。',
  ].join('\n')
}

/** 离线脚本：先违规写 → 被拒 → 读一次确认不存在 → 再写成功 → 跑命令。 */
function scriptedRun(req: LlmRequest): LlmResponse {
  const toolResults = req.messages.filter((message) => message.role === 'tool').length
  switch (toolResults) {
    case 0:
      return {
        text: '先把结论写到 notes.md。',
        toolCalls: [{ id: 'ch03-call-1', name: 'write_file', args: { path: 'notes.md', content: 'ch03 ok' } }],
      }
    case 1:
      return {
        text: '被拒了，我先读一下这个文件再写。',
        toolCalls: [{ id: 'ch03-call-2', name: 'read_file', args: { path: 'notes.md' } }],
      }
    case 2:
      return {
        text: '现在再写一次。',
        toolCalls: [{ id: 'ch03-call-3', name: 'write_file', args: { path: 'notes.md', content: 'ch03 ok' } }],
      }
    case 3:
      return {
        text: '写好了，跑个命令确认环境。',
        toolCalls: [{ id: 'ch03-call-4', name: 'run_cmd', args: { command: 'echo chapter3' } }],
      }
    default:
      return {
        text:
          '（mock）我按规则完成了：先读、再写 notes.md，并执行了一条命令。' +
          '如果命令返回 SPAWN_EPERM，说明宿主沙箱不允许派生子进程，这不是 agent 的错。',
        toolCalls: [],
      }
  }
}

function resolveAdapter(config: Config, mode: 'run' | 'resume'): LlmAdapter {
  if (config.mock) {
    if (mode === 'resume') {
      return createDynamicAdapter('resume-echo', (req) => {
        const roles = req.messages.map((m) => m.role).join(' → ')
        return {
          text: `（mock 恢复）历史共 ${req.messages.length} 条：${roles}。注意观测已重置，写文件需要重新读。`,
          toolCalls: [],
        }
      })
    }
    return createDynamicAdapter('scripted', scriptedRun)
  }
  if (!config.apiKey) throw new Error('缺少 DEEPSEEK_API_KEY。想先离线体验请加 --mock。')
  return createDeepSeekAdapter({ apiKey: config.apiKey, baseUrl: config.baseUrl, model: config.model })
}

/** 审批通道：--approve → 总是批准；TTY → 问一句；否则没有通道（fail-closed）。 */
/**
 * 审批通道的三种形态（业务上是三种部署环境）：
 * - `--approve`：无人值守（CI/演示），总是批准——**只适合教学与测试**；
 * - 有终端：逐次询问（真实交互式使用）；
 * - 都没有：返回 undefined，流水线据此 fail-closed（后台任务不能"默认同意"）。
 */
function makeApprover(config: Config): ((exec: ToolExecution, reason: string) => Promise<boolean>) | undefined {
  if (config.approveAll) {
    return async (_exec, reason) => {
      console.log(`   [审批] 自动批准：${reason}`)
      return true
    }
  }
  if (process.stdin.isTTY === true) {
    return async (_exec, reason) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      try {
        const answer = await rl.question(`\n需要批准：${reason}\n批准？[y/N] `)
        return /^y(es)?$/i.test(answer.trim())
      } finally {
        rl.close()
      }
    }
  }
  return undefined
}

/**
 * 把配置翻译成一条流水线：策略顺序、单次预算、落盘阈值、审批通道。
 * 顺序有意义——沙箱在命令策略之前，于是"路径越界"会先被拒，不必再问"这条命令危不危险"。
 */
function buildPipeline(config: Config): ToolPipeline {
  const approve = makeApprover(config)
  return new ToolPipeline({
    pre: [sandboxPolicy(config.sandbox), commandPolicy()],
    post: [spillPolicy({ cwd: config.cwd, dir: config.spillDir, maxChars: config.spillMaxChars })],
    timeoutMs: config.timeoutMs,
    ...(approve === undefined ? {} : { approve }),
    ...(config.verbose
      ? {
          onPhase: (phase: Phase, exec: ToolExecution, detail?: string) => {
            console.log(`        · ${phase.padEnd(11)} ${exec.call.name}${detail === undefined ? '' : ` — ${detail}`}`)
          },
        }
      : {}),
  })
}

/** 有没有可用的审批通道（决定是否需要提前告知用户"需要审批的调用会被拒"）。 */
/** 提前告知用户"需要审批的调用会被拒"，避免它以为调用失败是 bug。 */
function hasApprovalChannel(config: Config): boolean {
  return config.approveAll || process.stdin.isTTY === true
}

function printer(): (event: SessionEvent) => void {
  return (event) => {
    console.log(`#${String(event.seq).padStart(3)}  ${event.type.padEnd(17)} ${describeEvent(event)}`)
  }
}

function printResult(result: TurnResult): void {
  console.log(`\n=== turn ${result.turn} 结束（${result.ended.kind}）· ${result.steps} 步 ===`)
  if (result.answer) console.log(result.answer)
}

/**
 * `run`：开一个新会话跑一轮。与第 2 章的区别只在"工具怎么执行"——
 * 现在多打印一行沙箱/预算状态，让你知道这一轮受什么约束。
 */
async function commandRun(task: string, config: Config): Promise<void> {
  const id = createSessionId()
  const file = SessionFile.create(config.sessionsDir, id, config.cwd)
  const session = SessionLog.create(id)
  session.attachSink((event) => file.append(event))

  console.log(`session  : ${id}`)
  console.log(`workspace: ${config.cwd}`)
  console.log(`sandbox  : ${config.sandbox} · timeout ${config.timeoutMs}ms · spill > ${config.spillMaxChars} 字符`)
  if (!hasApprovalChannel(config)) console.log('审批通道 : 无（需要审批的调用会 fail-closed）')

  try {
    const result = await runTurn({
      adapter: resolveAdapter(config, 'run'),
      tools: defaultTools,
      session,
      pipeline: buildPipeline(config),
      sandbox: config.sandbox,
      observations: new Observations(),
      system: buildSystemPrompt(config.cwd, defaultTools.map((tool) => tool.name)),
      cwd: config.cwd,
      task,
      maxSteps: config.maxSteps,
      observe: printer(),
    })
    printResult(result)
  } finally {
    file.close()
  }
}

/**
 * `resume`：恢复会话再跑一轮。
 *
 * 这里多了一句必须让用户看见的事实：**观测登记已重置**。
 * 观测是运行时状态（第 3 章刻意不持久化），恢复后写文件必须重新读，
 * 否则就会用"重启前的印象"去覆盖"重启后已被改过的文件"。
 */
async function commandResume(id: string, task: string, config: Config): Promise<void> {
  const path = sessionPath(config.sessionsDir, id)
  if (!existsSync(path)) throw new Error(`找不到会话 ${id}：${path}`)
  const { file, loaded } = SessionFile.open(config.sessionsDir, id)
  const session = new SessionLog(id, loaded.events)
  session.attachSink((event) => file.append(event))

  console.log(`session  : ${id}`)
  console.log(`已加载   : ${loaded.events.length} 条事件`)
  if (loaded.tornTail) console.log('⚠ 尾部有一行残缺记录，已丢弃')

  const tail = session.openTail()
  if (tail === null) {
    console.log('日志是闭合的，无需修复')
  } else {
    console.log(`⚠ 日志停在第 ${tail.turn} 轮（未闭合），欠 ${tail.pending.length} 条工具结果`)
    for (const event of session.repair()) {
      console.log(`   + #${event.seq}  ${event.type.padEnd(15)} ${describeEvent(event)}`)
    }
  }
  console.log('观测登记 : 已重置（观测是运行时状态，恢复后写文件需要重新读）')

  try {
    const result = await runTurn({
      adapter: resolveAdapter(config, 'resume'),
      tools: defaultTools,
      session,
      pipeline: buildPipeline(config),
      sandbox: config.sandbox,
      observations: new Observations(),
      system: buildSystemPrompt(config.cwd, defaultTools.map((tool) => tool.name)),
      cwd: config.cwd,
      task: task || '继续上一个任务，并说明你从历史里看到了什么。',
      maxSteps: config.maxSteps,
      observe: printer(),
    })
    printResult(result)
  } finally {
    file.close()
  }
}

function commandReplay(id: string, config: Config): void {
  const loaded = readSessionFile(sessionPath(config.sessionsDir, id))
  const session = new SessionLog(id, loaded.events)
  const messages = session.deriveMessages()
  console.log(`会话 ${id}`)
  console.log(`重放：${loaded.events.length} 条事件 → ${messages.length} 条模型消息\n`)
  printMessages(messages)
}

function printMessages(messages: readonly Message[]): void {
  messages.forEach((message, index) => {
    const text = message.text.replace(/\s+/g, ' ').trim()
    const calls = message.toolCalls?.length ? `  [+${message.toolCalls.length} tool call]` : ''
    const error = message.isError ? '  [error]' : ''
    console.log(`${String(index).padStart(2)}. ${message.role.padEnd(9)} ${text.slice(0, 150)}${calls}${error}`)
  })
}

function commandInspect(id: string, config: Config): void {
  const loaded = readSessionFile(sessionPath(config.sessionsDir, id))
  const session = new SessionLog(id, loaded.events)
  console.log(`会话 ${id}  ${new Date(loaded.header.createdAt).toISOString()}`)
  console.log(`cwd ${loaded.header.cwd}\n`)
  if (loaded.tornTail) console.log('⚠ 尾部有一行残缺记录（写到一半），已忽略\n')
  console.log('seq  type              摘要')
  for (const event of loaded.events) {
    console.log(`${String(event.seq).padStart(3)}  ${event.type.padEnd(17)} ${describeEvent(event)}`)
  }
  const stats = session.stats()
  console.log(
    `\n统计: ${stats.events} 事件 / ${stats.turns} 轮 / ${stats.steps} 步 / ` +
      `${stats.toolCalls} 次调用 / ${stats.toolResults} 条结果（${stats.toolErrors} 条失败） / ${stats.messages} 条消息`,
  )
  const tail = session.openTail()
  console.log(tail === null ? '尾部: 闭合' : `尾部: 未闭合（turn ${tail.turn}，欠 ${tail.pending.length} 条结果）`)
}

function commandList(config: Config): void {
  const headers = listSessions(config.sessionsDir)
  if (headers.length === 0) {
    console.log(`还没有会话（${config.sessionsDir}）`)
    return
  }
  for (const header of headers) {
    console.log(`${header.sessionId}  ${new Date(header.createdAt).toISOString()}  ${header.cwd}`)
  }
}

function commandSimulateCrash(config: Config): void {
  const id = createSessionId()
  const file = SessionFile.create(config.sessionsDir, id, config.cwd)
  const session = SessionLog.create(id)
  session.attachSink((event) => file.append(event))
  const turn = 1
  const callId = 'crash-call-1'
  session.append('turn/start', { turn })
  session.append('system/message', { text: buildSystemPrompt(config.cwd, defaultTools.map((tool) => tool.name)) })
  session.append('user/message', { text: '把 notes.md 改成 ch03 ok（但先别读，直接写）。', source: 'user' })
  session.append('step/start', { turn, step: 1 })
  session.append('assistant/message', {
    text: '我直接写。',
    toolCalls: [{ id: callId, name: 'write_file', args: { path: 'notes.md', content: 'ch03 ok' } }],
  })
  session.append('tool/call', {
    turn,
    step: 1,
    callId,
    name: 'write_file',
    args: JSON.stringify({ path: 'notes.md', content: 'ch03 ok' }),
  })
  file.close()
  console.log(`已生成崩溃会话: ${id}\n日志: ${sessionPath(config.sessionsDir, id)}`)
  console.log(`\n  node src/main.ts inspect ${id}\n  node src/main.ts resume ${id} --mock`)
}

async function main(): Promise<void> {
  const { flags, rest } = parseArgs(process.argv.slice(2))
  const known = new Set(['run', 'resume', 'replay', 'inspect', 'list', 'simulate-crash', 'demo', 'help'])
  const first = rest[0]
  const command = first !== undefined && known.has(first) ? first : 'run'
  const args = command === 'run' && (first === undefined || !known.has(first)) ? rest : rest.slice(1)
  const config = loadConfig(flags)

  switch (command) {
    case 'run':
      await commandRun(args.join(' ').trim() || '把结论写进 notes.md，然后跑一条命令确认环境', config)
      return
    case 'resume': {
      const [id, ...task] = args
      if (!id) throw new Error('用法: resume <会话id> [任务]')
      await commandResume(id, task.join(' ').trim(), config)
      return
    }
    case 'replay': {
      const [id] = args
      if (!id) throw new Error('用法: replay <会话id>')
      commandReplay(id, config)
      return
    }
    case 'inspect': {
      const [id] = args
      if (!id) throw new Error('用法: inspect <会话id>')
      commandInspect(id, config)
      return
    }
    case 'list':
      commandList(config)
      return
    case 'simulate-crash':
      commandSimulateCrash(config)
      return
    case 'demo':
      await runDemo(config)
      return
    default:
      console.log(USAGE)
  }
}

main().catch((error: unknown) => {
  console.error('\n运行失败:', error instanceof Error ? error.message : error)
  process.exitCode = 1
})
