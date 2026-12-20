/**
 * 第 5 章 · 注册表
 *
 * DSH 对应：packages/core/tools 的 `ctx.tools.register()` 与 llm 的适配器注册；
 *          更底层是 Cordis 的"注册即副作用"（注册返回 disposer，卸载时自动撤销）。
 *
 * 第 3 章的工具是 `defaultTools` 常量。这一章把它变成**注册表**：
 *   - 谁都可以注册（内置、插件、MCP、技能）；
 *   - 注册返回一个 disposer（卸载即撤销）；
 *   - 重名直接报错——同名工具是 bug，不是"后一个覆盖前一个"；
 *   - 每个工具都带来源（builtin / plugin / mcp），`capabilities` 命令能一眼看到能力从哪来。
 */

import type { ToolDefinition } from './tools.ts'
import type { LlmAdapter } from './llm.ts'

/**
 * 工具的来源标记。它不是装饰：`capabilities` 命令、审计、以及"这个工具能不能卸载"
 * 都依赖它。业务上必须能回答"这个能力是谁给的"。
 */
export type ToolSource = 'builtin' | 'plugin' | 'mcp'

export interface ToolEntry {
  tool: ToolDefinition
  source: ToolSource
  /** 谁贡献的：插件名 / MCP server 名 */
  origin?: string
}

/**
 * 工具注册表：进程内唯一的"能力清单"。
 *
 * 三条业务规则（照 DSH 的注册即副作用）：
 * 1. `register` 返回 disposer，卸载插件时能力必须能被真正撤销；
 * 2. 重名直接抛错——同名工具是 bug，静默覆盖会让人半夜排查"为什么我的工具没被调用"；
 * 3. 每个工具都记来源，能力表要能解释"它从哪来"。
 */
export class ToolRegistry {
  private readonly byName = new Map<string, ToolEntry>()

  /** 注册一个工具，返回撤销函数（模仿 Crodis 的 "registrations are effects"）。 */
  register(entry: ToolEntry): () => void {
    if (this.byName.has(entry.tool.name)) {
      throw new Error(`工具重名: ${entry.tool.name}（已由 ${this.byName.get(entry.tool.name)?.origin ?? 'builtin'} 注册）`)
    }
    this.byName.set(entry.tool.name, entry)
    return () => {
      if (this.byName.get(entry.tool.name) === entry) this.byName.delete(entry.tool.name)
    }
  }

  get(name: string): ToolEntry | undefined {
    return this.byName.get(name)
  }

  entries(): readonly ToolEntry[] {
    return [...this.byName.values()]
  }

  tools(): ToolDefinition[] {
    return this.entries().map((entry) => entry.tool)
  }

  names(): string[] {
    return this.entries().map((entry) => entry.tool.name)
  }
}

/** 模型适配器注册表：按名字解析，具体实现由组合根（main）注册。 */
/**
 * 模型适配器注册表：把"用哪个厂商"从代码变成配置。
 * 具体工厂由组合根（main）注册——注册表只负责按名字解析，不 import 任何厂商 SDK。
 */
export class AdapterRegistry {
  private readonly factories = new Map<string, () => LlmAdapter>()

  register(name: string, factory: () => LlmAdapter): void {
    if (this.factories.has(name)) throw new Error(`适配器重名: ${name}`)
    this.factories.set(name, factory)
  }

  resolve(name: string): LlmAdapter {
    const factory = this.factories.get(name)
    if (factory === undefined) {
      throw new Error(`未知适配器: ${name}（可用: ${[...this.factories.keys()].join(', ')}）`)
    }
    return factory()
  }

  names(): string[] {
    return [...this.factories.keys()]
  }
}
