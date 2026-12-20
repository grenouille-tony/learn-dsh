/**
 * 第 3 章 · 参数校验
 *
 * DSH 对应：packages/core/tools/src/schema.ts 的 `validateArgs`（错误码 `INVALID_ARGS`）
 *
 * 模型给的工具参数是**不可信输入**：可能是字符串而不是对象、缺字段、多字段、类型不对。
 * 这一层必须在工具真正动手之前拦住它，并且把"哪里不对"说清楚——模型据此才能改对。
 *
 * 本章只实现用得到的 JSON Schema 子集（object / string / number / integer / boolean / array /
 * enum / required / additionalProperties）。DSH 的实现要完整得多（见上面的 schema.ts）。
 */

export type JsonSchema = Record<string, unknown>

function typeOf(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/**
 * 校验参数，返回违规说明（空数组表示通过）。
 * @param spec - 工具声明的 parameters（JSON Schema 片段）
 * @param args - 模型给出的参数
 */
/**
 * 模型参数是**不可信输入**，必须在工具体动手之前拦住。
 * 返回违规说明（空数组=通过）而不是抛异常：调用方要把它变成一条"可修正"的错误结果，
 * 让模型看到"哪个字段错了"，而不是让循环崩掉。
 */
export function validateArgs(spec: JsonSchema, args: unknown): string[] {
  const violations: string[] = []
  validateValue(spec, args, '', violations)
  return violations
}

function validateValue(spec: JsonSchema, value: unknown, path: string, violations: string[]): void {
  const label = path === '' ? 'args' : path

  if (Array.isArray(spec.enum) && !spec.enum.some((allowed) => allowed === value)) {
    violations.push(`${label} must be one of ${spec.enum.map((v) => JSON.stringify(v)).join(', ')}`)
    return
  }

  const expected = spec.type
  if (typeof expected === 'string' && !matchesType(expected, value)) {
    violations.push(`${label} must be ${expected}, got ${typeOf(value)}`)
    return
  }

  if (expected === 'object' && typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    const properties = (spec.properties ?? {}) as Record<string, JsonSchema>
    const required = (spec.required ?? []) as string[]
    for (const key of required) {
      if (!(key in record)) violations.push(`${joinPath(path, key)} is required`)
    }
    for (const [key, child] of Object.entries(record)) {
      const childSpec = properties[key]
      if (childSpec === undefined) {
        if (spec.additionalProperties === false) {
          violations.push(`${joinPath(path, key)} is not allowed`)
        }
        continue
      }
      validateValue(childSpec, child, joinPath(path, key), violations)
    }
  }

  if (expected === 'array' && Array.isArray(value) && typeof spec.items === 'object' && spec.items !== null) {
    value.forEach((item, index) => {
      validateValue(spec.items as JsonSchema, item, `${label}[${index}]`, violations)
    })
  }
}

function matchesType(expected: string, value: unknown): boolean {
  switch (expected) {
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value)
    case 'array':
      return Array.isArray(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'string':
      return typeof value === 'string'
    case 'boolean':
      return typeof value === 'boolean'
    case 'null':
      return value === null
    default:
      // 未知类型不做判断：宁可放过，也不要因为 schema 写错把正常调用全拒了。
      return true
  }
}

function joinPath(prefix: string, key: string): string {
  return prefix === '' ? key : `${prefix}.${key}`
}
