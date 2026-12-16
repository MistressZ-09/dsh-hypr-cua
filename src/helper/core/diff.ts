/**
 * 行级 diff：previous/current 各按 '\n' 切行；输出行前缀 '+ '（新增侧）/ '- '（移除侧）。
 * 算法：标准 LCS 行 diff（实现自写，无依赖）；同输入必同输出（确定性）。
 *
 * showDiff 触发策略（getState 路径）：
 * 1. showDiff: true 且该 key 有上一代快照树（previousTree(key) 非 undefined）→ diffTrees(prev, cur)。
 * 2. showDiff: true 但无上一代（首次/被 invalidate 清空）→ 回退全量树（不报错）。
 * 3. showDiff 省略/false → 全量树（protocol.ts:73）。
 * 4. diff 不影响 truncated 判定（truncated 由元素预算决定，与 diff 无关）。
 */
export function diffTrees(previous: string, current: string): string {
  if (previous === '' && current === '') return ''
  if (previous === '') {
    return current
      .split('\n')
      .map((line) => `+ ${line}`)
      .join('\n')
  }
  if (current === '') {
    return previous
      .split('\n')
      .map((line) => `- ${line}`)
      .join('\n')
  }

  const a = previous.split('\n')
  const b = current.split('\n')
  const n = a.length
  const m = b.length

  // LCS 表（自底向上；确定性——无随机、无启发式）。
  const dp: number[][] = []
  for (let i = 0; i <= n; i++) dp.push(new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }

  const out: string[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push(`- ${a[i]}`)
      i++
    } else {
      out.push(`+ ${b[j]}`)
      j++
    }
  }
  while (i < n) {
    out.push(`- ${a[i]}`)
    i++
  }
  while (j < m) {
    out.push(`+ ${b[j]}`)
    j++
  }
  return out.join('\n')
}
