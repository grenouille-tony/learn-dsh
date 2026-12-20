/**
 * 第 5 章 · 插件
 *
 * DSH 对应：docs/user/develop/basic/index.zh.md（插件就是导出 apply(ctx) 的模块）
 *          与 docs/cookbook/extension-cookbook.zh.md 的"钩子插件"示例。
 *
 * 一个插件能做两类贡献，本章各给一个例子：
 *   1. **加工具**：`word-count` 提供 `word_count`（统计工作目录文件里某个词出现多少次）；
 *   2. **加策略**：`secret-guard` 往 pre-execute 钩子里插一条"参数里疑似密钥就拒绝"。
 *
 * 为什么策略也算扩展点：安全策略每家公司都不一样，把它写死在主程序里，
 * 意味着每换一个部署就要 fork 一份代码。DSH 的做法是让策略也走插件。
 */

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { PreHook } from './pipeline.ts'
import type { ToolRegistry } from './registry.ts'
import { ToolFailure, type ToolDefinition } from './tools.ts'

/**
 * 插件能碰到的两个扩展面：工具注册表（加能力）与 pre-execute 链（加策略）。
 * 只给这两样是刻意的——插件不该拿到会话、循环或持久化句柄。
 */
export interface PluginHost {
  tools: ToolRegistry
  /** 插件可以往这条 pre-execute 链里追加策略 */
  preHooks: PreHook[]
}

/**
 * 一个插件的契约：名字（配置里引用它）、描述（给人和 `capabilities` 看）、
 * setup（真正注册东西的地方）。真实的 DSH 插件是 npm 包，这里是内置模块。
 */
export interface PluginModule {
  name: string
  description: string
  setup(host: PluginHost): void
}

const wordCountPlugin: PluginModule = {
  name: 'word-count',
  description: '提供 word_count 工具：统计文件里某个词出现的次数',
  setup(host) {
    const tool: ToolDefinition = {
      name: 'word_count',
      description: '统计工作目录下某个文本文件里，指定词语出现的次数（大小写不敏感）。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对于工作目录的文件路径' },
          word: { type: 'string', description: '要统计的词' },
        },
        required: ['path', 'word'],
        additionalProperties: false,
      },
      paths: (args) => (typeof args.path === 'string' ? [args.path] : []),
      async execute(args, ctx) {
        const path = String(args.path)
        const word = String(args.word)
        if (word === '') throw new ToolFailure('INVALID_ARGS', 'word 不能为空')
        const text = await readFile(resolve(ctx.cwd, path), 'utf8')
        const occurrences = text.toLowerCase().split(word.toLowerCase()).length - 1
        return `"${word}" 在 ${path} 里出现 ${occurrences} 次`
      },
    }
    host.tools.register({ tool, source: 'plugin', origin: 'word-count' })
  },
}

const secretGuardPlugin: PluginModule = {
  name: 'secret-guard',
  description: '策略插件：工具参数里出现疑似密钥时直接拒绝',
  setup(host) {
    // 这不是"更严格的沙箱"，而是"组织自己的合规规则"——所以它属于插件，不属于内核。
    const secretPattern = /(sk-[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{12,}|ghp_[A-Za-z0-9]{20,})/
    host.preHooks.push(async (exec, next) => {
      const serialized = JSON.stringify(exec.args)
      const hit = secretPattern.exec(serialized)
      if (hit !== null) {
        return {
          kind: 'deny',
          code: 'DENIED_BY_POLICY',
          reason: `参数里出现疑似密钥（${hit[0].slice(0, 6)}…），已拒绝。请改用占位符，不要传真实凭据。`,
        }
      }
      return next()
    })
  },
}

/** 内置插件表：名字 → 模块。真实 DSH 里这些来自各自的 npm 包。 */
export const BUILTIN_PLUGINS: readonly PluginModule[] = [wordCountPlugin, secretGuardPlugin]

export interface LoadedPlugins {
  loaded: string[]
  disposers: Array<() => void>
}

/**
 * 按配置加载插件。
 * 名字不认识就**加载失败**（不是静默跳过）——DSH 的原则：配置错误要在大声的地方失败。
 */
export function loadPlugins(names: readonly string[], host: PluginHost): LoadedPlugins {
  const loaded: string[] = []
  const disposers: Array<() => void> = []
  for (const name of names) {
    const plugin = BUILTIN_PLUGINS.find((candidate) => candidate.name === name)
    if (plugin === undefined) {
      throw new Error(`未知插件: ${name}（可用: ${BUILTIN_PLUGINS.map((p) => p.name).join(', ')}）`)
    }
    const before = host.preHooks.length
    plugin.setup(host)
    disposers.push(() => {
      // 撤销这个插件压进来的策略（工具由 ToolRegistry 的 disposer 撤销，这里没保留，示例从简）
      host.preHooks.splice(before)
    })
    loaded.push(plugin.name)
  }
  return { loaded, disposers }
}
