/**
 * 第 3 章 · 大输出落盘（spill）
 *
 * DSH 对应：packages/spill/spill（`SaveTextSpill` / `SpillRef` / `SpillLocator`）
 *
 * 为什么必须做：一次 `cat` 十万行、一次 `web_fetch` 整页 HTML，如果原样进上下文，
 * 这一轮之后的**每一次**请求都要为它付钱，而且很快就会把窗口撑爆。
 *
 * DSH 的 `SpillRef` 有三个字段，我们照搬：
 *   - `locator`：**不透明**的模型可见句柄（本地后端就是文件路径）；
 *   - `bytes`：写入的精确 UTF-8 字节数；
 *   - `retrievalHint`：告诉模型怎么读回来。
 * 消费方只负责把 locator + hint 渲染给模型，**不要解析 locator**——
 * 这样换成对象存储或远端后端时，消费方一行都不用改。
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

/**
 * 一次落盘的返回值契约。三个字段各有不能省的用途：
 * - `locator`：**不透明**的模型可见句柄——本地后端是路径，换成对象存储就是 URI/key；
 *   消费方只负责渲染，永远不要解析它。
 * - `bytes`：精确的 UTF-8 字节数（按字符算会在中文上出错）。
 * - `hint`：告诉模型"怎么读回来"的人话（例如用 read_file 读这个路径）。
 */
export interface SpillRef {
  locator: string
  bytes: number
  hint: string
}

export interface SpillRequest {
  /** cwd：locator 是相对它的路径，保证模型能用自己的 read_file 读回来 */
  cwd: string
  /** 落盘根目录（绝对路径） */
  dir: string
  sessionId: string
  /** 用调用 id 命名，便于从日志回溯到具体是哪个工具、哪次调用 */
  callId: string
  text: string
}

export function spillText(request: SpillRequest): SpillRef {
  const targetDir = join(request.dir, request.sessionId)
  mkdirSync(targetDir, { recursive: true })
  const file = join(targetDir, `${sanitize(request.callId)}.txt`)
  writeFileSync(file, request.text, 'utf8')
  const locator = relative(request.cwd, file).replaceAll('\\', '/')
  return {
    locator,
    bytes: Buffer.byteLength(request.text, 'utf8'),
    hint: `完整内容已落盘，可用 read_file 读取 ${locator}，或用 grep 在该文件里搜索。`,
  }
}

/** 文件名只能是安全片段：调用 id 来自模型，不可信。 */
function sanitize(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'spill'
}
