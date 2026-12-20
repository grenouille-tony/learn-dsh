/**
 * 第 3 章 · 工具执行流水线
 *
 * DSH 对应：packages/core/tools/src/pipeline.ts
 *          文档 docs/tool-execution-pipeline.zh.md（那张流程图就是本章要实现的东西）
 *
 * 顺序（和 DSH 一致，缺一不可）：
 *
 *   tool/call（事件，由 loop 在调用前写）
 *     → lookup
 *     → 参数校验（INVALID_ARGS）
 *     → tools/pre-execute  waterfall（策略：沙箱路径、危险命令）—— 可 allow / deny / ask
 *     → ask 时问审批通道；**没有应答者就失败即关闭**
 *     → tools/execute  waterfall（包住执行：超时、取消、指标）
 *     → 工具体（变更类工具在这里过 fs 观测门禁）
 *     → tools/post-execute waterfall —— 可 accept（可替换内容）/ block（转成错误结果）
 *     → tools/result 观察者（只读，失败不影响结果）
 *     → tool/result（事件，由 loop 写）
 *
 * two 个关键语义，抄的时候最容易漏：
 *   1. **waterfall 必须调用 `next()`** 才会继续往下；不调用就等于短路（DSH 文档明确写了这条）。
 *   2. **deny 不会执行工具体**，但仍然产出一个 `isError` 结果——模型要看到"为什么被拒"。
 */

import { validateArgs, type JsonSchema } from './schema.ts'
import { ToolFailure, type ToolDefinition } from './tools.ts'
import type { ToolCall } from './types.ts'

/**
 * 工具错误的"词汇表"。这组码不是给程序员看的日志级别，而是**给模型看的行动指南**：
 * - `INVALID_ARGS`     → 改参数重试（模型自己能修）
 * - `DENIED_BY_POLICY` → 换做法或说明原因（模型不该硬撞）
 * - `APPROVAL_*`       → 需要人；没有通道时必须拒绝（不许默认放行）
 * - `TOOL_TIMEOUT`     → 换更小的操作或分步
 * - `TOOL_FAILED`      → 工具自身的意外错误
 * 同一个码会同时出现在 `tool/result` 事件的 error 字段与 trace 里，保证"模型看到的"和"审计看到的"一致。
 */
export const TOOL_ERRORS = {
  UNKNOWN_TOOL: 'UNKNOWN_TOOL',
  INVALID_ARGS: 'INVALID_ARGS',
  DENIED_BY_POLICY: 'DENIED_BY_POLICY',
  APPROVAL_REQUIRED: 'APPROVAL_REQUIRED',
  APPROVAL_REJECTED: 'APPROVAL_REJECTED',
  APPROVAL_UNAVAILABLE: 'APPROVAL_UNAVAILABLE',
  TOOL_TIMEOUT: 'TOOL_TIMEOUT',
  TOOL_ABORTED: 'TOOL_ABORTED',
  TOOL_FAILED: 'TOOL_FAILED',
} as const

/**
 * 走到流水线里的一次调用。`turn`/`step` 用于把结果归到正确的轮次；
 * `sessionId` 供策略做"按会话"的判定（例如落盘目录、审计）。
 * 策略拿到的是只读视图——想改参数只能拒绝或让工具自己处理。
 */
export interface ToolExecution {
  readonly call: ToolCall
  readonly tool: ToolDefinition
  readonly args: Record<string, unknown>
  readonly cwd: string
  readonly sessionId: string
  readonly turn: number
  readonly step: number
}

/**
 * 执行前策略链的三种结论：
 * - `allow`：继续往下（注意：策略必须调用 `next()` 才等于 allow，直接返回 allow 会短路后面的策略）；
 * - `deny`：确定性拒绝，附带理由与错误码，工具体**不会执行**，但模型会收到一条失败结果；
 * - `ask`：需要人判断；流水线会去问审批通道，没有通道时按 fail-closed 拒绝。
 */
export type PreDecision =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string; code: string }
  | { kind: 'ask'; reason: string; code: string }

/**
 * 执行后策略链的两种结论：
 * - `accept`：可带一份新内容（大输出落盘后的"预览 + 定位符"就是这么替换的）；
 * - `block`：把纠正意见变成**错误结果**，模型会看到"这次不行，原因是…"，而不是当没发生。
 */
export type PostDecision =
  | { kind: 'accept'; content?: string }
  | { kind: 'block'; feedback: string; code: string }

export interface ToolOutcome {
  content: string
  isError: boolean
  error?: { name: string; code: string }
}

/**
 * 两类钩子的业务分工，别混：
 * - `PreHook` 是**门禁**：决定"这次要不要执行"，只能读调用、不能改参数；
 * - `PostHook` 是**改写**：决定"执行结果给模型看什么"，可以换内容或打回成错误。
 */
export type PreHook = (exec: ToolExecution, next: () => Promise<PreDecision>) => Promise<PreDecision>
export type PostHook = (
  exec: ToolExecution,
  outcome: ToolOutcome,
  next: () => Promise<PostDecision>,
) => Promise<PostDecision>
/**
 * 结果观察者：指标、审计、UI 通知挂这里。
 * 它看到的是**已结算的最终结果**，所以出错不能改变工具结果（流水线里会吞掉它的异常）。
 */
export type ResultObserver = (exec: ToolExecution, outcome: ToolOutcome) => void

export type Phase =
  | 'lookup'
  | 'validate'
  | 'pre-execute'
  | 'approval'
  | 'execute'
  | 'post-execute'
  | 'result'

export interface PipelineOptions {
  pre?: readonly PreHook[]
  post?: readonly PostHook[]
  observers?: readonly ResultObserver[]
  /** 每次调用的执行预算 */
  timeoutMs: number
  /** ask 的应答者。缺省 = 没有审批通道 = 失败即关闭（DSH 的 `unavailable`） */
  approve?: (exec: ToolExecution, reason: string) => Promise<boolean>
  /** 观测钩子：只用于打印 trace，不参与决策 */
  onPhase?: (phase: Phase, exec: ToolExecution, detail?: string) => void
}

export interface ExecuteInput {
  call: ToolCall
  tools: readonly ToolDefinition[]
  cwd: string
  sessionId: string
  turn: number
  step: number
  /** 工具体需要的能力（沙箱模式、观测登记、取消信号由流水线提供） */
  run(args: Record<string, unknown>, exec: ToolExecution, signal: AbortSignal): Promise<string>
}

export class ToolPipeline {
  private readonly options: PipelineOptions

  constructor(options: PipelineOptions) {
    this.options = options
  }

  async execute(input: ExecuteInput): Promise<ToolOutcome> {
    const { call } = input
    const tool = input.tools.find((candidate) => candidate.name === call.name)
    if (tool === undefined) {
      return failure(TOOL_ERRORS.UNKNOWN_TOOL, `未知工具: ${call.name}`, 'ToolNotFoundError')
    }

    const exec: ToolExecution = {
      call,
      tool,
      args: call.args,
      cwd: input.cwd,
      sessionId: input.sessionId,
      turn: input.turn,
      step: input.step,
    }

    // ① 参数校验：不可信输入挡在最前面，工具体与策略都不用自己防。
    const violations = validateArgs(tool.parameters as JsonSchema, call.args)
    if (violations.length > 0) {
      this.options.onPhase?.('validate', exec, violations.join('; '))
      return failure(TOOL_ERRORS.INVALID_ARGS, `invalid arguments: ${violations.join('; ')}`, 'InvalidArgsError')
    }

    // ② pre-execute waterfall。
    const decision = await this.runPre(exec, 0)
    this.options.onPhase?.('pre-execute', exec, decision.kind)
    if (decision.kind === 'deny') {
      return failure(decision.code, decision.reason, 'PolicyDeniedError')
    }

    // ③ ask：问审批通道；没有通道就拒绝（fail-closed）。
    if (decision.kind === 'ask') {
      this.options.onPhase?.('approval', exec, decision.reason)
      if (this.options.approve === undefined) {
        return failure(
          TOOL_ERRORS.APPROVAL_UNAVAILABLE,
          `需要人工批准，但当前没有可用的审批通道，调用被拒绝（fail-closed）：${decision.reason}`,
          'ApprovalError',
        )
      }
      const allowed = await this.options.approve(exec, decision.reason)
      if (!allowed) {
        return failure(
          TOOL_ERRORS.APPROVAL_REJECTED,
          `人工拒绝了这次调用：${decision.reason}`,
          'ApprovalError',
        )
      }
    }

    // ④ 执行（外面包一层超时/取消）。
    const executed = await this.runWithBudget(exec, input)

    // ⑤ post-execute waterfall：accept 可以替换内容，block 会把结果变成错误。
    const post = await this.runPost(exec, executed, 0)
    this.options.onPhase?.('post-execute', exec, post.kind)
    const outcome: ToolOutcome =
      post.kind === 'block'
        ? { content: post.feedback, isError: true, error: { name: 'PostPolicyError', code: post.code } }
        : { ...executed, ...(post.content === undefined ? {} : { content: post.content }) }

    // ⑥ 观察者：只读通知，它失败不能影响结果。
    for (const observer of this.options.observers ?? []) {
      try {
        observer(exec, outcome)
      } catch {
        // DSH 在这里只记一条 warn：观察者坏了是它自己的问题，不能改变工具结果。
      }
    }
    this.options.onPhase?.('result', exec, outcome.error?.code ?? 'ok')
    return outcome
  }

  private async runPre(exec: ToolExecution, index: number): Promise<PreDecision> {
    const hook = this.options.pre?.[index]
    if (hook === undefined) return { kind: 'allow' }
    return hook(exec, () => this.runPre(exec, index + 1))
  }

  private async runPost(exec: ToolExecution, outcome: ToolOutcome, index: number): Promise<PostDecision> {
    const hook = this.options.post?.[index]
    if (hook === undefined) return { kind: 'accept' }
    return hook(exec, outcome, () => this.runPost(exec, outcome, index + 1))
  }

  /**
   * 执行 + 时间预算。
   *
   * 注意：超时**不能**依赖工具体自己检查信号。一个卡死的调用必须由外面放弃等待，
   * 否则整轮就卡住了。所以这里用 race：到点就返回 TOOL_TIMEOUT，同时 abort 信号让
   * 还活着的实现有机会清理（例如 kill 子进程）。
   */
  private async runWithBudget(exec: ToolExecution, input: ExecuteInput): Promise<ToolOutcome> {
    const controller = new AbortController()
    let timedOut = false
    let timer: NodeJS.Timeout | undefined

    const timeout = new Promise<ToolOutcome>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort()
        resolve(failure(TOOL_ERRORS.TOOL_TIMEOUT, `工具执行超过 ${this.options.timeoutMs}ms，已中止`, 'ToolTimeoutError'))
      }, this.options.timeoutMs)
    })

    const running = (async (): Promise<ToolOutcome> => {
      try {
        const content = await input.run(exec.args, exec, controller.signal)
        return { content, isError: false }
      } catch (error) {
        if (timedOut) {
          return failure(TOOL_ERRORS.TOOL_TIMEOUT, `工具执行超过 ${this.options.timeoutMs}ms，已中止`, 'ToolTimeoutError')
        }
        if (error instanceof ToolFailure) {
          return { content: error.message, isError: true, error: { name: error.infoName, code: error.code } }
        }
        if (controller.signal.aborted) {
          return failure(TOOL_ERRORS.TOOL_ABORTED, '调用已取消', 'AbortError')
        }
        const message = error instanceof Error ? error.message : String(error)
        return failure(TOOL_ERRORS.TOOL_FAILED, message, 'ToolError')
      }
    })()

    try {
      return await Promise.race([running, timeout])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}

function failure(code: string, message: string, name: string): ToolOutcome {
  return { content: message, isError: true, error: { name, code } }
}
