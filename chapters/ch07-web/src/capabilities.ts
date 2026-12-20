/**
 * 第 5 章 · 能力装配（组合根）
 *
 * DSH 对应：apps/cli 的 profile 装配 + `cordis.patch.yml` 的分层组合。
 *
 * 这一个函数就是"组合根"：读配置 → 建注册表 → 挂内置工具 → 加载插件 → 发现技能 →
 * 连 MCP server。主程序（main）只负责调用它，然后拿 `registry.tools()` 去跑循环。
 *
 * 想验证"扩展不改主程序"？把 agent.config.json 里的 "word-count" 删掉再跑：
 * 工具消失、提示词里的工具清单跟着变、循环一行没动。
 */

import type { Config } from './config.ts'
import { AdapterRegistry, ToolRegistry } from './registry.ts'
import { loadPlugins } from './plugins.ts'
import { createSkillTool, discoverSkills, type SkillSummary } from './skills.ts'
import { defaultTools } from './tools.ts'
import { commandPolicy, sandboxPolicy } from './policies.ts'
import type { PreHook } from './pipeline.ts'
import { connectMcpServer, type Connection } from './mcp/bridge.ts'
import { attachSampleServer } from './mcp/sample-server.ts'
import { MemoryTransport, StdioTransport } from './mcp/transport.ts'

export interface Capabilities {
  registry: ToolRegistry
  /** pre-execute 链：内置沙箱/命令策略 + 插件追加的策略 */
  preHooks: PreHook[]
  adapters: AdapterRegistry
  skills: SkillSummary[]
  mcp: Connection[]
  plugins: string[]
}

export async function buildCapabilities(config: Config): Promise<Capabilities> {
  const registry = new ToolRegistry()
  for (const tool of defaultTools) registry.register({ tool, source: 'builtin' })

  const preHooks: PreHook[] = [sandboxPolicy(config.sandbox), commandPolicy()]
  const loadedPlugins = loadPlugins(config.plugins, { tools: registry, preHooks })

  const skills = discoverSkills(config.skillsDirs)
  if (skills.length > 0) {
    registry.register({ tool: createSkillTool(skills), source: 'plugin', origin: 'skills' })
  }

  const mcp: Connection[] = []
  for (const server of config.mcpServers) {
    if (server.transport === 'memory') {
      const [clientSide, serverSide] = MemoryTransport.pair()
      attachSampleServer(serverSide)
      mcp.push(await connectMcpServer({ registry, transport: clientSide, serverName: server.name }))
    } else {
      const transport = new StdioTransport(server.command ?? 'node', server.args ?? [])
      await transport.start()
      mcp.push(await connectMcpServer({ registry, transport, serverName: server.name }))
    }
  }

  return { registry, preHooks, adapters: new AdapterRegistry(), skills, mcp, plugins: loadedPlugins.loaded }
}

/** `capabilities` 子命令的表格输出：能力从哪来，一眼可见。 */
export function describeCapabilities(caps: Capabilities, config: Config): string {
  const lines: string[] = []
  lines.push(`组合文件 : ${config.configPath}`)
  lines.push(`插件     : ${caps.plugins.length === 0 ? '（无）' : caps.plugins.join(', ')}`)
  lines.push(`技能     : ${caps.skills.length === 0 ? '（无）' : caps.skills.map((skill) => skill.name).join(', ')}`)
  lines.push(
    `MCP      : ${caps.mcp.length === 0 ? '（无）' : caps.mcp.map((conn) => `${conn.serverInfo.name}(${conn.tools.length} 工具)`).join(', ')}`,
  )
  lines.push('')
  lines.push('工具:')
  for (const entry of caps.registry.entries()) {
    const origin = entry.origin === undefined ? '' : ` · ${entry.origin}`
    lines.push(`  ${entry.tool.name.padEnd(26)} ${entry.source}${origin}`)
  }
  return lines.join('\n')
}
