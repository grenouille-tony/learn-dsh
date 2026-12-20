/**
 * 第 2 章 · 入口
 *
 * 子命令（对比第 1 章只有"跑一次"）：
 *   run [task]              新建会话并跑一轮
 *   resume <id> [task]      打开旧日志（先修复中断的尾部），再跑一轮
 *   replay <id>             只从日志重放对话，不调用模型
 *   inspect <id>            打印事件表、统计、尾部状态、投影结果
 *   list                    列出本目录下的会话
 *   simulate-crash          造一个"工具执行到一半进程被 kill"的日志，用来演示修复
 *
 * 所有输出里的 `#N` 就是事件的 seq：trace 和磁盘上的 JSONL 是一一对应的。
 *
 * 这组命令不是"随便加的"，每个都对应日志模型的一个能力：
 *   run / resume   —— 写入：新会话，或恢复后继续（恢复要先修复尾部）
 *   replay         —— 读取：证明历史能只凭日志重建（不调模型）
 *   inspect        —— 审计：看清事件、统计、尾部是否闭合
 *   simulate-crash —— 造证据：人为留下一个未闭合的日志，用于验证修复路径
 */

import { existsSync } from 'node:fs'
import { loadConfig, type Config } from './config.ts'
import {
  createDeepSeekAdapter,
  createDynamicAdapter,
  createScriptedAdapter,
  type LlmAdapter,
  type LlmResponse,
} from './llm.ts'
import { runTurn, type TurnResult } from './loop.ts'
import { defaultTools } from './tools.ts'
import { SessionLog } from './session.ts'
import {
  SessionFile,
  createSessionId,
  listSessions,
  readSessionFile,
  sessionPath,
} from './persistence.ts'
import { describeEvent, type SessionEvent } from './events.ts'
import type { Message } from './types.ts'

const USAGE = `用法:
  node src/main.ts run [任务]              新建会话并跑一轮
  node src/main.ts resume <id> [任务]      恢复会话并再跑一轮
  node src/main.ts replay <id>             从日志重放对话（不调模型）
  node src/main.ts inspect <id>            查看事件表与派生结果
  node src/main.ts list                    列出会话
  node src/main.ts simulate-crash          造一个崩溃现场
  node src/main.ts help                    显示本帮助

加 --mock 可离线运行（不调用真实模型）。
环境变量：DEEPSEEK_API_KEY / LLM_BASE_URL / LLM_MODEL / MAX_STEPS / SESSION_DIR`

function buildSystemPrompt(cwd: string, toolNames: string[]): string {
  return [
    '你是一个在本地文件系统上工作的 AI 助手。',
    `当前工作目录：${cwd}`,
    `可用工具：${toolNames.join(', ')}。`,
    '',
    '工作方式：',
    '1. 先收集事实（读文件、跑命令），再下结论；不要凭空猜测文件内容。',
    '2. 需要多个信息就连续调用工具。',
    '3. 工具返回"失败"是正常信息；如果结果显示"结果未知"，不要盲目重试有副作用的操作。',
    '4. 任务完成后，用一段简洁的中文说明你做了什么、结论是什么。',
  ].join('\n')
}

/** 新建会话时的脚本：演示一轮完整的多步任务。 */
function scriptedRun(history: readonly Message[]): LlmResponse {
  if (history.length <= 2) {
    return {
      text: '我先看看项目说明。',
      toolCalls: [{ id: 'mock-call-1', name: 'read_file', args: { path: 'README.md' } }],
    }
  }
  if (history.length <= 4) {
    return {
      text: '再看一眼 package.json 确认技术栈。',
      toolCalls: [{ id: 'mock-call-2', name: 'read_file', args: { path: 'package.json' } }],
    }
  }
  return {
    text: '（mock）我读到了 README.md 和 package.json，这是一个事件日志驱动的 agent 教学项目。',
    toolCalls: [],
  }
}

function resolveAdapter(config: Config, mode: 'run' | 'resume'): LlmAdapter {
  if (config.mock) {
    if (mode === 'resume') {
      // 恢复演示：故意根据请求里的历史作答，证明"历史真的被带上了"。
      return createDynamicAdapter('resume-echo', (req) => {
        const roles = req.messages.map((m) => m.role).join(' → ')
        return {
          text:
            `（mock 恢复）我收到的历史共 ${req.messages.length} 条：${roles}。` +
            '上一轮发生了什么，我能从历史里读出来。',
          toolCalls: [],
        }
      })
    }
    return createDynamicAdapter('scripted', (req) => scriptedRun(req.messages))
  }
  if (!config.apiKey) {
    throw new Error('缺少 DEEPSEEK_API_KEY。想先离线体验请加 --mock。')
  }
  return createDeepSeekAdapter({
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    model: config.model,
  })
}

/** 把每条事件打成一行 trace；行首的 #N 就是 seq，和磁盘上的 JSONL 行对应。 */
function printer(): (event: SessionEvent) => void {
  return (event) => {
    console.log(`#${String(event.seq).padStart(3)}  ${event.type.padEnd(17)} ${describeEvent(event)}`)
  }
}

function printResult(result: TurnResult): void {
  console.log(`\n=== turn ${result.turn} 结束（${result.ended.kind}）· ${result.steps} 步 ===`)
  if (result.answer) console.log(result.answer)
}

function printMessages(messages: readonly Message[]): void {
  messages.forEach((message, index) => {
    const label = message.role.padEnd(9)
    const text = message.text.replace(/\s+/g, ' ').trim()
    const calls = message.toolCalls?.length ? `  [+${message.toolCalls.length} tool call]` : ''
    const error = message.isError ? '  [error]' : ''
    console.log(`${String(index).padStart(2)}. ${label} ${text.slice(0, 160)}${calls}${error}`)
  })
}

/**
 * `run`：创建一个新会话并跑一轮。
 *
 * 关键顺序：先建文件句柄，再挂 sink，最后才跑循环——
 * 这样循环追加的第一条事件（turn/start）就已经在磁盘上了，中途崩溃也不会丢开头。
 */
async function commandRun(task: string, config: Config): Promise<void> {
  const id = createSessionId()
  const file = SessionFile.create(config.sessionsDir, id, config.cwd)
  const session = SessionLog.create(id)
  session.attachSink((event) => file.append(event))

  console.log(`session : ${id}`)
  console.log(`log     : ${sessionPath(config.sessionsDir, id)}`)
  try {
    const result = await runTurn({
      adapter: resolveAdapter(config, 'run'),
      tools: defaultTools,
      session,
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
 * `resume`：恢复一个已有会话，再跑一轮。
 *
 * 严格顺序（不能跳）：加载 → 报告残缺行 → 修复未闭合尾部 → 投影历史 → 跑新一轮。
 * 跳过修复直接跑，会带着"半开的 turn"进入新请求，模型会看到声明了调用却没有结果的历史。
 */
async function commandResume(id: string, task: string, config: Config): Promise<void> {
  const path = sessionPath(config.sessionsDir, id)
  if (!existsSync(path)) throw new Error(`找不到会话 ${id}：${path}`)

  const { file, loaded } = SessionFile.open(config.sessionsDir, id)
  if (loaded.tornTail) console.log('⚠ 尾部有一行残缺记录（写到一半），已丢弃')
  const session = new SessionLog(id, loaded.events)
  session.attachSink((event) => file.append(event))

  console.log(`session : ${id}`)
  console.log(`已加载  : ${loaded.events.length} 条事件`)

  // 恢复的第一步永远是"把日志关成闭合状态"，而不是接着跑模型。
  const tail = session.openTail()
  if (tail === null) {
    console.log('日志是闭合的，无需修复')
  } else {
    console.log(`⚠ 日志停在第 ${tail.turn} 轮（未闭合），欠 ${tail.pending.length} 条工具结果`)
    for (const event of session.repair()) {
      console.log(`   + #${event.seq}  ${event.type.padEnd(15)} ${describeEvent(event)}`)
    }
  }

  const history = session.deriveMessages()
  console.log(`历史    : ${history.length} 条消息（${history.map((m) => m.role).join(' → ')}）`)

  try {
    const result = await runTurn({
      adapter: resolveAdapter(config, 'resume'),
      tools: defaultTools,
      session,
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
  console.log(`重放：${loaded.events.length} 条事件 → ${messages.length} 条模型消息`)
  if (loaded.tornTail) console.log('⚠ 尾部有一行残缺记录，已忽略')
  console.log('')
  printMessages(messages)
  const tail = session.openTail()
  if (tail) console.log(`\n⚠ 尾部未闭合（第 ${tail.turn} 轮）；先 resume 才能继续`)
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
      `${stats.toolCalls} 次工具调用 / ${stats.toolResults} 条结果（${stats.toolErrors} 条失败） / ` +
      `${stats.messages} 条消息`,
  )
  const tail = session.openTail()
  console.log(
    tail === null
      ? '尾部: 闭合'
      : `尾部: 未闭合（turn ${tail.turn}${tail.step === null ? '' : ` step ${tail.step}`}，欠 ${tail.pending.length} 条结果）`,
  )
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

/**
 * 造一个崩溃现场：工具已记录"开始执行"，但结果没落盘，step/turn 也没关。
 * 这正是 DSH 的 `interruptedTurnClosers` 要处理的形态（packages/core/session/src/repair.ts）。
 */
/**
 * `simulate-crash`：手工造一个"工具已记录开始、结果没落盘、turn 未闭合"的日志。
 *
 * 为什么需要它：崩溃恢复最难的是**复现**。这个命令把"崩溃现场"变成可重复生成的文件，
 * 于是 `resume` 的修复路径可以被随时验证，而不必等真的出一次事故。
 */
function commandSimulateCrash(config: Config): void {
  const id = createSessionId()
  const file = SessionFile.create(config.sessionsDir, id, config.cwd)
  const session = SessionLog.create(id)
  session.attachSink((event) => file.append(event))

  const turn = 1
  const callId = 'crash-call-1'
  session.append('turn/start', { turn })
  session.append('system/message', {
    text: buildSystemPrompt(config.cwd, defaultTools.map((tool) => tool.name)),
  })
  session.append('user/message', { text: '读一下 README 的开头，用一句话总结。', source: 'user' })
  session.append('step/start', { turn, step: 1 })
  session.append('assistant/message', {
    text: '我先读 README。',
    toolCalls: [{ id: callId, name: 'read_file', args: { path: 'README.md' } }],
  })
  session.append('tool/call', {
    turn,
    step: 1,
    callId,
    name: 'read_file',
    args: JSON.stringify({ path: 'README.md' }),
  })
  // 故意不写 tool/result / step/end / turn/end：模拟进程在这里被 kill。
  file.close()

  console.log(`已生成"崩溃"会话: ${id}`)
  console.log(`日志: ${sessionPath(config.sessionsDir, id)}`)
  console.log(`\n下一步：`)
  console.log(`  node src/main.ts inspect ${id}`)
  console.log(`  node src/main.ts resume ${id} --mock`)
}

/**
 * 命令分发。第一条位置参数是命令名；不认识就当作用户任务（默认 `run`），
 * 这样 `node src/main.ts 看一下这个项目` 这种简写也能用。
 */
async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const mock = argv.includes('--mock')
  const args = argv.filter((arg) => arg !== '--mock')
  const known = new Set(['run', 'resume', 'replay', 'inspect', 'list', 'simulate-crash', 'help'])
  const command = args[0] !== undefined && known.has(args[0]) ? args[0] : 'run'
  const rest = command === 'run' && !known.has(args[0] ?? '') ? args : args.slice(1)
  const config = loadConfig(process.cwd(), mock)

  switch (command) {
    case 'run':
      await commandRun(rest.join(' ').trim() || '介绍一下这个项目', config)
      return
    case 'resume': {
      const [id, ...task] = rest
      if (!id) throw new Error('用法: resume <会话id> [任务]')
      await commandResume(id, task.join(' ').trim(), config)
      return
    }
    case 'replay': {
      const [id] = rest
      if (!id) throw new Error('用法: replay <会话id>')
      commandReplay(id, config)
      return
    }
    case 'inspect': {
      const [id] = rest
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
    default:
      console.log(USAGE)
      return
  }
}

main().catch((error: unknown) => {
  console.error('\n运行失败:', error instanceof Error ? error.message : error)
  process.exitCode = 1
})
