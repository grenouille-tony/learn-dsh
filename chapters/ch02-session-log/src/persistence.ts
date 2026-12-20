/**
 * 第 2 章 · 落盘
 *
 * DSH 对应：packages/session/session-persistence-jsonl（文档 docs/subsystems/persistence.zh.md）
 *
 * DSH 的存储约定（README 里写得很明确），本章照搬了其中三条最关键、也最容易做错的：
 *   1. **文件名带格式版本**：`session.v1.jsonl`；版本升级就写新文件，绝不原地改写旧代；
 *   2. **创建不落盘，第一次追加才落盘**：避免留下"空会话"；
 *   3. **崩溃后保留已提交前缀**，只处理尾部：不完整的最后一行丢弃，已提交的记录绝不重写。
 *
 * 有意简化：DSH 默认用带校验和的 zstandard 帧、支持多代并发发布（generation）与
 * v0→v4 的相邻迁移链；我们只做未压缩的 JSONL 单代文件，方便用记事本直接看。
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import type { SessionEvent } from './events.ts'

/** 我们的存储格式版本。改事件结构时 +1，并另写新文件（不迁移旧文件）。 */
export const SESSION_FORMAT = 1

/**
 * 会话文件的头行：物理格式的"身份证"。
 * 它回答三个问题：这是哪个会话、用哪版格式写的、在哪个目录里产生的。
 * 读取方先认 `format` 再解释后面的事件——所以格式变了只需换文件名，不必猜旧文件。
 */
export interface SessionHeader {
  type: 'header'
  format: number
  sessionId: string
  createdAt: number
  cwd: string
}

/**
 * 一次"读盘"的产物。调用方拿到它就能判断：这是完整日志，还是崩过（尾部残缺）。
 * `tornTail` 不是错误，而是**事实**——恢复流程要据此补事件，而不是假装没发生。
 */
export interface LoadedSession {
  header: SessionHeader
  events: SessionEvent[]
  /** 尾部是否有一行残缺记录被丢弃（崩溃的典型痕迹） */
  tornTail: boolean
}

/** 会话目录：一个会话一个目录，便于整体迁移/删除，也避免文件名冲突。 */
export function sessionDir(root: string, id: string): string {
  return join(root, id)
}

/** 文件名即格式版本，和 DSH 一样：`session.v1.jsonl`、将来 `session.v2.jsonl`。 */
export function sessionPath(root: string, id: string): string {
  return join(sessionDir(root, id), `session.v${SESSION_FORMAT}.jsonl`)
}

/** 会话 id：可读、按时间排序、目录名安全（没有路径分隔符）。 */
export function createSessionId(now: number = Date.now()): string {
  const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-')
  const salt = Math.random().toString(36).slice(2, 6)
  return `s-${stamp}-${salt}`
}

/**
 * 一个会话的物理文件句柄：负责"追加 + fsync"，不负责业务语义。
 *
 * 与 `SessionLog` 的分工：日志对象管事件的含义与投影，文件对象只管**把字节安全地写下去**。
 * 两者通过 `attachSink` 连接——所以换存储后端（SQLite、远端）时，日志与循环都不用动。
 */
export class SessionFile {
  readonly path: string
  readonly header: SessionHeader
  private readonly fd: number

  private constructor(path: string, header: SessionHeader, fd: number) {
    this.path = path
    this.header = header
    this.fd = fd
  }

  /**
   * 新建会话目录并写入头行。
   * 用 `wx` 打开：同名会话已存在时直接失败，而不是把两份日志混在一个文件里。
   */
  static create(root: string, id: string, cwd: string, now: number = Date.now()): SessionFile {
    const dir = sessionDir(root, id)
    mkdirSync(dir, { recursive: true })
    const path = sessionPath(root, id)
    const header: SessionHeader = { type: 'header', format: SESSION_FORMAT, sessionId: id, createdAt: now, cwd }
    const fd = openSync(path, 'wx')
    writeSync(fd, `${JSON.stringify(header)}\n`)
    fsyncSync(fd)
    return new SessionFile(path, header, fd)
  }

  /** 打开已有会话继续追加（恢复用）。 */
  static open(root: string, id: string): { file: SessionFile; loaded: LoadedSession } {
    const path = sessionPath(root, id)
    const loaded = readSessionFile(path)
    const fd = openSync(path, 'a')
    return { file: new SessionFile(path, loaded.header, fd), loaded }
  }

  /**
   * 追加一条事件并 fsync。
   *
   * DSH 是一次 append 批次对应一次 fsync（更省）；我们一条一条来，代价是慢，好处是
   * "任何一条已经返回的事件都已经在磁盘上"这件事在代码里一眼可见。
   */
  append(event: SessionEvent): void {
    writeSync(this.fd, `${JSON.stringify(event)}\n`)
    fsyncSync(this.fd)
  }

  /** 关闭句柄。进程退出前必须调用，否则最后一条已 fsync 的事件仍在，但句柄会泄漏。 */
  close(): void {
    closeSync(this.fd)
  }
}

/** 读取一个会话文件；只容忍"最后一行"残缺。 */
export function readSessionFile(path: string): LoadedSession {
  if (!existsSync(path)) throw new Error(`会话文件不存在: ${path}`)
  const text = readFileSync(path, 'utf8')
  const lines = text.split('\n').filter((line) => line.trim().length > 0)
  const first = lines.shift()
  if (first === undefined) throw new Error(`会话文件是空的: ${path}`)
  const header = parseJson<SessionHeader>(first, path, 1)
  if (header.type !== 'header') throw new Error(`首行不是 header（格式版本不匹配？）: ${path}`)

  const events: SessionEvent[] = []
  let tornTail = false
  lines.forEach((line, index) => {
    try {
      events.push(parseJson<SessionEvent>(line, path, index + 2))
    } catch (error) {
      const isLast = index === lines.length - 1
      // 已提交的中间行坏掉 = 文件损坏，必须报错；只有最后一行允许是"写到一半"。
      if (!isLast) throw error
      tornTail = true
    }
  })
  return { header, events, tornTail }
}

function parseJson<T>(line: string, path: string, lineNumber: number): T {
  try {
    return JSON.parse(line) as T
  } catch {
    throw new Error(`${path}:${lineNumber} 不是合法 JSON（文件可能损坏或写到一半）`)
  }
}

/** 列出所有会话（按创建时间倒序），用于 `list` 子命令。 */
export function listSessions(root: string): SessionHeader[] {
  if (!existsSync(root)) return []
  const headers: SessionHeader[] = []
  for (const entry of readdirSync(root)) {
    const path = join(root, entry, `session.v${SESSION_FORMAT}.jsonl`)
    if (!existsSync(path) || !statSync(path).isFile()) continue
    try {
      const first = readFileSync(path, 'utf8').split('\n', 1)[0]
      if (first) headers.push(JSON.parse(first) as SessionHeader)
    } catch {
      // 坏掉的会话目录不该让整个 list 失败。
    }
  }
  return headers.sort((a, b) => b.createdAt - a.createdAt)
}
