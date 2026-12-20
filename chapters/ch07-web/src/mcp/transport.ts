/**
 * 第 5 章 · MCP 传输层
 *
 * DSH 对应：packages/mcp/mcp-client（连接、协议、作用域工具）。
 *
 * MCP 的本质是 **JSON-RPC 2.0 over 某个传输**。把传输抽出来，收益立刻出现：
 *   - 真实部署用 stdio（子进程）或 HTTP；
 *   - 测试/教学用**内存传输**，同一套协议代码、零进程、零网络。
 * 这就是"能力 seam"的最小示范：换传输不改客户端，换客户端不改传输。
 */

export interface RpcError {
  code: number
  message: string
}

export interface RpcMessage {
  jsonrpc: '2.0'
  id?: number
  method?: string
  params?: unknown
  result?: unknown
  error?: RpcError
}

export interface Transport {
  send(message: RpcMessage): void
  onMessage(handler: (message: RpcMessage) => void): void
  close(): void
}

/** 内存传输：两端各一个，send 的消息异步投递到对端。 */
export class MemoryTransport implements Transport {
  private peer?: MemoryTransport
  private handler?: (message: RpcMessage) => void
  private closed = false

  static pair(): [MemoryTransport, MemoryTransport] {
    const a = new MemoryTransport()
    const b = new MemoryTransport()
    a.peer = b
    b.peer = a
    return [a, b]
  }

  send(message: RpcMessage): void {
    if (this.closed) throw new Error('传输已关闭')
    const peer = this.peer
    if (peer === undefined) throw new Error('内存传输没有对端')
    // 用 microtask 模拟异步投递：调用方不能假设"同步就收到回应"。
    queueMicrotask(() => {
      if (!peer.closed) peer.handler?.(structuredClone(message))
    })
  }

  onMessage(handler: (message: RpcMessage) => void): void {
    this.handler = handler
  }

  close(): void {
    this.closed = true
  }
}

/**
 * stdio 传输：每行一条 JSON。
 * 注意 EPERM：在受限沙箱里 spawn 会被拒绝，要给出人话而不是崩掉。
 */
export class StdioTransport implements Transport {
  private handler?: (message: RpcMessage) => void
  private child?: ReturnType<typeof import('node:child_process').spawn>
  private buffer = ''
  private readonly command: string
  private readonly args: readonly string[]

  // 注意：不能用 TS 的"参数属性"（constructor(private x)）——类型擦除模式不支持，运行会直接报错。
  constructor(command: string, args: readonly string[]) {
    this.command = command
    this.args = args
  }

  async start(): Promise<void> {
    const { spawn } = await import('node:child_process')
    let child
    try {
      child = spawn(this.command, [...this.args], { stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'SPAWN_FAILED'
      throw new Error(`无法启动 MCP server（${code}）：${this.command}。受限沙箱中可用内存传输演示。`)
    }
    this.child = child
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      this.buffer += chunk
      let index = this.buffer.indexOf('\n')
      while (index !== -1) {
        const line = this.buffer.slice(0, index).trim()
        this.buffer = this.buffer.slice(index + 1)
        if (line) this.dispatch(line)
        index = this.buffer.indexOf('\n')
      }
    })
    child.stderr.on('data', () => {
      // MCP server 的日志走 stderr；不要混进协议流。
    })
    child.on('error', (error) => {
      this.handler?.({ jsonrpc: '2.0', error: { code: -32000, message: error.message } })
    })
  }

  private dispatch(line: string): void {
    try {
      this.handler?.(JSON.parse(line) as RpcMessage)
    } catch {
      // 非 JSON 行忽略：协议流里混进日志是常见事故。
    }
  }

  send(message: RpcMessage): void {
    const stdin = this.child?.stdin
    if (stdin === undefined) throw new Error('stdio 传输未启动')
    stdin.write(`${JSON.stringify(message)}\n`)
  }

  onMessage(handler: (message: RpcMessage) => void): void {
    this.handler = handler
  }

  close(): void {
    this.child?.kill()
  }
}
