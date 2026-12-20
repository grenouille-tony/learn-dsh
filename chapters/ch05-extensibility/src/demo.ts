/**
 * 第 3 章 · 演示（不调用模型，逐个触发每道关卡）
 *
 * 为什么要有它：模型的行为无法保证一定触发某条策略，但"策略是否生效"必须每次都能复现。
 * DSH 的做法是用测试固定这些行为（packages/core/tools/tests/ 里有大量这样的用例）；
 * 教学版把它做成一个命令，让你一眼看到每道关卡拦下了什么、留下了什么错误码。
 */

import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { Config } from './config.ts'
import { SessionLog } from './session.ts'
import { SessionFile, sessionPath } from './persistence.ts'
import { ToolPipeline } from './pipeline.ts'
import { approvalForTools, commandPolicy, sandboxPolicy, spillPolicy } from './policies.ts'
import { Observations } from './observation.ts'
import { defaultTools, type ToolDefinition } from './tools.ts'
import type { ToolCall } from './types.ts'

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 演示用工具：都不碰真实文件系统，因此不依赖平台差异。 */
const slowTool: ToolDefinition = {
  name: 'slow_task',
  description: '演示超时：固定耗时 1500ms。',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  async execute() {
    await sleep(1500)
    return 'done'
  },
}

const bigTool: ToolDefinition = {
  name: 'big_output',
  description: '演示大输出：返回 5000 个字符。',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  async execute() {
    return `BEGIN\n${'x'.repeat(5000)}\nEND`
  },
}

const sensitiveTool: ToolDefinition = {
  name: 'sensitive_action',
  description: '演示人工审批：本身没有副作用。',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  async execute() {
    return '敏感操作已执行'
  },
}

interface Scenario {
  label: string
  call: ToolCall
  /** 期望看到的错误码；`ok` 表示期望成功 */
  expect: string
  /** 用哪个 pipeline（默认：没有审批通道） */
  pipeline?: 'default' | 'approving'
}

const SCENARIOS: readonly Scenario[] = [
  {
    label: '参数校验',
    call: { id: 's1', name: 'write_file', args: { path: 'notes.txt' } },
    expect: 'INVALID_ARGS',
  },
  {
    label: '写前必读',
    call: { id: 's2', name: 'write_file', args: { path: 'notes.txt', content: 'hello' } },
    expect: 'FS_NOT_OBSERVED',
  },
  {
    label: '读不存在的文件',
    call: { id: 's3', name: 'read_file', args: { path: 'notes.txt' } },
    expect: 'ENOENT',
  },
  {
    label: '读后创建',
    call: { id: 's4', name: 'write_file', args: { path: 'notes.txt', content: 'hello' } },
    expect: 'ok',
  },
  {
    label: '越界路径',
    call: { id: 's5', name: 'write_file', args: { path: '../escape.txt', content: 'x' } },
    expect: 'DENIED_BY_POLICY',
  },
  {
    label: '硬拒绝命令',
    call: { id: 's6', name: 'run_cmd', args: { command: 'rm -rf /' } },
    expect: 'DENIED_BY_POLICY',
  },
  {
    label: '需审批（无通道）',
    call: { id: 's7', name: 'run_cmd', args: { command: 'git push origin main' } },
    expect: 'APPROVAL_UNAVAILABLE',
  },
  {
    label: '审批通过（有通道）',
    call: { id: 's8', name: 'sensitive_action', args: {} },
    expect: 'ok',
    pipeline: 'approving',
  },
  {
    label: '大输出落盘',
    call: { id: 's9', name: 'big_output', args: {} },
    expect: 'ok + spill',
  },
  {
    label: '超时',
    call: { id: 's10', name: 'slow_task', args: {} },
    expect: 'TOOL_TIMEOUT',
  },
]

export async function runDemo(config: Config): Promise<void> {
  const workdir = join(config.cwd, 'demo')
  rmSync(workdir, { recursive: true, force: true })
  mkdirSync(workdir, { recursive: true })

  const observations = new Observations()
  const spillDir = join(workdir, '.spills')
  const tools = [...defaultTools, slowTool, bigTool, sensitiveTool]

  const shared = {
    pre: [
      sandboxPolicy('workspace-write'),
      commandPolicy(),
      approvalForTools(['sensitive_action'], '这是一个敏感操作，需要人工确认'),
    ],
    post: [spillPolicy({ cwd: workdir, dir: spillDir, maxChars: config.spillMaxChars })],
    timeoutMs: 300,
  }
  const pipelines = {
    default: new ToolPipeline(shared),
    approving: new ToolPipeline({ ...shared, approve: async () => true }),
  }

  const id = `demo-${Date.now().toString(36)}`
  const file = SessionFile.create(config.sessionsDir, id, workdir)
  const session = SessionLog.create(id)
  session.attachSink((event) => file.append(event))

  session.append('turn/start', { turn: 1 })
  session.append('user/message', { text: '第 3 章：流水线演示', source: 'user' })
  session.append('step/start', { turn: 1, step: 1 })

  console.log(`workspace: ${workdir}`)
  console.log(`session  : ${sessionPath(config.sessionsDir, id)}\n`)
  console.log(' #  场景                  结果                        判定  详情')

  for (const [index, scenario] of SCENARIOS.entries()) {
    const pipeline = pipelines[scenario.pipeline ?? 'default']
    session.append('tool/call', {
      turn: 1,
      step: 1,
      callId: scenario.call.id,
      name: scenario.call.name,
      args: JSON.stringify(scenario.call.args),
    })
    const outcome = await pipeline.execute({
      call: scenario.call,
      tools,
      cwd: workdir,
      sessionId: id,
      turn: 1,
      step: 1,
      run: (args, exec, signal) =>
        exec.tool.execute(args, { cwd: workdir, mode: 'workspace-write', observations, signal }),
    })
    session.append('tool/result', {
      turn: 1,
      step: 1,
      callId: scenario.call.id,
      name: scenario.call.name,
      content: outcome.content,
      isError: outcome.isError,
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
    })

    const actual = outcome.isError ? (outcome.error?.code ?? 'ERROR') : 'ok'
    const spilled = !outcome.isError && outcome.content.includes('[输出过大，已落盘]') ? ' + spill' : ''
    const verdict = actual + spilled === scenario.expect ? '✓' : `✗ 期望 ${scenario.expect}`
    const detail = outcome.content.replace(/\s+/g, ' ').slice(0, 78)
    console.log(
      `${String(index + 1).padStart(2)}  ${scenario.label.padEnd(21)} ${(actual + spilled).padEnd(27)} ${verdict.padEnd(5)} ${detail}`,
    )
  }

  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  file.close()

  console.log(`\n大输出落盘到: ${join(workdir, '.spills', id, 's9.txt')}`)
  console.log(`事件日志    : ${sessionPath(config.sessionsDir, id)}`)
  console.log('\n看日志里被拒绝的调用留下了什么：')
  console.log(`  node src/main.ts inspect ${id}`)
}
