/**
 * 第 1 章 · 入口
 *
 * 三件事：读配置 → 选适配器（真实 / 脚本化）→ 跑循环并打印过程。
 *
 * 用法：
 *   node src/main.ts "帮我看看这个项目是做什么的"          # 真实模型
 *   node src/main.ts --mock "随便什么任务"                 # 离线跑通，不需要 API key
 *
 * 为什么要有 --mock：学习时最怕"跑不起来"，而不是"看不懂"。
 * 有了脚本化适配器，循环、工具、错误处理都能离线验证——这本身也是 DSH 的设计习惯
 * （packages/test-support/llm-replay、packages/test-support/llm-mock-server）。
 */

import { loadConfig, readTaskFromArgv } from './config.ts'
import { createDeepSeekAdapter, createScriptedAdapter, type LlmAdapter } from './llm.ts'
import { runAgentLoop, type LoopEvent } from './loop.ts'
import { defaultTools } from './tools.ts'

/**
 * 系统提示词（第 4 章会拆成分段组装）。
 * 三个必须说清楚的东西：你是谁、你在哪、你能用哪些工具且有什么规矩。
 */
function buildSystemPrompt(cwd: string, toolNames: string[]): string {
  return [
    '你是一个在本地文件系统上工作的 AI 助手。',
    `当前工作目录：${cwd}`,
    `可用工具：${toolNames.join(', ')}。`,
    // 环境事实：模型看不到启动脚本，容易臆测"没配 key / 没联网"。把它作为事实写进提示词，
    // 并要求"要确认就用工具查"，而不是靠猜。
    '运行环境：配置（模型、密钥、端点）已由启动脚本从 .env 或环境变量载入，当前进程可以正常访问网络与子进程。',
    '不要断言某个配置"没有设置"——需要确认时用 run_cmd 检查（例如 PowerShell 的 $env:NAME）。',
    '',
    '工作方式：',
    '1. 先收集事实（读文件、跑命令），再下结论；不要凭空猜测文件内容或环境状态。',
    '2. 需要多个信息就连续调用工具，不要一次问一个问题。',
    '3. 工具返回"失败"是正常信息，读它、改你的做法，不要重复同样的调用。',
    '4. 任务完成后，用一段简洁的中文说明你做了什么、结论是什么。',
  ].join('\n')
}

/** 离线脚本：演示"边说边做"、连续两次读文件、最后总结。 */
function mockScript() {
  return [
    {
      text: '我先看看项目根目录的说明文件。',
      toolCalls: [{ id: 'mock-call-1', name: 'read_file', args: { path: 'README.md' } }],
    },
    {
      text: '再看一眼 package.json 确认技术栈。',
      toolCalls: [{ id: 'mock-call-2', name: 'read_file', args: { path: 'package.json' } }],
    },
    {
      text:
        '（mock）这是离线演示：我读到了 README.md 和 package.json，' +
        '确认这是一个最小 agent 循环的教学项目。真实模型下这里会是它自己的总结。',
      toolCalls: [],
    },
  ]
}

function printEvent(event: LoopEvent): void {
  switch (event.kind) {
    case 'step-start':
      console.log(`\n── step ${event.step} ──`)
      return
    case 'assistant':
      if (event.text) console.log(`🤖 ${event.text.replace(/\n/g, '\n   ')}`)
      return
    case 'tool-call':
      console.log(`   → ${event.call.name} ${JSON.stringify(event.call.args)}`)
      return
    case 'tool-result': {
      const status = event.isError ? '失败' : 'ok'
      const preview = event.content.replace(/\s+/g, ' ').slice(0, 160)
      console.log(`   ← [${status}] ${preview}${event.content.length > 160 ? '…' : ''}`)
      return
    }
    case 'done':
      console.log(`\n=== 最终答复（共 ${event.step} 步）===\n${event.answer}`)
      return
    case 'stopped':
      console.log(`\n=== 到达步数上限 ${event.steps}，循环中止 ===`)
      return
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const config = loadConfig(argv)
  const task = readTaskFromArgv(argv) || '介绍一下这个项目'
  const toolNames = defaultTools.map((t) => t.name)

  let adapter: LlmAdapter
  if (config.mock) {
    adapter = createScriptedAdapter(mockScript())
    console.log('[mock 模式] 不调用真实模型，使用脚本化响应')
  } else {
    adapter = createDeepSeekAdapter({
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      model: config.model,
    })
  }

  console.log(`adapter: ${adapter.name}`)
  console.log(`cwd    : ${config.cwd}`)
  console.log(`tools  : ${toolNames.join(', ')}`)
  console.log(`task   : ${task}`)

  await runAgentLoop({
    adapter,
    tools: defaultTools,
    system: buildSystemPrompt(config.cwd, toolNames),
    cwd: config.cwd,
    task,
    maxSteps: config.maxSteps,
    onEvent: printEvent,
  })
}

main().catch((error: unknown) => {
  console.error('\n运行失败:', error instanceof Error ? error.message : error)
  process.exitCode = 1
})
