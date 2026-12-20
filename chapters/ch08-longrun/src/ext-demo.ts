/**
 * 第 5 章 · 扩展演示（离线，不需要模型）
 *
 * 5 个场景，证明"三种扩展来源都进同一个注册表、走同一条流水线"：
 *   1. 插件工具 word_count（来自 word-count 插件）
 *   2. MCP 工具 mcp__sample__add（来自外部 server，经过参数校验）
 *   3. MCP 工具参数校验失败（INVALID_ARGS —— 外部工具同样被校验）
 *   4. 技能加载（skill 工具，正文按需取回）
 *   5. 插件策略 secret-guard（把疑似密钥的参数直接拒掉）
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Config } from './config.ts'
import { buildCapabilities } from './capabilities.ts'
import { ToolPipeline } from './pipeline.ts'
import { spillPolicy } from './policies.ts'
import { Observations } from './observation.ts'
import type { ToolCall } from './types.ts'

export async function runExtDemo(config: Config): Promise<void> {
  const caps = await buildCapabilities(config)
  const workdir = join(config.cwd, 'demo-ext')
  mkdirSync(workdir, { recursive: true })
  writeFileSync(join(workdir, 'f1.md'), '背景 背景 背景 别的词\n', 'utf8')

  const pipeline = new ToolPipeline({
    pre: caps.preHooks,
    post: [spillPolicy({ cwd: workdir, dir: join(workdir, '.spills'), maxChars: config.spillMaxChars })],
    timeoutMs: 3_000,
  })
  const observations = new Observations()

  const call = async (label: string, call: ToolCall): Promise<void> => {
    const outcome = await pipeline.execute({
      call,
      tools: caps.registry.tools(),
      cwd: workdir,
      sessionId: 'demo-ext',
      turn: 1,
      step: 1,
      run: (args, exec, signal) =>
        exec.tool.execute(args, { cwd: workdir, mode: 'workspace-write', observations, signal }),
    })
    const status = outcome.isError ? (outcome.error?.code ?? 'ERROR') : 'ok'
    const detail = outcome.content.replace(/\s+/g, ' ').slice(0, 82)
    console.log(`${label.padEnd(22)} ${status.padEnd(20)} ${detail}`)
  }

  console.log('工具来源（同一个注册表）：')
  for (const entry of caps.registry.entries()) {
    console.log(`  ${entry.tool.name.padEnd(26)} ${entry.source.padEnd(8)} ${entry.origin ?? ''}`)
  }
  console.log('')

  await call('插件工具', { id: 'd1', name: 'word_count', args: { path: 'f1.md', word: '背景' } })
  await call('MCP 工具', { id: 'd2', name: 'mcp__sample__add', args: { a: 2, b: 3 } })
  await call('MCP 参数校验', { id: 'd3', name: 'mcp__sample__add', args: { a: 'not-a-number', b: 3 } })
  await call('技能加载', { id: 'd4', name: 'skill', args: { name: 'sql-review' } })
  await call('插件策略拦截', { id: 'd5', name: 'write_file', args: { path: 'leak.txt', content: 'sk-abcdef1234567890' } })

  // 重名注册必须失败：能力表要能解释"每个工具只有一个来源"。
  let duplicate = '没有报错（这是 bug）'
  try {
    caps.registry.register({ tool: caps.registry.entries()[0]!.tool, source: 'plugin', origin: 'dup' })
  } catch (error) {
    duplicate = error instanceof Error ? error.message : String(error)
  }
  console.log(`\n重名注册: ${duplicate}`)
  console.log(`\n配置: 删掉 agent.config.json 里的 "word-count" 再跑一次，工具清单会少一项，循环不用改。`)
}
