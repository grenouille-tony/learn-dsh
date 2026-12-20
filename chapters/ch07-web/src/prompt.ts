/**
 * 第 4 章 · 系统提示词：分段组装
 *
 * DSH 对应：packages/core/system-prompt/src/index.ts 的 `PromptSection` / `PromptAssembler`。
 *
 * 第 1~3 章的系统提示词是一个字符串常量。问题不在"丑"，在三个实际的麻烦：
 *   1. 想按环境（cwd、沙箱模式）变化，只能字符串拼接，拼错了没人管；
 *   2. 想知道"这次请求到底带了哪些提示词、各占多少字"，得自己数；
 *   3. 插件想加一段，只能改主程序。
 *
 * DSH 的解法是：每段提示词是一个带 `name` 与 `order` 的贡献，按 order 升序拼接，
 * 同名注册直接抛错。于是"组装"变成一个可枚举、可测试、可替换的过程。
 * 我们的实现保留了 name/order/排序/空段丢弃，省略了 `complete` 与变量插值。
 */

export interface PromptContext {
  cwd: string
  sandbox: string
  tools: readonly string[]
  /** 已加载的插件名（展示组合结果，也方便模型知道有哪些额外能力） */
  plugins?: readonly string[]
  /** 技能摘要：只有名字 + 描述，正文靠 `skill` 工具按需加载 */
  skills?: readonly { name: string; description: string }[]
}

export interface PromptSection {
  /** 唯一名字：同名注册是 bug，直接抛错（DSH 也是这么做的） */
  name: string
  /** 升序拼接；order 相同时按名字排序，保证输出稳定 */
  order: number
  /** 静态文本，或按上下文求值的函数 */
  text: string | ((ctx: PromptContext) => string)
}

export interface AssembledSection {
  name: string
  order: number
  chars: number
}

export interface Assembly {
  text: string
  sections: AssembledSection[]
}

/** 默认的四段：身份 → 环境 → 工具 → 硬规则。 */
export function defaultSections(): PromptSection[] {
  return [
    {
      name: 'identity',
      order: 0,
      text: '你是一个在本地工作目录里工作的 AI 助手。',
    },
    {
      name: 'environment',
      order: 10,
      text: (ctx) =>
        [
          `当前工作目录：${ctx.cwd}`,
          `沙箱模式：${ctx.sandbox}（workspace-write 只允许写工作目录内；read-only 不允许任何写入）`,
          `已加载插件：${ctx.plugins === undefined || ctx.plugins.length === 0 ? '（无）' : ctx.plugins.join(', ')}`,
        ].join('\n'),
    },
    {
      name: 'tools',
      order: 20,
      text: (ctx) => `可用工具：${ctx.tools.join(', ')}。`,
    },
    {
      name: 'skills',
      order: 25,
      // 技能只放摘要：几十个技能也就几百 token，正文在需要时才取。
      text: (ctx) => {
        const skills = ctx.skills ?? []
        if (skills.length === 0) return ''
        return [
          '可用技能（需要具体步骤时，用 skill 工具按名字加载完整内容）：',
          ...skills.map((skill) => `- ${skill.name}: ${skill.description}`),
        ].join('\n')
      },
    },
    {
      name: 'policy',
      order: 30,
      text: [
        '硬规则：',
        '1. 改文件之前必须先 read_file 该路径；文件不存在也先读一次（表示确认它不存在）。',
        '2. 只能使用工作目录内的路径。',
        '3. 工具错误带错误码（INVALID_ARGS / FS_NOT_OBSERVED / DENIED_BY_POLICY / APPROVAL_REQUIRED / TOOL_TIMEOUT），',
        '   按提示修正，不要重复同一个调用。',
        '4. 结果提示"已落盘"时，需要细节再读取它给出的路径。',
        '5. 如果历史里出现"更早对话的摘要"，那是真实的压缩结果，可以据此继续工作。',
        '6. 任务完成后用简洁中文说明做了什么、结论是什么。',
      ].join('\n'),
    },
  ]
}

export class PromptAssembler {
  private readonly sections: readonly PromptSection[]

  constructor(sections: readonly PromptSection[]) {
    const names = new Set<string>()
    for (const section of sections) {
      if (names.has(section.name)) throw new Error(`提示词段落重名: ${section.name}`)
      names.add(section.name)
    }
    this.sections = sections
  }

  /**
   * 组装一次。
   * 空段落会被丢弃（插件可以"这次不贡献任何内容"，而不必知道别人是否存在）。
   */
  assemble(ctx: PromptContext): Assembly {
    const resolved = this.sections
      .map((section) => ({
        name: section.name,
        order: section.order,
        text: (typeof section.text === 'function' ? section.text(ctx) : section.text).trim(),
      }))
      .filter((section) => section.text !== '')
      .sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

    return {
      text: resolved.map((section) => section.text).join('\n\n'),
      sections: resolved.map((section) => ({
        name: section.name,
        order: section.order,
        chars: section.text.length,
      })),
    }
  }
}
