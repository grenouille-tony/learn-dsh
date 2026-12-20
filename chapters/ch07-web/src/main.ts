/**
 * 第 5 章 · 入口（组合根）
 *
 * 主程序现在只做三件事：读配置 → 装配能力 → 把能力交给循环。
 * 具体有哪些工具、技能、MCP server，全在 `agent.config.json` 里。
 *
 * 新子命令：
 *   capabilities  列出能力从哪来（builtin / plugin / mcp），以及技能和 MCP server
 *   ext-demo      离线演示：插件工具、MCP 工具、MCP 参数校验、技能加载、插件策略拦截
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
import { Observations } from './observation.ts'
import { ToolPipeline, type Phase, type ToolExecution } from './pipeline.ts'
import { spillPolicy } from './policies.ts'
import { SessionLog } from './session.ts'
import { SessionFile, createSessionId, listSessions, readSessionFile, sessionPath } from './persistence.ts'
import { describeEvent, type SessionEvent } from './events.ts'
import { PromptAssembler, defaultSections, type PromptContext } from './prompt.ts'
import { RuntimeContext } from './context.ts'
import { templateSummarizer, type Summarizer } from './compactor.ts'
import { buildCapabilities, describeCapabilities, type Capabilities } from './capabilities.ts'
import { runExtDemo } from './ext-demo.ts'
import { JobRegistry } from './jobs.ts'
import { SubagentRegistry, type SubagentBase } from './subagent.ts'
import { createMultiTools } from './multi-tools.ts'
import { runMultiDemo } from './multi-demo.ts'
import { runDemo } from './demo.ts'
import { startServer } from './server.ts'
import { project } from './projection.ts'
import type { Message } from './types.ts'

const USAGE = `用法:
  node src/main.ts run [任务]              新建会话并跑一轮
  node src/main.ts resume <id> [任务]      恢复会话并再跑一轮
  node src/main.ts replay <id>             从日志重放对话
  node src/main.ts inspect <id>            事件表 + surface + 压缩统计
  node src/main.ts prompt                  查看分段组装的系统提示词（含技能摘要）
  node src/main.ts capabilities            列出能力来源（builtin / plugin / mcp）
  node src/main.ts ext-demo                离线演示三种扩展路径
  node src/main.ts multi-demo              离线演示并发 / 后台任务 / 子代理 / 工作流
  node src/main.ts serve [端口]            起 Web UI（默认 3131）
  node src/main.ts project <id>            打印某会话的投影（不开浏览器也能看）
  node src/main.ts list                    列出会话
  node src/main.ts simulate-crash          造一个崩溃现场
  node src/main.ts demo                    演示第 3 章的每道关卡

选项:
  --config=PATH           组合文件（默认 ./agent.config.json）
  --mock                  不调用真实模型
  --max-context=CHARS / --keep-tail=N / --no-compact
  --parallel=N            单个并行组上限（默认 4）
  --approve / --read-only / --danger / --timeout / --spill / --verbose`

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
  maxParallelToolCalls?: number
  configPath?: string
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
    else if (arg.startsWith('--config=')) flags.configPath = arg.slice('--config='.length)
    else if (arg.startsWith('--timeout=')) flags.timeoutMs = Number(arg.slice('--timeout='.length))
    else if (arg.startsWith('--spill=')) flags.spillMaxChars = Number(arg.slice('--spill='.length))
    else if (arg.startsWith('--max-context=')) flags.maxContextChars = Number(arg.slice('--max-context='.length))
    else if (arg.startsWith('--keep-tail=')) flags.keepTail = Number(arg.slice('--keep-tail='.length))
    else if (arg.startsWith('--parallel=')) flags.maxParallelToolCalls = Number(arg.slice('--parallel='.length))
    else rest.push(arg)
  }
  return { flags, rest }
}

function countFiles(dir: string): number {
  try {
    return readdirSync(dir).length
  } catch {
    return 0
  }
}

function prepareWorkspace(config: Config): void {
  for (let index = 1; index <= 6; index += 1) {
    const path = join(config.cwd, `f${index}.md`)
    if (existsSync(path)) continue
    writeFileSync(path, `# 背景资料 ${index}\n\n${'这是一段用于撑大上下文的背景资料。'.repeat(60)}\n`, 'utf8')
  }
}

function promptContext(config: Config, caps: Capabilities): PromptContext {
  return {
    cwd: config.cwd,
    sandbox: config.sandbox,
    tools: caps.registry.names(),
    plugins: caps.plugins,
    skills: caps.skills.map((skill) => ({ name: skill.name, description: skill.description })),
  }
}

/** 离线脚本：派子代理 → 等它 → 总结（并发章节的核心演示）。 */
let mockSteps = 0
function scriptedRun(_req: LlmRequest): LlmResponse {
  mockSteps += 1
  switch (mockSteps) {
    case 1:
      return {
        text: '这件事可以并行：先派一个子代理去统计。',
        toolCalls: [
          {
            id: 'm1',
            name: 'subagent',
            args: { task: '统计 f1.md 里“背景”出现的次数', fork: false },
          },
        ],
      }
    case 2:
      return {
        text: '再派一个 fork 子代理，接着当前上下文补充结论。',
        toolCalls: [
          {
            id: 'm2',
            name: 'subagent',
            args: { task: '结合刚才的统计，给一句结论', fork: true },
          },
        ],
      }
    case 3:
      return {
        text: '等两个子代理都结束。',
        toolCalls: [{ id: 'm3', name: 'wait_agent', args: {} }],
      }
    default:
      return {
        text: '（mock）子代理返回了结果。父循环只收到一条 tool/result，子会话的细节没有污染父日志。',
        toolCalls: [],
      }
  }
}

function resolveAdapter(config: Config, caps: Capabilities, mode: 'run' | 'resume'): LlmAdapter {
  caps.adapters.register('deepseek', () => {
    if (!config.apiKey) throw new Error('缺少 DEEPSEEK_API_KEY。想先离线体验请加 --mock。')
    return createDeepSeekAdapter({ apiKey: config.apiKey, baseUrl: config.baseUrl, model: config.model })
  })
  caps.adapters.register('scripted', () =>
    mode === 'resume'
      ? createDynamicAdapter('resume-echo', (req) => {
          const roles = req.messages.map((message) => message.role).join(' → ')
          const hasCheckpoint = req.messages.some((message) => message.text.includes('更早对话的摘要'))
          return {
            text: `（mock 恢复）历史共 ${req.messages.length} 条：${roles}。压缩检查点${hasCheckpoint ? '存在' : '不存在'}。`,
            toolCalls: [],
          }
        })
      : createDynamicAdapter('scripted', scriptedRun),
  )
  return caps.adapters.resolve(config.provider)
}

function makeSummarizer(config: Config, adapter: LlmAdapter): Summarizer {
  if (config.mock) return templateSummarizer
  return async (messages) => {
    const res = await adapter.call({
      messages: [
        {
          role: 'system',
          text:
            '你是一个对话压缩器。把给定对话压成一段简洁摘要，只保留：用户目标、已确认的事实、' +
            '失败的尝试与原因、尚未完成的下一步。不要编造。',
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

function buildPipeline(config: Config, caps: Capabilities): ToolPipeline {
  const approve = makeApprover(config)
  return new ToolPipeline({
    // 注意：插件压进 preHooks 的策略也在这里生效——扩展点对组合是透明的。
    pre: caps.preHooks,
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
 * 多智能体装配：后台任务 + 子代理 + 编排工具。
 *
 * 注意 `spawnBase.tools` 取的是**注册多智能体工具之前**的快照：
 * 子代理不继承 subagent/workflow，避免无限递归。
 */
function buildMulti(config: Config, caps: Capabilities, session: SessionLog) {
  const jobs = new JobRegistry()
  const subagents = new SubagentRegistry()
  const makeAdapter = () =>
    config.mock
      ? createDynamicAdapter('child-echo', (req) => {
          // 子代理收到的最后一条"真正的任务"消息；运行时上下文（时间戳）要跳过。
          const lastUser =
            [...req.messages]
              .reverse()
              .find((message) => message.role === 'user' && !message.text.startsWith('Time sampled while preparing'))
              ?.text ?? ''
          return { text: `（子代理）已完成：${lastUser.slice(0, 60)}`, toolCalls: [] }
        })
      : createDeepSeekAdapter({ apiKey: config.apiKey, baseUrl: config.baseUrl, model: config.model })

  const spawnBase: SubagentBase = {
    parent: session,
    makeAdapter,
    tools: caps.registry.tools(),
    pipeline: buildPipeline(config, caps),
    sandbox: config.sandbox,
    prompt: new PromptAssembler(defaultSections()),
    promptContext: { cwd: config.cwd, sandbox: config.sandbox, tools: caps.registry.names() },
    cwd: config.cwd,
    maxSteps: 6,
    maxParallelToolCalls: config.maxParallelToolCalls,
  }

  for (const tool of createMultiTools({ parent: session, jobs, subagents, spawnBase })) {
    caps.registry.register({ tool, source: 'plugin', origin: 'multi' })
  }

  return {
    jobs,
    subagents,
    drain: () =>
      jobs.takeSettled().map((job) => `[后台任务 ${job.id} ${job.status}] ${job.label}：${job.output}`),
  }
}

async function commandRun(task: string, config: Config): Promise<void> {
  const caps = await buildCapabilities(config)
  const prompt = new PromptAssembler(defaultSections())
  prepareWorkspace(config)
  const id = createSessionId()
  const file = SessionFile.create(config.sessionsDir, id, config.cwd)
  const session = SessionLog.create(id)
  session.attachSink((event) => {
    file.append(event)
    printEvent(event)
  })
  const adapter = resolveAdapter(config, caps, 'run')
  const multi = buildMulti(config, caps, session)

  console.log(`session  : ${id}`)
  console.log(`workspace: ${config.cwd}`)
  console.log(`provider : ${config.provider} · 工具 ${caps.registry.names().length} 个 · 插件 ${caps.plugins.join(', ') || '无'}`)
  console.log(`上下文   : 阈值 ${config.maxContextChars} 字符 · 保留尾部 ${config.keepTail} 节点`)
  console.log(`并发     : 单个并行组上限 ${config.maxParallelToolCalls}`)

  try {
    const result = await runTurn({
      adapter,
      tools: caps.registry.tools(),
      session,
      pipeline: buildPipeline(config, caps),
      sandbox: config.sandbox,
      observations: new Observations(),
      prompt,
      promptContext: promptContext(config, caps),
      runtime: new RuntimeContext(),
      compaction: buildCompaction(config, adapter),
      cwd: config.cwd,
      task,
      maxSteps: config.maxSteps,
      filesCount: () => countFiles(config.cwd),
      maxParallelToolCalls: config.maxParallelToolCalls,
      drainNotices: multi.drain,
    })
    printResult(result)
    const stats = session.stats()
    console.log(`\n上下文统计：${stats.nodes} 个 surface 节点 / ${stats.messages} 条消息 / ${stats.compactions} 次压缩`)
  } finally {
    file.close()
  }
}

async function commandResume(id: string, task: string, config: Config): Promise<void> {
  const path = sessionPath(config.sessionsDir, id)
  if (!existsSync(path)) throw new Error(`找不到会话 ${id}：${path}`)
  const caps = await buildCapabilities(config)
  const { file, loaded } = SessionFile.open(config.sessionsDir, id)
  const session = new SessionLog(id, loaded.events)
  session.attachSink((event) => {
    file.append(event)
    printEvent(event)
  })
  const adapter = resolveAdapter(config, caps, 'resume')
  const multi = buildMulti(config, caps, session)

  console.log(`session  : ${id}`)
  console.log(`已加载   : ${loaded.events.length} 条事件`)
  const tail = session.openTail()
  if (tail !== null) {
    console.log(`⚠ 日志停在第 ${tail.turn} 轮（未闭合），欠 ${tail.pending.length} 条工具结果`)
    for (const event of session.repair()) {
      console.log(`   + #${event.seq}  ${event.type.padEnd(15)} ${describeEvent(event)}`)
    }
  }

  try {
    const result = await runTurn({
      adapter,
      tools: caps.registry.tools(),
      session,
      pipeline: buildPipeline(config, caps),
      sandbox: config.sandbox,
      observations: new Observations(),
      prompt: new PromptAssembler(defaultSections()),
      promptContext: promptContext(config, caps),
      runtime: new RuntimeContext(),
      compaction: buildCompaction(config, adapter),
      cwd: config.cwd,
      task: task || '继续上一个任务。',
      maxSteps: config.maxSteps,
      filesCount: () => countFiles(config.cwd),
      maxParallelToolCalls: config.maxParallelToolCalls,
      drainNotices: multi.drain,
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
  console.log(`重放：${loaded.events.length} 条事件 / ${stats.nodes} 个 surface 节点 → ${messages.length} 条消息\n`)
  printMessages(messages)
}

function printMessages(messages: readonly Message[]): void {
  messages.forEach((message, index) => {
    const text = message.text.replace(/\s+/g, ' ').trim()
    const calls = message.toolCalls?.length ? `  [+${message.toolCalls.length} tool call]` : ''
    console.log(`${String(index).padStart(2)}. ${message.role.padEnd(9)} ${text.slice(0, 140)}${calls}`)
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
  for (const event of loaded.events) {
    const mark = shadowed.has(event.seq) ? '  ← 已被遮蔽' : nodes.has(event.seq) ? '  ·surface' : ''
    console.log(`${String(event.seq).padStart(3)}  ${event.type.padEnd(17)} ${describeEvent(event)}${mark}`)
  }
  const stats = session.stats()
  console.log(`\n统计: ${stats.events} 事件 / ${stats.turns} 轮 / ${stats.steps} 步 / ${stats.toolCalls} 次调用`)
  console.log(`上下文: ${stats.nodes} 节点 / ${stats.messages} 消息 / ${stats.compactions} 次压缩 / 遮蔽 ${stats.shadowed}`)
}

async function commandPrompt(config: Config): Promise<void> {
  const caps = await buildCapabilities(config)
  const assembly = new PromptAssembler(defaultSections()).assemble(promptContext(config, caps))
  console.log('分段（按 order 升序）：')
  for (const section of assembly.sections) {
    console.log(`  ${String(section.order).padStart(3)}  ${section.name.padEnd(12)} ${String(section.chars).padStart(5)} 字符`)
  }
  console.log(`\n合计 ${assembly.text.length} 字符\n${'─'.repeat(60)}\n${assembly.text}\n${'─'.repeat(60)}`)
}

async function commandCapabilities(config: Config): Promise<void> {
  const caps = await buildCapabilities(config)
  console.log(describeCapabilities(caps, config))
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

async function commandSimulateCrash(config: Config): Promise<void> {
  const caps = await buildCapabilities(config)
  const id = createSessionId()
  const file = SessionFile.create(config.sessionsDir, id, config.cwd)
  const session = SessionLog.create(id)
  session.attachSink((event) => file.append(event))
  const turn = 1
  const callId = 'crash-call-1'
  session.append('turn/start', { turn })
  session.append('system/message', {
    text: new PromptAssembler(defaultSections()).assemble(promptContext(config, caps)).text,
  })
  session.append('user/message', { text: '直接写 notes.md，不要先读。', source: 'user' })
  session.append('step/start', { turn, step: 1 })
  session.append('assistant/message', {
    text: '我直接写。',
    toolCalls: [{ id: callId, name: 'write_file', args: { path: 'notes.md', content: 'x' } }],
  })
  session.append('tool/call', { turn, step: 1, callId, name: 'write_file', args: JSON.stringify({ path: 'notes.md', content: 'x' }) })
  file.close()
  console.log(`已生成崩溃会话: ${id}\n日志: ${sessionPath(config.sessionsDir, id)}`)
}

/**
 * `serve`：起 Web UI。
 *
 * 装配顺序与 run 相同（能力 → 会话 → 循环），唯一区别是把"跑一轮"做成回调交给 HTTP 层。
 * 会话先建、事件先落盘：页面刷新或断线重连后，仍能靠 `/api/state` 恢复同一份视图。
 */
async function commandServe(config: Config, port: number): Promise<void> {
  const caps = await buildCapabilities(config)
  const id = createSessionId()
  const file = SessionFile.create(config.sessionsDir, id, config.cwd)
  const session = SessionLog.create(id)
  session.attachSink((event) => file.append(event))
  const adapter = resolveAdapter(config, caps, 'run')
  const prompt = new PromptAssembler(defaultSections())
  const multi = buildMulti(config, caps, session)

  const server = startServer({
    session,
    port,
    publicDir: join(process.cwd(), 'public'),
    runner: async (task) => {
      await runTurn({
        adapter,
        tools: caps.registry.tools(),
        session,
        pipeline: buildPipeline(config, caps),
        sandbox: config.sandbox,
        observations: new Observations(),
        prompt,
        promptContext: promptContext(config, caps),
        runtime: new RuntimeContext(),
        compaction: buildCompaction(config, adapter),
        cwd: config.cwd,
        task,
        maxSteps: config.maxSteps,
        filesCount: () => countFiles(config.cwd),
        maxParallelToolCalls: config.maxParallelToolCalls,
        drainNotices: multi.drain,
      })
    },
  })

  console.log(`Web UI : ${server.url}`)
  console.log(`session: ${id}`)
  console.log(`日志   : ${sessionPath(config.sessionsDir, id)}`)
  console.log('按 Ctrl+C 结束；页面里输入任务即可开始（POST /api/run）。')
  await new Promise<void>(() => {})
}

/**
 * `project`：不开浏览器也能验证投影。
 * 它和页面走同一条 `project()`——所以"终端里看到的顺序"就是"界面会渲染的顺序"，
 * 这让 UI 也能被纳入回归（见 ch07 README 的验收清单）。
 */
function commandProject(id: string, config: Config): void {
  const loaded = readSessionFile(sessionPath(config.sessionsDir, id))
  const view = project(new SessionLog(id, loaded.events))
  console.log(`会话 ${id} · ${view.status.state}${view.status.turn ? ` turn ${view.status.turn}` : ''}`)
  console.log(`节点 ${view.counts.nodes} / 消息 ${view.counts.messages} / 压缩 ${view.counts.compactions}\n`)
  for (const item of view.items) {
    if (item.kind === 'message') {
      const label = item.role === 'tool' ? `tool:${item.tool}${item.isError ? '!' : ''}` : item.role
      console.log(`[${label}] ${item.text.replace(/\s+/g, ' ').slice(0, 100)}`)
    } else if (item.kind === 'notice') {
      console.log(`[notice] ${item.text.replace(/\s+/g, ' ').slice(0, 100)}`)
    } else {
      console.log(`[✂ 压缩] 遮蔽 ${item.shadowed} 个节点`)
    }
  }
}

async function main(): Promise<void> {
  const { flags, rest } = parseArgs(process.argv.slice(2))
  const known = new Set([
    'run',
    'resume',
    'replay',
    'inspect',
    'prompt',
    'capabilities',
    'ext-demo',
    'multi-demo',
    'serve',
    'project',
    'list',
    'simulate-crash',
    'demo',
    'help',
  ])
  const first = rest[0]
  const command = first !== undefined && known.has(first) ? first : 'run'
  const args = command === 'run' && (first === undefined || !known.has(first)) ? rest : rest.slice(1)
  const config = loadConfig(flags)

  switch (command) {
    case 'run':
      await commandRun(args.join(' ').trim() || '派两个子代理分别统计 f1.md 与给出结论，然后汇总', config)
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
      await commandPrompt(config)
      return
    case 'capabilities':
      await commandCapabilities(config)
      return
    case 'ext-demo':
      await runExtDemo(config)
      return
    case 'multi-demo':
      await runMultiDemo(config, await buildCapabilities(config))
      return
    case 'serve':
      await commandServe(config, Number(args[0] ?? 3131))
      return
    case 'project': {
      const [id] = args
      if (!id) throw new Error('用法: project <会话id>')
      commandProject(id, config)
      return
    }
    case 'list':
      commandList(config)
      return
    case 'simulate-crash':
      await commandSimulateCrash(config)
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
