/**
 * 第 6 章 · 有界并发
 *
 * DSH 对应：packages/core/tools/src/batch.ts 的"并行池 + 独占屏障"调度。
 *
 * 工具不是都能并发的：两个 `read_file` 可以同时跑；两个 `write_file` 同时跑会互相覆盖。
 * DSH 的规则是"**只有明确声明并发安全（`isConcurrencySafe(...) === true`）的调用才进并行组**"，
 * 未知/未声明一律独占——宁慢不乱。
 *
 * 本章把它简化成"分组屏障"：
 *   连续的并行安全调用 → 一组，组内最多 limit 个同时跑；
 *   独占调用 → 自成一组，前后都等干净。
 * 好处是结果顺序天然等于调用顺序（日志不必回溯重排）。
 */

/**
 * 把一批调用切成"顺序执行的分组"。
 * @param safe - 每个调用是否并发安全（长度与调用数一致）
 * @param limit - 单个并行组的上限
 */
export function planGroups(safe: readonly boolean[], limit: number): number[][] {
  const groups: number[][] = []
  let index = 0
  while (index < safe.length) {
    if (safe[index] !== true) {
      groups.push([index])
      index += 1
      continue
    }
    const group: number[] = []
    while (index < safe.length && safe[index] === true && group.length < limit) {
      group.push(index)
      index += 1
    }
    groups.push(group)
  }
  return groups
}

/**
 * 按分组执行：组与组之间串行，组内并发。
 * 返回数组与输入索引一一对应（**结果顺序永远等于调用顺序**）。
 */
export async function runGroups<T>(
  groups: readonly (readonly number[])[],
  total: number,
  run: (index: number) => Promise<T>,
): Promise<T[]> {
  const results = new Array<T>(total)
  for (const group of groups) {
    const settled = await Promise.all(
      group.map(async (index) => ({ index, value: await run(index) })),
    )
    for (const item of settled) results[item.index] = item.value
  }
  return results
}
