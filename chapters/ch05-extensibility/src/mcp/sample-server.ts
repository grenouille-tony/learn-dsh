/**
 * 第 5 章 · 教学用 MCP server（内存传输）
 *
 * DSH 对应：真实 MCP server 由第三方提供（filesystem、github…），这里自己写一个最小的，
 * 只为把协议跑通、并且让演示完全离线可复现。
 *
 * 它实现了 MCP 的三个方法：initialize / tools/list / tools/call。
 * 工具声明用 `inputSchema`（JSON Schema），客户端的 bridge 会把它直接变成我们工具注册表里的
 * `parameters`——于是外部工具自动获得了参数校验、沙箱路径检查、审批、超时、落盘。
 */

import type { RpcMessage, Transport } from './transport.ts'

interface ToolImpl {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  run(args: Record<string, unknown>): string
}

const TOOLS: ToolImpl[] = [
  {
    name: 'add',
    description: '把两个数字相加（MCP 示例工具）',
    inputSchema: {
      type: 'object',
      properties: { a: { type: 'number' }, b: { type: 'number' } },
      required: ['a', 'b'],
      additionalProperties: false,
    },
    run: (args) => String(Number(args.a) + Number(args.b)),
  },
  {
    name: 'word_stats',
    description: '统计一段文本的词数（MCP 示例工具）',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
    run: (args) => {
      const words = String(args.text).trim().split(/\s+/).filter(Boolean)
      return `词数: ${words.length}`
    },
  },
]

function reply(transport: Transport, id: number, result: unknown): void {
  transport.send({ jsonrpc: '2.0', id, result })
}

function replyError(transport: Transport, id: number, code: number, message: string): void {
  transport.send({ jsonrpc: '2.0', id, error: { code, message } })
}

/** 把一个 MCP server 挂到传输的一端。 */
/**
 * 把一个"教学用 MCP server"挂到传输的一端。
 *
 * 为什么自己写一个：真实 server 需要网络/子进程，无法在受限环境里稳定复现；
 * 这个 server 只实现 initialize / tools/list / tools/call 三个方法，
 * 足以验证客户端的握手、列工具、调用与错误映射。
 * 它声明工具的方式（inputSchema）与真实 server 完全一致。
 */
export function attachSampleServer(transport: Transport): void {
  transport.onMessage((message: RpcMessage) => {
    if (message.id === undefined) return
    switch (message.method) {
      case 'initialize':
        reply(transport, message.id, {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'sample', version: '1.0.0' },
        })
        return
      case 'tools/list':
        reply(transport, message.id, {
          tools: TOOLS.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        })
        return
      case 'tools/call': {
        const params = message.params as { name?: string; arguments?: Record<string, unknown> }
        const tool = TOOLS.find((candidate) => candidate.name === params.name)
        if (tool === undefined) {
          replyError(transport, message.id, -32602, `未知工具: ${params.name}`)
          return
        }
        try {
          reply(transport, message.id, {
            content: [{ type: 'text', text: tool.run(params.arguments ?? {}) }],
          })
        } catch (error) {
          reply(transport, message.id, {
            content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
            isError: true,
          })
        }
        return
      }
      default:
        replyError(transport, message.id, -32601, `不支持的方法: ${message.method}`)
    }
  })
}
