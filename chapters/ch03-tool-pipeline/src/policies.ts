/**
 * 第 3 章 · 策略（挂在流水线的钩子上）
 *
 * DSH 对应：hooks 插件的写法见 docs/cookbook/extension-cookbook.zh.md 的"权限门禁"示例；
 *          沙箱见 packages/sandbox/sandbox-policy；
 *          超时见 packages/guard/timeout-policy（一个 tools/execute 包装）；
 *          大输出见 packages/spill/spill-policy。
 *
 * 三条设计原则：
 *   1. 策略只读 `exec`，不改调用参数——要改就走 post-execute 换结果；
 *   2. 策略之间靠 `next()` 串起来，**不调用就等于短路**；
 *   3. 策略自己不知道工具怎么实现，只知道"这次调用想干什么"。
 */

import { checkPath, type SandboxMode } from './sandbox.ts'
import { TOOL_ERRORS, type PostHook, type PreHook } from './pipeline.ts'
import { spillText } from './spill.ts'

/** 沙箱：路径必须在允许范围内；read-only 下不允许变更类工具。 */
export function sandboxPolicy(mode: SandboxMode): PreHook {
  return async (exec, next) => {
    for (const path of exec.tool.paths?.(exec.args) ?? []) {
      const verdict = checkPath(mode, exec.cwd, path, exec.tool.mutating === true)
      if (!verdict.ok) {
        return { kind: 'deny', code: TOOL_ERRORS.DENIED_BY_POLICY, reason: verdict.reason ?? '路径被沙箱拒绝' }
      }
    }
    return next()
  }
}

/**
 * 对命令类工具的两级规则，业务含义不同：
 * - `deny`：一望即知的破坏性操作，**不需要人判断**，直接拒（也不要给模型"再试一次"的错觉）；
 * - `ask`：有一定风险但可能是正常需求（发布、推送、装包），转人工；没有人就拒绝。
 * 分两级是为了别把"所有人都可能用"的操作一棍子打死，也别让"销毁数据"这种操作落到审批队列里等人点错。
 */
export interface CommandRules {
  /** 命中即直接拒绝（不需要人工判断） */
  deny: readonly RegExp[]
  /** 命中则转人工审批（ask）；没有审批通道时 fail-closed */
  ask: readonly RegExp[]
}

export const DEFAULT_COMMAND_RULES: CommandRules = {
  deny: [/rm\s+-rf\s+[/~]/i, /format\s+[a-z]:/i, /\bshutdown\b/i],
  ask: [/git\s+push/i, /npm\s+publish/i, /\bpip\s+install\b/i],
}

/** 按工具名要求人工审批（演示 ask → allow 路径用）。 */
export function approvalForTools(toolNames: readonly string[], reason: string): PreHook {
  return async (exec, next) => {
    if (toolNames.includes(exec.tool.name)) {
      return { kind: 'ask', code: TOOL_ERRORS.APPROVAL_REQUIRED, reason }
    }
    return next()
  }
}

/** 按命令内容做"硬拒绝 + 转审批"。只对命令执行类工具生效。 */
export function commandPolicy(rules: CommandRules = DEFAULT_COMMAND_RULES): PreHook {
  return async (exec, next) => {
    if (exec.tool.name !== 'run_cmd') return next()
    const command = String(exec.args.command ?? '')
    for (const rule of rules.deny) {
      if (rule.test(command)) {
        return {
          kind: 'deny',
          code: TOOL_ERRORS.DENIED_BY_POLICY,
          reason: `命令命中禁止规则 ${rule}，已拒绝：${command}`,
        }
      }
    }
    for (const rule of rules.ask) {
      if (rule.test(command)) {
        return {
          kind: 'ask',
          code: TOOL_ERRORS.APPROVAL_REQUIRED,
          reason: `命令需要人工批准（命中 ${rule}）：${command}`,
        }
      }
    }
    return next()
  }
}

export interface SpillPolicyOptions {
  cwd: string
  /** 落盘根目录（绝对路径） */
  dir: string
  /** 超过多少字符就落盘 */
  maxChars: number
  /** 回给模型的预览长度 */
  previewChars?: number
}

/**
 * 大输出落盘。
 * 注意它返回 `accept` 后**不再调用 `next()`**：内容已经被替换，后续 post 钩子看到的不再是原文。
 * 这个短路是刻意的，写清楚比"悄悄排在最后"安全。
 */
export function spillPolicy(options: SpillPolicyOptions): PostHook {
  return async (exec, outcome, next) => {
    if (outcome.isError || outcome.content.length <= options.maxChars) return next()
    const preview = outcome.content.slice(0, options.previewChars ?? 800)
    const ref = spillText({
      cwd: options.cwd,
      dir: options.dir,
      sessionId: exec.sessionId,
      callId: exec.call.id,
      text: outcome.content,
    })
    return {
      kind: 'accept',
      content:
        `[输出过大，已落盘] 原始 ${ref.bytes} 字节（${outcome.content.length} 字符），超过阈值 ${options.maxChars}。\n` +
        `${ref.hint}\n\n—— 以下为前 ${preview.length} 字符 ——\n${preview}`,
    }
  }
}
