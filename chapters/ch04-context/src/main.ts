/**
 * 第 4 章 · 入口
 *
 * 新增：`prompt` 子命令（看提示词怎么被组装）、`--max-context` / `--keep-tail` / `--no-compact`，
 * 以及 `inspect` 里的 surface 视图（哪些节点被遮蔽了、压缩了几次）。
 *
 * 所有事件现在通过同一个 sink 输出：**写文件 + 打印**。这样 repair 补的事件、
 * compaction 写的事件也会自然出现在 trace 里，不会"偷偷发生"。
 */

import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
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
import { PromptAssembler, defaultSections, type PromptContext } from './prompt.ts'
import { RuntimeContext } from './context.ts'
import { templateSummarizer, type Summarizer } from './compactor.ts'
import { runDemo } from './demo.ts'
import type { Message } from './types.ts'

const USAGE = `用法:
  node src/main.ts run [任务]              新建会话并跑一轮（默认会触发压缩）
  node src/main.ts resume <id> [任务]      恢复会话并再跑一轮
  node src/main.ts replay <id>             从日志重放对话（压缩后的视图）
  node src/main.ts inspect <id>            事件表 + surface + 压缩统计
  node src/main.ts prompt                  查看分段组装的系统提示词
  node src/main.ts list                    列出会话
  node src/main.ts simulate-crash          造一个崩溃现场
  node src/main.ts demo                    演示第 3 章的每道关卡

选项:
  --mock                  不调用真实模型
  --max-context=CHARS     历史超过多少字符触发压缩（默认 4000）
  --keep-tail=N           压缩时保留最近 N 个消息节点（默认 4）
  --no-compact            关闭压缩
  --approve / --read-only / --danger / --timeout / --spill / --verbose  同第 3 章`

interface Flags {
  mock: boolean
  approveAll: boolean
  verbose: boolean
  sandbox?: string
  timeoutMs?: number
  spillMaxChars?: number
  maxContextChars?: number
  keepTail?: number
  compact: boolean
}

function parseArgs(argv: readonly string[]): { flags: Flags; rest: string[] } {
  const flags: Flags = { mock: false, approveAll: false, verbose: false, compact: true }
  const rest: string[] = []
  for (const arg of argv) {
    if (arg === '--mock') flags.mock = true
    else if (arg === '--approve') flags.approveAll = true
    else if (arg === '--verbose') flags.verbose = true
    else if (arg === '--no-compact') flags.compact = false
    else if (arg === '--read-only') flags.sandbox = 'read-only'
    else if (arg === '--danger') flags.sandbox = 'danger-full-access'
    else if (arg.startsWith('--timeout=')) flags.timeoutMs = Number(arg.slice('--timeout='.length))
    else if (arg.startsWith('--spill=')) flags.spillMaxChars = Number(arg.slice('--spill='.length))
    else if (arg.startsWith('--max-context=')) flags.maxContextChars = Number(arg.slice('--max-context='.length))
    else if (arg.startsWith('--keep-tail=')) flags.keepTail = Number(arg.slice('--keep-tail='.length))
    else rest.push(arg)
  }
  return { flags, rest }
}

function buildPrompt(config: Config): PromptAssembler {
  return new PromptAssembler(defaultSections())
}

function promptContext(config: Config): PromptContext {
  return { cwd: config.cwd, sandbox: config.sandbox, tools: defaultTools.map((tool) => tool.name) }
}

function countFiles(dir: string): number {
  try {
    return readdirSync(dir).length
  } catch {
    return 0
  }
}

/** 真实模型写摘要：多一次模型调用，把结果连同 provider/model 记进日志（DSH 的做法）。 */
/**
 * 选一个摘要器：mock 用模板（离线可复现），真实模型则**再调一次模型**写摘要。
 * 后者更贴近 DSH：摘要本身也是一次模型调用，所以它的 provider/model 要记进日志。
 */
function makeSummarizer(config: Config, adapter: LlmAdapter): Summarizer {
  if (config.mock) return templateSummarizer
  return async (messages) => {
    const res = await adapter.call({
      messages: [
        {
          role: 'system',
          text:
            '你是一个对话压缩器。把给定对话压成一段简洁摘要，只保留：用户目标、已确认的事实、' +
            '失败的尝试与原因、尚未完成的下一步。不要编造，不要输出与摘要无关的话。',
        },
        ...messages.map((message) => ({
          role: message.role,
          text: message.text,
          ...(message.toolCalls === undefined ? {} : { toolCalls: message.toolCalls }),
        })),
        { role: 'user', text: '请输出摘要。' },
      ],
      tools: [],
    })
    return res.text
  }
}

/** 给演示准备几份"背景资料"：每份约 1.5KB，读几份就会超预算。 */
function prepareWorkspace(config: Config): void {
  for (let index = 1; index <= 6; index += 1) {
    const path = join(config.cwd, `f${index}.md`)
    if (existsSync(path)) continue
    writeFileSync(path, `# 背景资料 ${index}\n\n${'这是一段用于撑大上下文的背景资料。'.repeat(60)}\n`, 'utf8')
  }
}

/** 离线脚本：连续读 4 份资料，把历史撑过预算，触发压缩。 */
let mockReads = 0
function scriptedRun(_req: LlmRequest): LlmResponse {
  // 注意：不能用"历史里有多少条 tool 结果"来决定下一步——压缩会把它们遮蔽掉。
  // 这个细节本身就是本课的一个教训：**循环不能把自己的进度存在会被压缩的历史里**。
  if (mockReads < 4) {
    mockReads += 1
    return {
      text: `我读第 ${mockReads} 份资料。`,
      toolCalls: [{ id: `ch04-read-${mockReads}`, name: 'read_file', args: { path: `f${mockReads}.md` } }],
    }
  }
  return {
    text:
      '（mock）我读完了 4 份背景资料。如果历史里出现了"更早对话的摘要"，' +
      '说明压缩已经发生：旧消息被遮蔽，但日志一行没删。',
    toolCalls: [],
  }
}

function resolveAdapter(config: Config, mode: 'run' | 'resume'): LlmAdapter {
  if (config.mock) {
    if (mode === 'resume') {
      return createDynamicAdapter('resume-echo', (req) => {
        const roles = req.messages.map((message) => message.role).join(' → ')
        const hasCheckpoint = req.messages.some((message) => message.text.includes('更早对话的摘要'))
        return {
          text:
            `（mock 恢复）历史共 ${req.messages.length} 条：${roles}。` +
            `压缩检查点${hasCheckpoint ? '存在' : '不存在'}。`,
          toolCalls: [],
        }
      })
    }
    return createDynamicAdapter('scripted', scriptedRun)
  }
  if (!config.apiKey) throw new Error('缺少 DEEPSEEK_API_KEY。想先离线体验请加 --mock。')
  return createDeepSeekAdapter({ apiKey: config.apiKey, baseUrl: config.baseUrl, model: config.model })
}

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

function hasApprovalChannel(config: Config): boolean {
  return config.approveAll || process.stdin.isTTY === true
}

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

/**
 * 把配置翻译成压缩参数；`--no-compact` 时返回 null。
 * 注意返回 null 与"阈值很大"语义不同：前者是"这轮不做上下文工程"，后者是"暂时用不到"。
 */
function buildCompaction(config: Config, adapter: LlmAdapter) {
  if (!config.compact) return null
  return {
    maxChars: config.maxContextChars,
    keepTail: config.keepTail,
    summarize: makeSummarizer(config, adapter),
    provider: config.mock ? 'mock' : 'deepseek',
    model: config.mock ? 'template' : config.model,
  }
}

function printEvent(event: SessionEvent): void {
  console.log(`#${String(event.seq).padStart(3)}  ${event.type.padEnd(17)} ${describeEvent(event)}`)
}

function printResult(result: TurnResult): void {
  console.log(`\n=== turn ${result.turn} 结束（${result.ended.kind}）· ${result.steps} 步 ===`)
  if (result.answer) console.log(result.answer)
}

/**
 * `run`：开新会话跑一轮。这一章起，每次工具执行后都会检查一次预算——
 * 所以"压缩"发生在 step 边界，而不是等下一轮开始才补救。
 */
async function commandRun(task: string, config: Config): Promise<void> {
  prepareWorkspace(config)
  const id = createSessionId()
  const file = SessionFile.create(config.sessionsDir, id, config.cwd)
  const session = SessionLog.create(id)
  session.attachSink((event) => {
    file.append(event)
    printEvent(event)
  })
  const adapter = resolveAdapter(config, 'run')

  console.log(`session  : ${id}`)
  console.log(`workspace: ${config.cwd}`)
  console.log(
    `上下文   : 压缩阈值 ${config.maxContextChars} 字符 · 保留尾部 ${config.keepTail} 节点 · ` +
      `${config.compact ? '启用压缩' : '关闭压缩'}`,
  )
  if (!hasApprovalChannel(config)) console.log('审批通道 : 无（需要审批的调用会 fail-closed）')

  try {
    const result = await runTurn({
      adapter,
      tools: defaultTools,
      session,
      pipeline: buildPipeline(config),
      sandbox: config.sandbox,
      observations: new Observations(),
      prompt: buildPrompt(config),
      promptContext: promptContext(config),
      runtime: new RuntimeContext(),
      compaction: buildCompaction(config, adapter),
      cwd: config.cwd,
      task,
      maxSteps: config.maxSteps,
      filesCount: () => countFiles(config.cwd),
    })
    printResult(result)
    const stats = session.stats()
    console.log(
      `\n上下文统计：${stats.nodes} 个 surface 节点 / ${stats.messages} 条消息 / ` +
        `${stats.compactions} 次压缩（遮蔽 ${stats.shadowed} 个节点）`,
    )
  } finally {
    file.close()
  }
}

/**
 * `resume`：恢复后继续。压缩结果在日志里（checkpoint 消息 + replace 意图），
 * 所以恢复出来的历史**已经是压缩后的视图**——不需要、也不应该重新压一次。
 */
async function commandResume(id: string, task: string, config: Config): Promise<void> {
  const path = sessionPath(config.sessionsDir, id)
  if (!existsSync(path)) throw new Error(`找不到会话 ${id}：${path}`)
  const { file, loaded } = SessionFile.open(config.sessionsDir, id)
  const session = new SessionLog(id, loaded.events)
  session.attachSink((event) => {
    file.append(event)
    printEvent(event)
  })
  const adapter = resolveAdapter(config, 'resume')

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
  const stats = session.stats()
  console.log(`surface  : ${stats.nodes} 个节点（历史里已有 ${stats.compactions} 次压缩）`)
  console.log('观测登记 : 已重置（观测是运行时状态，恢复后写文件需要重新读）')

  try {
    const result = await runTurn({
      adapter,
      tools: defaultTools,
      session,
      pipeline: buildPipeline(config),
      sandbox: config.sandbox,
      observations: new Observations(),
      prompt: buildPrompt(config),
      promptContext: promptContext(config),
      runtime: new RuntimeContext(),
      compaction: buildCompaction(config, adapter),
      cwd: config.cwd,
      task: task || '继续上一个任务，并说明你从历史里看到了什么。',
      maxSteps: config.maxSteps,
      filesCount: () => countFiles(config.cwd),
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
  const stats = session.stats()
  console.log(`会话 ${id}`)
  console.log(
    `重放：${loaded.events.length} 条事件 / ${stats.nodes} 个 surface 节点 → ${messages.length} 条模型消息` +
      `（${stats.compactions} 次压缩，遮蔽 ${stats.shadowed} 个节点）\n`,
  )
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
  const nodes = new Set(session.surfaceNodes())
  const shadowed = new Set<number>()
  for (const event of loaded.events) {
    if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') {
      for (const seq of event.sourceEventSeqs ?? []) shadowed.add(seq)
    }
  }

  console.log(`会话 ${id}  ${new Date(loaded.header.createdAt).toISOString()}`)
  console.log(`cwd ${loaded.header.cwd}\n`)
  console.log('seq  type              摘要')
  for (const event of loaded.events) {
    const mark = shadowed.has(event.seq) ? '  ← 已被遮蔽' : nodes.has(event.seq) ? '  ·surface' : ''
    console.log(`${String(event.seq).padStart(3)}  ${event.type.padEnd(17)} ${describeEvent(event)}${mark}`)
  }

  const stats = session.stats()
  console.log(
    `\n统计: ${stats.events} 事件 / ${stats.turns} 轮 / ${stats.steps} 步 / ` +
      `${stats.toolCalls} 次调用 / ${stats.toolResults} 条结果（${stats.toolErrors} 失败）`,
  )
  console.log(
    `上下文: ${stats.nodes} 个 surface 节点 / ${stats.messages} 条消息 / ` +
      `${stats.compactions} 次压缩 / 遮蔽 ${stats.shadowed} 个节点`,
  )
  const tail = session.openTail()
  console.log(tail === null ? '尾部: 闭合' : `尾部: 未闭合（turn ${tail.turn}，欠 ${tail.pending.length} 条结果）`)
}

function commandPrompt(config: Config): void {
  const assembly = buildPrompt(config).assemble(promptContext(config))
  console.log('分段（按 order 升序拼接）：')
  for (const section of assembly.sections) {
    console.log(`  ${String(section.order).padStart(3)}  ${section.name.padEnd(12)} ${String(section.chars).padStart(5)} 字符`)
  }
  console.log(`\n合计 ${assembly.text.length} 字符\n${'─'.repeat(60)}\n${assembly.text}\n${'─'.repeat(60)}`)
  const runtime = new RuntimeContext()
  console.log('\n运行时上下文（每步替换，不追加）：')
  console.log(runtime.render({ turn: 1, step: 1, cwd: config.cwd, sandbox: config.sandbox, files: countFiles(config.cwd) }))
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
  session.append('system/message', { text: buildPrompt(config).assemble(promptContext(config)).text })
  session.append('user/message', { text: '直接写 notes.md，不要先读。', source: 'user' })
  session.append('step/start', { turn, step: 1 })
  session.append('assistant/message', {
    text: '我直接写。',
    toolCalls: [{ id: callId, name: 'write_file', args: { path: 'notes.md', content: 'x' } }],
  })
  session.append('tool/call', { turn, step: 1, callId, name: 'write_file', args: JSON.stringify({ path: 'notes.md', content: 'x' }) })
  file.close()
  console.log(`已生成崩溃会话: ${id}\n日志: ${sessionPath(config.sessionsDir, id)}`)
  console.log(`\n  node src/main.ts inspect ${id}\n  node src/main.ts resume ${id} --mock`)
}

async function main(): Promise<void> {
  const { flags, rest } = parseArgs(process.argv.slice(2))
  const known = new Set(['run', 'resume', 'replay', 'inspect', 'prompt', 'list', 'simulate-crash', 'demo', 'help'])
  const first = rest[0]
  const command = first !== undefined && known.has(first) ? first : 'run'
  const args = command === 'run' && (first === undefined || !known.has(first)) ? rest : rest.slice(1)
  const config = loadConfig(flags)

  switch (command) {
    case 'run':
      await commandRun(args.join(' ').trim() || '读几份背景资料，然后总结这个项目的上下文管理方式', config)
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
    case 'prompt':
      commandPrompt(config)
      return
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
