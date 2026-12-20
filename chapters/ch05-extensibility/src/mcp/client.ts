/**
 * 第 5 章 · MCP 客户端
 *
 * DSH 对应：packages/mcp/mcp-client（connect / initialize / tools/list / tools/call）。
 *
 * 它只做三件事：initialize、列工具、调工具。协议细节（id 配对、超时、通知）都在这里，
 * 上层（bridge）只看到"有一批工具，可以 callTool"。
 */

import type { RpcMessage, Transport } from './transport.ts'

/**
 * 一个远端工具的声明。`inputSchema` 会被**直接**当成我们工具的 parameters 用——
 * 这是"外部工具与本地工具同构"的关键：校验、提示词、审批都不必为 MCP 特判。
 */
export interface McpToolDef {
  name: string
  description?: string
  /** 服务端给的 JSON Schema，直接作为工具参数 schema 用 */
  inputSchema: Record<string, unknown>
}

export interface McpServerInfo {
  name: string
  version?: string
}

const REQUEST_TIMEOUT_MS = 5_000

/**
 * MCP 客户端：只做握手、列工具、调工具三件事。
 *
 * 两个必须有的工程保护：
 * - **id 配对**：并发调用时响应可能乱序，靠 id 把结果还给正确的调用方；
 * - **超时**：一个不响应的 server 会让整轮挂死，5 秒后放弃并报错。
 * 协议细节都关在这里，上层（bridge）只看到"有一批工具、可以 callTool"。
 */
export class McpClient {
  private nextId = 1
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>()
  private readonly transport: Transport
  readonly serverName: string

  constructor(transport: Transport, serverName: string) {
    this.transport = transport
    this.serverName = serverName
    transport.onMessage((message) => this.route(message))
  }

  private route(message: RpcMessage): void {
    if (message.id === undefined) return // 通知：本章不处理
    const entry = this.pending.get(message.id)
    if (entry === undefined) return
    this.pending.delete(message.id)
    clearTimeout(entry.timer)
    if (message.error !== undefined) {
      entry.reject(new Error(`MCP 错误 ${message.error.code}: ${message.error.message}`))
      return
    }
    entry.resolve(message.result)
  }

  private request(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`MCP 请求超时: ${method}`))
      }, REQUEST_TIMEOUT_MS)
      this.pending.set(id, { resolve, reject, timer })
      this.transport.send({ jsonrpc: '2.0', id, method, params })
    })
  }

  private notify(method: string, params: unknown): void {
    this.transport.send({ jsonrpc: '2.0', method, params })
  }

  /** 握手：协商协议版本并声明客户端能力。 */
  async initialize(): Promise<{ protocolVersion: string; serverInfo: McpServerInfo }> {
    const result = (await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'learn-dsh', version: '0.1.0' },
    })) as { protocolVersion: string; serverInfo: McpServerInfo }
    this.notify('notifications/initialized', {})
    return result
  }

  async listTools(): Promise<McpToolDef[]> {
    const result = (await this.request('tools/list', {})) as { tools: McpToolDef[] }
    return result.tools
  }

  /** 调工具；把 MCP 的 content 块拼成文本（本章只处理 text）。 */
  async callTool(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
    const result = (await this.request('tools/call', { name, arguments: args })) as {
      content?: Array<{ type: string; text?: string }>
      isError?: boolean
    }
    const text = (result.content ?? [])
      .map((block) => (block.type === 'text' ? block.text ?? '' : `[${block.type}]`))
      .join('\n')
    return { text: text || '(无输出)', isError: result.isError === true }
  }

  close(): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new Error('连接已关闭'))
    }
    this.pending.clear()
    this.transport.close()
  }
}
