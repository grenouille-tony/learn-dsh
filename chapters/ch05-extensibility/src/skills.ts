/**
 * 第 5 章 · 技能（skills）
 *
 * DSH 对应：packages/skill（`SkillSummary` / 目录发现）、packages/skill/skill-filesystem、
 *          packages/skill/tool-skill（面向模型的 `skill` 工具）。
 *
 * 技能解决的是"能力太多，不能全塞进提示词"：
 *   - 提示词里只放**名字 + 一句话描述**（几十个技能也就几百 token）；
 *   - 模型觉得需要时，调 `skill({name})` 把**完整正文**取回来。
 * 这叫渐进披露（progressive disclosure）。DSH 的技能包就是这个形状：
 * 一个目录 + 一个带 frontmatter 的 `SKILL.md`。
 *
 * 为什么值得单独一层：技能是"知识"，不是"代码"。加一个技能不用改任何代码，
 * 只要往目录里放一个文件——这正是本章要证明的"扩展不需要改主程序"。
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { ToolDefinition } from './tools.ts'

/**
 * 技能的摘要（只有名字 + 一句话描述）。它进提示词；正文只在模型调用 `skill` 时才加载——
 * 这就是"能力很多但上下文有限"的解法（渐进披露）。
 */
export interface SkillSummary {
  name: string
  description: string
  /** SKILL.md 的绝对路径 */
  path: string
}

interface Frontmatter {
  name?: string
  description?: string
}

function parseFrontmatter(text: string): { meta: Frontmatter; body: string } {
  if (!text.startsWith('---')) return { meta: {}, body: text }
  const end = text.indexOf('\n---', 3)
  if (end === -1) return { meta: {}, body: text }
  const head = text.slice(3, end)
  const body = text.slice(end + 4).replace(/^\r?\n/, '')
  const meta: Frontmatter = {}
  for (const line of head.split(/\r?\n/)) {
    const match = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line.trim())
    if (match === null) continue
    const [, key, value] = match
    if (key === 'name') meta.name = value.replace(/^["']|["']$/g, '')
    if (key === 'description') meta.description = value.replace(/^["']|["']$/g, '')
  }
  return { meta, body }
}

/**
 * 扫描技能目录：每个子目录里找 `SKILL.md`。
 * 没有 frontmatter 的目录会被跳过（宁可少收，也不要让提示词里出现一堆无描述的条目）。
 */
export function discoverSkills(dirs: readonly string[]): SkillSummary[] {
  const skills: SkillSummary[] = []
  for (const dir of dirs) {
    if (!existsSync(dir)) continue
    for (const entry of readdirSync(dir)) {
      const candidate = join(dir, entry, 'SKILL.md')
      if (!existsSync(candidate) || !statSync(candidate).isFile()) continue
      const { meta } = parseFrontmatter(readFileSync(candidate, 'utf8'))
      if (meta.name === undefined || meta.description === undefined) continue
      skills.push({ name: meta.name, description: meta.description, path: candidate })
    }
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name))
}

/** 取完整正文（去掉 frontmatter）。 */
export function loadSkillBody(skill: SkillSummary): string {
  return parseFrontmatter(readFileSync(skill.path, 'utf8')).body.trim()
}

/** 面向模型的 `skill` 工具：按名字取回完整正文。 */
/**
 * 加载一个技能的正文。它是**知识**而不是代码：加技能只需往目录放一个 SKILL.md，
 * 不必改任何代码——这正是本章要证明的"扩展不需要改主程序"。
 */
export function createSkillTool(skills: readonly SkillSummary[]): ToolDefinition {
  return {
    name: 'skill',
    description:
      '加载一个技能的完整内容。系统提示词里只列出了技能的名字和描述，' +
      '需要具体步骤/检查清单时，用这个工具按名字取回正文。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: `技能名（可用: ${skills.map((skill) => skill.name).join(', ')}）` },
      },
      required: ['name'],
      additionalProperties: false,
    },
    async execute(args) {
      const name = String(args.name)
      const skill = skills.find((candidate) => candidate.name === name)
      if (skill === undefined) {
        const available = skills.map((candidate) => candidate.name).join(', ')
        throw new Error(`未知技能: ${name}（可用: ${available}）`)
      }
      return `# 技能：${skill.name}\n\n${loadSkillBody(skill)}`
    },
  }
}

/** 给提示词的技能摘要段落（只有名字 + 描述）。 */
export function skillsSection(skills: readonly SkillSummary[]): string {
  if (skills.length === 0) return ''
  return [
    '可用技能（需要时用 skill 工具加载完整内容）：',
    ...skills.map((skill) => `- ${skill.name}: ${skill.description}`),
  ].join('\n')
}
