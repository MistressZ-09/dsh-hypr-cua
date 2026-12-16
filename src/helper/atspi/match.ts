// 窗口 ↔ AT-SPI 映射：Hyprland 窗口 → AT-SPI app/frame。
// 算法按序、先命中先停：pid → class → title → frame 匹配（title 精确 → normEq → single）。
// 失败路径全部收敛为 null（调用方走合成树回退），不抛错、不阻断其他窗口。
// framesByApp 由调用方（dispatch）对候选 app 各调一次 listFrames 填充，一次 getState 内去重。
import type { AtspiApp, AtspiFrame } from './client.ts'

/** 单窗口匹配结果；null = 无命中（合成回退）。 */
export interface WindowFrameMatch {
  /** AT-SPI app 名（readTree/listFrames 的 app 参数）。 */
  app: string
  /** app 子节点中的 frame 序号（listFrames 的 index）。 */
  frame: number
  frameTitle: string
  score: 'pid' | 'class' | 'title' | 'single'
}

/** matchWindows 的窗口输入（WindowInfo 的可匹配子集；pid 可选——types.ts 实况有 pid）。 */
export interface WindowInput {
  address: string
  title: string
  appId: string
  pid?: number
}

/** 归一化比较：trim + 小写 + 连续空白折叠（覆盖 'Firefox' vs 'firefox' 形态）。 */
export function normEq(a: string, b: string): boolean {
  const norm = (s: string): string => s.trim().toLowerCase().replace(/\s+/g, ' ')
  return norm(a) === norm(b)
}

/** 候选 app 集（按 tier）：pid 命中 → class 命中 → title 命中；先命中先停。 */
function candidateApps(
  win: WindowInput,
  apps: ReadonlyArray<AtspiApp>,
): { apps: AtspiApp[]; score: 'pid' | 'class' | 'title' } | null {
  if (typeof win.pid === 'number' && win.pid > 0) {
    const byPid = apps.filter((app) => app.pid > 0 && app.pid === win.pid)
    if (byPid.length > 0) return { apps: byPid, score: 'pid' }
  }
  const byClass = apps.filter((app) => normEq(app.name, win.appId))
  if (byClass.length > 0) return { apps: byClass, score: 'class' }
  const byTitle = apps.filter((app) => normEq(app.name, win.title))
  if (byTitle.length > 0) return { apps: byTitle, score: 'title' }
  return null
}

/**
 * 候选 app 的 frames 合并去重（按 title+role，「同名多 app 合并」）：
 * 保留每个 (title, role) 的首个出现（apps 数组顺序），记录来源 app（app 名大小写可能不同，
 * readTree 需要精确 app 名）。framesByApp 缺失的 app 视为空列表。
 */
function mergedFrames(
  candidates: ReadonlyArray<AtspiApp>,
  framesByApp: ReadonlyMap<string, AtspiFrame[]>,
): Array<{ app: string; frame: AtspiFrame }> {
  const seen = new Set<string>()
  const out: Array<{ app: string; frame: AtspiFrame }> = []
  for (const app of candidates) {
    const frames = framesByApp.get(app.name) ?? []
    for (const frame of frames) {
      const key = `${frame.title}\u0000${frame.role}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ app: app.name, frame })
    }
  }
  return out
}

/**
 * 批量匹配：窗口按 address 升序处理（「同分按 address 升序稳定」——先处理的窗口
 * 先占用 frame，全局 claim 表跨窗口生效）。返回 address → match|null（全量键，含 null）。
 *
 * frame 匹配（候选集内）：
 * a) title 精确（大小写敏感）未占用 frame；
 * b) normEq(title) 未占用 frame；
 * c) 候选 frames 合并去重后恰好 1 个且未占用 → score:'single'。
 * 不做位置兜底（多 frame 且 title 全不匹配/全被占用 → null，宁可合成回退也不猜）。
 */
export function matchWindows(
  windows: ReadonlyArray<WindowInput>,
  apps: ReadonlyArray<AtspiApp>,
  framesByApp: ReadonlyMap<string, AtspiFrame[]>,
): Map<string, WindowFrameMatch | null> {
  const result = new Map<string, WindowFrameMatch | null>()
  const ordered = [...windows].sort((a, b) => a.address.localeCompare(b.address))
  /** 全局 claim 表：`app#index`（frame 已被更早窗口占用）。 */
  const claimed = new Set<string>()

  for (const win of ordered) {
    const tier = candidateApps(win, apps)
    if (tier === null) {
      result.set(win.address, null)
      continue
    }
    const frames = mergedFrames(tier.apps, framesByApp)
    if (frames.length === 0) {
      // Firefox 型：子节点=0 / frames 空 → 合成回退。
      result.set(win.address, null)
      continue
    }
    const unclaimed = frames.filter((entry) => !claimed.has(`${entry.app}#${entry.frame.index}`))
    if (unclaimed.length === 0) {
      result.set(win.address, null)
      continue
    }
    // a) title 精确（大小写敏感）。
    const exact = unclaimed.find((entry) => entry.frame.title === win.title)
    // b) normEq(title)。
    const fuzzy = unclaimed.find((entry) => normEq(entry.frame.title, win.title))
    const hit =
      exact ??
      fuzzy ??
      // c) 候选恰好 1 个 frame 且未占用。
      (unclaimed.length === 1 ? unclaimed[0] : undefined)
    if (hit === undefined) {
      result.set(win.address, null)
      continue
    }
    claimed.add(`${hit.app}#${hit.frame.index}`)
    // a/b 命中 → tier 分（pid/class/title）；c 兜底命中 → 'single'。
    const score = hit === exact || hit === fuzzy ? tier.score : 'single'
    result.set(win.address, {
      app: hit.app,
      frame: hit.frame.index,
      frameTitle: hit.frame.title,
      score,
    })
  }
  return result
}
