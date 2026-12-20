/**
 * 第 7 章 · HTTP + SSE 服务
 *
 * DSH 对应：packages/host/webserver（路由/SSE 载体）与 packages/web（Web 应用装配）。
 *
 * 三件事，故意做得很小：
 *   GET  /               一个最小客户端（HTML + 原生 JS）
 *   GET  /api/state      当前投影（UI 渲染的唯一数据源）
 *   GET  /api/events     SSE：新事件实时推送（客户端收到后重新拉 state）
 *   POST /api/run        { task } → 在同一个会话里跑一轮
 *
 * 为什么"推事件、拉投影"而不是"直接推 HTML"：投影逻辑只有一份（服务端），
 * 客户端不需要理解事件；将来换终端/桌面端，投影照样复用。
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SessionLog } from './session.ts'
import { project } from './projection.ts'
import type { SessionEvent } from './events.ts'

/**
 * 服务的依赖：一个会话、一个端口、一个"跑一轮"的回调、一个静态目录。
 *
 * `runner` 由 main 注入，服务层因此不认识循环——它只负责"HTTP 怎么说"，
 * 不负责"agent 怎么跑"，两层可以各自替换。
 */
export interface ServeOptions {
  session: SessionLog
  port: number
  /** 跑一轮；由 main 注入（服务层不认识 loop） */
  runner: (task: string) => Promise<void>
  /** 静态文件目录 */
  publicDir: string
}

export interface ServeHandle {
  close(): Promise<void>
  url: string
}

/**
 * 起服务。核心设计是"**推事件、拉投影**"：
 * SSE 只告诉客户端"有新事件"，渲染数据仍从 `/api/state` 取——
 * 这样投影只有一份（服务端），不会出现客户端与服务端两套 fold 逻辑漂移。
 */
export function startServer(options: ServeOptions): ServeHandle {
  const clients = new Set<ServerResponse>()

  // 会话新增事件 → 广播给所有 SSE 连接（只发 seq/type，客户端据此刷新 state）。
  options.session.onEvent((event) => {
    const payload = `event: session-event\ndata: ${JSON.stringify({ seq: event.seq, type: event.type })}\n\n`
    for (const client of clients) client.write(payload)
  })

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    try {
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(readFileSync(join(options.publicDir, 'index.html')))
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/state') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify(project(options.session)))
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        })
        res.write(': connected\n\n')
        clients.add(res)
        req.on('close', () => clients.delete(res))
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/run') {
        const body = await readBody(req)
        const task = String((JSON.parse(body || '{}') as { task?: string }).task ?? '')
        if (task === '') {
          res.writeHead(400).end('task 不能为空')
          return
        }
        res.writeHead(202, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ accepted: true }))
        await options.runner(task) // 后台跑；事件通过 SSE 推
        return
      }
      res.writeHead(404).end('not found')
    } catch (error) {
      res.writeHead(500).end(error instanceof Error ? error.message : String(error))
    }
  })

  server.listen(options.port, '127.0.0.1')
  return {
    url: `http://127.0.0.1:${options.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of clients) client.end()
        clients.clear()
        server.close(() => resolve())
      }),
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8')
    })
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}
