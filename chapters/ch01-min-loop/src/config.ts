/**
 * 第 1 章 · 配置
 *
 * 原则：凡是"部署差异"（用哪个模型、走哪个地址、工作目录在哪），都从环境变量来，
 * 不要写死在代码里。DSH 把这条做到极致——它连"用哪个循环"都是配置。
 *
 * 环境变量：
 *   DEEPSEEK_API_KEY  必填（--mock 模式除外）
 *   LLM_BASE_URL      默认 https://api.deepseek.com（任何 OpenAI 兼容端点都行）
 *   LLM_MODEL         默认 deepseek-chat
 *   MAX_STEPS         默认 20，防止死循环烧钱
 */

export interface Config {
  apiKey: string
  baseUrl: string
  model: string
  /** agent 的工作目录：所有文件路径都相对于它解析 */
  cwd: string
  maxSteps: number
  mock: boolean
}

export function loadConfig(argv: readonly string[]): Config {
  const mock = argv.includes('--mock')
  return {
    apiKey: process.env.DEEPSEEK_API_KEY ?? '',
    baseUrl: (process.env.LLM_BASE_URL ?? 'https://api.deepseek.com').replace(/\/+$/, ''),
    model: process.env.LLM_MODEL ?? 'deepseek-chat',
    cwd: process.cwd(),
    maxSteps: Number(process.env.MAX_STEPS ?? 20),
    mock,
  }
}

/** 把命令行里的位置参数当成任务描述。 */
export function readTaskFromArgv(argv: readonly string[]): string {
  const words = argv.filter((a) => !a.startsWith('--'))
  return words.join(' ').trim()
}
