/**
 * 第 5 章 · MCP 桥接
 *
 * DSH 对应：packages/mcp/mcp-client 把远端工具注册进 `ctx.tools` 的那一步。
 *
 * 这是本章的"啊哈"时刻：MCP 工具一旦注册进同一个注册表，
 * 就**自动**获得我们在第 3 章做的所有保障——参数校验、沙箱、审批、超时、落盘。
 * 因为流水线面对的是"工具"这个抽象，不关心它来自本进程还是子进程。
 */

import { McpClient } from './client.ts'
import type { ToolRegistry } from '../registry.ts'
import { ToolFailure, type ToolDefinition } from '../tools.ts'
import type { Transport } from './transport.ts'

export interface ConnectOptions {
  registry: ToolRegistry
  transport: Transport
  serverName: string
}

export interface Connection {
  client: McpClient
  tools: string[]
  serverInfo: { name: string; version?: string }
}

/** 连接、握手、列出工具、逐个注册。名字前缀避免不同 server 撞名。 */
/**
 * 连接一个 MCP server，并把它的工具注册进**同一个** ToolRegistry。
 *
 * 这是本章最值得记住的后果：一旦注册进同一张表，外部工具就自动获得第 3 章的全部保障——
 * 参数校验（用 server 给的 inputSchema）、沙箱路径检查、审批、超时、大输出落盘。
 * 流水线面对的是"工具"这个抽象，不关心它来自本进程还是子进程。
 *
 * 命名用 `mcp__<server>__<tool>` 前缀，避免不同 server 之间撞名。
 */
export async function connectMcpServer(options: ConnectOptions): Promise<Connection> {
  const client = new McpClient(options.transport, options.serverName)
  const info = await client.initialize()
  const tools = await client.listTools()
  const registered: string[] = []

  for (const remote of tools) {
    const name = `mcp__${options.serverName}__${remote.name}`
    const tool: ToolDefinition = {
      name,
      description: `${remote.description ?? remote.name}（来自 MCP server "${options.serverName}"）`,
      parameters: remote.inputSchema,
      async execute(args) {
        const result = await client.callTool(remote.name, args)
        if (result.isError) throw new ToolFailure('MCP_TOOL_ERROR', result.text, 'McpToolError')
        return result.text
      },
    }
    options.registry.register({ tool, source: 'mcp', origin: options.serverName })
    registered.push(name)
  }

  // 握手成功但一个工具都没有，也是合法状态（server 可以只提供 resources）。
  return { client, tools: registered, serverInfo: info.serverInfo }
}
