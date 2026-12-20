/**
 * 第 1 章 · 模型适配器
 *
 * DSH 对应：packages/llm/llm 的 adapter 约定（还有 llm-deepseek / llm-pi-ai 两个实现）
 *
 * 这一层只做一件事：把我们自己的 Message/ToolSpec 翻译成某家 API 的格式，再把结果翻译回来。
 * 循环永远只看见 LlmAdapter 接口，所以：
 *   - 想换厂商 → 写一个新 adapter；
 *   - 想离线测试 → 写一个脚本化 adapter（本文件末尾的 createScriptedAdapter）。
 * 这就是 DSH 里"能力 seam"的最小形态：接口 + 实现 + 消费者。
 */

import type { Message, ToolCall, ToolSpec } from './types.ts'

/**
 * 一次模型请求的业务输入：要喂的对话、可用的工具、以及系统提示词。
 * 它不包含"用哪个模型"——那是 adapter 的构造参数。这样换模型不必改请求形状。
 */
export interface LlmRequest {
  system: string
  messages: readonly Message[]
  tools: readonly ToolSpec[]
}

/**
 * 一次模型输出的业务结果：说了什么（text）+ 要用哪些工具（toolCalls）。
 * 两者可以同时非空——模型经常"边说边做"；把工具调用丢掉，就丢了它的一部分意图。
 */
export interface LlmResponse {
  /** 模型这一轮说的话（可能为空，尤其是"直接调工具"时） */
  text: string
  /** 这一轮要求执行的工具调用，可能为空 */
  toolCalls: ToolCall[]
}

/**
 * 模型适配器：循环与厂商之间唯一的缝。
 *
 * 业务意义是"换模型不改循环"：重试、流式、统计、离线回放都挂在这个接口下，
 * 而循环只看到 `call(request) → response`。DSH 里同一位置挂着多个适配器包，
 * 测试用的 replay/mock 也走这条路。
 */
export interface LlmAdapter {
  readonly name: string
  call(req: LlmRequest): Promise<LlmResponse>
}

/* ------------------------------------------------------------------ */
/* 实现 1：真实的 DeepSeek / 任意 OpenAI 兼容端点                        */
/* ------------------------------------------------------------------ */

interface OpenAiToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

interface OpenAiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  tool_calls?: OpenAiToolCall[]
  tool_call_id?: string
}

/**
 * 把我们的词汇翻译成 OpenAI 兼容格式。
 *
 * 注意 tool 消息：OpenAI 协议里没有 isError 字段，所以我们用文本前缀把错误标记带给模型。
 * DSH 的原生协议有结构化的 isError，不需要这种妥协——这是"自己定义词汇"的好处。
 */
function toOpenAiMessages(system: string, messages: readonly Message[]): OpenAiMessage[] {
  const out: OpenAiMessage[] = [{ role: 'system', content: system }]
  for (const m of messages) {
    if (m.role === 'tool') {
      const prefix = m.isError ? '[工具执行失败] ' : ''
      out.push({ role: 'tool', content: prefix + m.text, tool_call_id: m.toolCallId ?? '' })
      continue
    }
    if (m.role === 'assistant') {
      const msg: OpenAiMessage = { role: 'assistant', content: m.text }
      if (m.toolCalls?.length) {
        msg.tool_calls = m.toolCalls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.args) },
        }))
      }
      out.push(msg)
      continue
    }
    out.push({ role: m.role === 'system' ? 'system' : 'user', content: m.text })
  }
  return out
}

function parseToolArgs(raw: string): Record<string, unknown> {
  if (!raw) return {}
  try {
    const value: unknown = JSON.parse(raw)
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
  } catch {
    // 模型偶尔会给出坏 JSON。不要抛异常炸掉整个循环，交给第 3 章的"schema 校验"处理。
    return { __parseError: raw }
  }
}

/**
 * 真实适配器：把我们的词汇翻译成 OpenAI 兼容协议。
 * 注意 `isError` 在协议里没有对应字段，所以用文本前缀把"失败"带给模型——
 * 这是"自己定义词汇"的价值：DSH 原生协议里 isError 是结构化的。
 */
export function createDeepSeekAdapter(opts: {
  apiKey: string
  baseUrl: string
  model: string
}): LlmAdapter {
  if (!opts.apiKey) {
    throw new Error('缺少 DEEPSEEK_API_KEY。想先离线跑通请看 --mock 模式。')
  }
  return {
    name: `deepseek:${opts.model}`,
    async call(req: LlmRequest): Promise<LlmResponse> {
      const body = {
        model: opts.model,
        messages: toOpenAiMessages(req.system, req.messages),
        tools: req.tools.map((t) => ({
          type: 'function',
          function: { name: t.name, description: t.description, parameters: t.parameters },
        })),
        stream: false,
      }
      const res = await fetch(`${opts.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${opts.apiKey}`,
        },
        body: JSON.stringify(body),
      })
      if (!res.ok) {
        const detail = await res.text().catch(() => '')
        throw new Error(`模型请求失败 ${res.status}: ${detail.slice(0, 500)}`)
      }
      const json = (await res.json()) as {
        choices?: Array<{
          message?: { content?: string | null; tool_calls?: OpenAiToolCall[] }
        }>
      }
      const message = json.choices?.[0]?.message
      return {
        text: message?.content ?? '',
        toolCalls: (message?.tool_calls ?? []).map((c) => ({
          id: c.id,
          name: c.function.name,
          args: parseToolArgs(c.function.arguments),
        })),
      }
    },
  }
}

/* ------------------------------------------------------------------ */
/* 实现 2：脚本化适配器（离线验证循环用，也用来复现 bug）                 */
/* ------------------------------------------------------------------ */

/**
 * 按顺序返回预先写好的响应。
 * 它的价值不是"假装有模型"，而是：循环、工具、错误处理都能在没有 API key 的情况下被验证。
 * DSH 里对应 packages/test-support/llm-replay 与 packages/test-support/llm-mock-server 这两个包
 * ——它把"可复现"当成基础设施（所以放在 test-support 而不是 llm）。
 */
/**
 * 脚本化适配器：按顺序返回预置响应。
 * 它的业务价值不是"假装有模型"，而是让循环、工具、错误处理在**没有 API key** 时也能被验证——
 * "可复现"是测试与教学的基础设施，不是玩具。
 */
export function createScriptedAdapter(script: readonly LlmResponse[]): LlmAdapter {
  let i = 0
  return {
    name: 'scripted',
    async call(): Promise<LlmResponse> {
      const next = script[i] ?? { text: '（脚本已用完，循环应当结束）', toolCalls: [] }
      i += 1
      return next
    },
  }
}
