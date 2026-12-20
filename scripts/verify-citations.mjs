#!/usr/bin/env node
/**
 * 校验学习笔记里引用的 DSH 路径是否真实存在于指定版本的源码检出中。
 *
 * 为什么需要它：DSH 的包路径很容易记岔（`tool-fs` 在 `fs/` 下、`llm-replay` 在 `test-support/` 下、
 * 设置服务在 `settings/settings` 而不是 `core/settings`）。写错不会报错，只会让读者按图索骥扑空。
 *
 * 判定规则（按顺序）：
 *   1. 路径在本学习仓库内真实存在                     → 本地链接，跳过
 *   2. 作为 `packages/<token>` 或带前缀路径在源码中存在 → 通过
 *   3. 属于已知事件名（如 agent/pre-step、tool/result）→ 跳过（它们不是文件路径）
 *   4. 其余形如 `a/b` 的 token                        → 警告：请改写成完整 packages/... 路径
 *
 * 用法：
 *   node scripts/verify-citations.mjs [额外文件...]
 *   DSH_SOURCE=D:/path/to/checkout node scripts/verify-citations.mjs ../某文档.md
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const projectRoot = dirname(here)
/**
 * 源码检出位置：优先环境变量 DSH_SOURCE，否则尝试常见位置（同级目录 / 作者本机默认）。
 * 都找不到时给出可执行提示，而不是把每条引用都报成"不存在"。
 */
const repoRoot = [
  process.env.DSH_SOURCE,
  resolve(projectRoot, '../deepseek-harness'),
  resolve(projectRoot, '../deepseek-harness-dsh-v0.2.2-rc.5'),
  'D:/dsharness/deepseek-harness-dsh-v0.2.2-rc.5',
].find((candidate) => typeof candidate === 'string' && candidate !== '' && existsSync(join(candidate, 'packages')))
if (repoRoot === undefined) {
  console.error('找不到 DSH 源码检出。请 clone https://github.com/deepseek-ai/deepseek-harness 并检出 v0.2.2-rc.5，')
  console.error('然后设置 $env:DSH_SOURCE="<path>" 再运行本脚本。')
  process.exit(2)
}

const ROOT_PREFIXES = ['packages/', 'apps/', 'docs/', 'python/', 'vendor/']
/** 本仓库自己的目录，不是 DSH 引用 */
const LOCAL_PREFIXES = ['src/', 'chapters/', 'scripts/', 'lib/', 'tests/', 'test/', 'node_modules/', 'workspace/', '.sessions/', '.spills/', 'public/', 'api/']

/**
 * 非路径记号：协议方法名（MCP 的 tools/list）与常见语法写法（try/catch），
 * 它们看起来像 `a/b`，但不是文件路径。
 */
const PROTOCOL_SYMBOLS = new Set([
  'tools/list',
  'tools/call',
  'tools/get',
  'resources/list',
  'prompts/list',
  'notifications/initialized',
  'try/catch',
  'resolve/reject',
  'null/undefined',
])

/**
 * 已知的模型/会话事件名。它们看起来像 `a/b`，但不是文件路径。
 * 只收文档里真实出现过的，宁可少收也不要放过真正的路径错误。
 */
const EVENT_SYMBOLS = [
  'agent/pre-step',
  'agent/request',
  'agent/assistant-stream',
  'agent/turn-stopping',
  'agent/created',
  'agent/status',
  'agent/inbox/claimed',
  'session/event',
  'session/created',
  'turn/start',
  'turn/end',
  'step/start',
  'step/end',
  'tool/result',
  'tool/call',
  'tool/ptc-dispatch',
  'tools/pre-execute',
  'tools/execute',
  'tools/post-execute',
  'tools/result',
  'llm/stream',
  'fs/observed',
  'fs/write-intent',
  'fs/edit-intent',
  'fs/delete-intent',
  'session-telemetry/record',
  'system/message',
  'user/message',
  'assistant/message',
  'assistant/attempt',
  'request/header',
  'request/context',
  'approval/request',
  'approval/policy',
  'compaction/start',
  'compaction/summary',
  'compaction/end',
  'compaction/prune',
  'compaction/summary-error',
  'goal/change',
  'goal/round',
]

function isPlaceholder(token) {
  return /\.\.\.|[*<>{}$…]|NN|chNN/.test(token)
}

const packagesDir = join(repoRoot, 'packages')
if (!existsSync(packagesDir)) {
  console.error(`找不到 ${packagesDir}，请用 DSH_SOURCE 指定正确的源码目录。`)
  process.exit(2)
}
const GROUPS = new Set(
  readdirSync(packagesDir).filter((name) => statSync(join(packagesDir, name)).isDirectory()),
)

const TWO_SEGMENT = /^[a-z][a-z0-9-]*\/[A-Za-z0-9._-]+$/

/** 返回 'local' | 'ok' | 'warn' */
function classify(token) {
  if (!token.includes('/') || isPlaceholder(token)) return 'local'
  const clean = token.replace(/[\\/]+$/, '')
  if (existsSync(join(projectRoot, clean))) return 'local'
  if (EVENT_SYMBOLS.includes(clean)) return 'local'
  if (PROTOCOL_SYMBOLS.has(clean)) return 'local'
  if (existsSync(join(repoRoot, clean))) return 'ok'
  const [first] = clean.split('/')
  if (GROUPS.has(first) && existsSync(join(repoRoot, 'packages', clean))) return 'ok'
  if (ROOT_PREFIXES.some((prefix) => clean.startsWith(prefix))) return 'warn'
  if (LOCAL_PREFIXES.some((prefix) => clean.startsWith(prefix))) return 'local'
  if (TWO_SEGMENT.test(clean)) return 'warn'
  return 'local'
}

function walkFiles(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, out)
    else if (/\.(md|ts|mjs)$/.test(entry.name)) out.push(full)
  }
  return out
}

const extra = process.argv.slice(2).map((file) => resolve(process.cwd(), file))
const targets = [
  join(projectRoot, 'README.md'),
  ...walkFiles(join(projectRoot, 'docs'), []),
  ...walkFiles(join(projectRoot, 'chapters'), []),
  ...extra,
].filter((file) => existsSync(file))

const problems = []
let checked = 0

for (const file of targets) {
  const lines = readFileSync(file, 'utf8').split('\n')
  lines.forEach((line, index) => {
    for (const match of line.matchAll(/`([^`\n]+)`/g)) {
      const token = match[1].trim()
      if (classify(token) !== 'warn') {
        if (token.includes('/') && !isPlaceholder(token)) checked += 1
        continue
      }
      checked += 1
      problems.push({ file: relative(projectRoot, file) || file, line: index + 1, citation: token })
    }
  })
}

console.log(`源码检出: ${repoRoot}`)
console.log(`校验文件: ${targets.length} 个，DSH 引用: ${checked} 条`)

if (problems.length === 0) {
  console.log('全部命中 ✓')
  process.exit(0)
}

console.log(`\n有 ${problems.length} 条引用不在源码中（或写法不规范）：`)
for (const problem of problems) {
  console.log(`  ✗ ${problem.file}:${problem.line}  ${problem.citation}`)
}
process.exit(1)
