/**
 * 第 1 章 · 对话词汇表
 *
 * DSH 对应：packages/llm/llm（文档 docs/subsystems/llm-streaming.zh.md）
 *
 * 为什么第一步先定义类型？
 * 因为 agent 的本质是"把模型说的话变成结构化动作"。DSH 把这件事拆成两层：
 *   1. 一套与厂商无关的词汇（Message / ContentBlock / StreamChunk）；
 *   2. 一堆适配器，只负责在这套词汇和各家 API 之间翻译。
 * 于是"换模型"变成了"换适配器"，循环本身一行都不用改。
 *
 * 本章只保留最小子集：文本 + 工具调用 + 工具结果。
 */

export type Role = 'system' | 'user' | 'assistant' | 'tool'

/** 模型发起的一次工具调用。DSH 里它是 assistant 消息内容块的一种。 */
export interface ToolCall {
  /** 调用 id：工具结果必须带上它，模型才知道"这是对哪次调用的回答" */
  id: string
  name: string
  /** 已解析成对象的参数。DSH 会先按 schema 校验再执行；本章先不校验（第 3 章补上）。 */
  args: Record<string, unknown>
}

/**
 * 一条对话消息。两个设计点都和 DSH 保持一致：
 *
 * 1. assistant 可以**同时**有 text 和 toolCalls —— 模型经常"边说边做"
 *    （"我先看看 package.json" + 一次 read_file 调用）。
 *    如果你只允许二选一，就会丢掉模型的一部分意图。
 *
 * 2. 工具结果是一条**独立的 tool 消息**，而不是拼回 assistant 里。
 *    DSH 更进一步：工具结果是一条独立的会话事件（tool/result）。
 */
export interface Message {
  role: Role
  text: string
  toolCalls?: ToolCall[]
  /** role === 'tool' 时，指向它回应的是哪次调用 */
  toolCallId?: string
  /**
   * 工具失败时置 true。
   * 关键设计：失败**不是异常**，而是一种结果，要交回给模型看。
   * 模型看到"文件不存在"才会去 list 目录，看到"命令报错"才会去修。
   */
  isError?: boolean
}

/** 工具的对外声明，会被翻译成 JSON Schema 放进请求里。DSH 里叫 ToolDefinition。 */
export interface ToolSpec {
  name: string
  description: string
  /** 一个 JSON Schema 对象（type: 'object' 那套） */
  parameters: Record<string, unknown>
}
