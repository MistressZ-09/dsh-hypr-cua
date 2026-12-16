import { providerError } from '../../core/errors.ts'
import type {
  DesktopState,
  Layer,
  Monitor,
  Point,
  RawClient,
  RawLayersByMonitor,
  RawLayerEntry,
  RawMonitor,
  RawWorkspace,
  Rect,
  WindowInfo,
  Workspace,
} from '../../core/types.ts'

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

/**
 * size 容错解析：真机（0.57.2）为 `[w, h]` 数组；兼容早期文档的 `{w, h}` 对象形状。
 * 形状异常/非有限数字 → null（该行丢弃）。
 */
function parseSize(size: unknown): { w: number; h: number } | null {
  if (Array.isArray(size) && size.length >= 2) {
    if (isFiniteNumber(size[0]) && isFiniteNumber(size[1])) {
      return { w: size[0], h: size[1] }
    }
    return null
  }
  if (size !== null && typeof size === 'object') {
    const o = size as { w?: unknown; h?: unknown }
    if (isFiniteNumber(o.w) && isFiniteNumber(o.h)) return { w: o.w, h: o.h }
  }
  return null
}

/** monitor 容错：数字索引 → String；字符串原样；其余 → ''。 */
function parseMonitorName(monitor: unknown): string {
  if (typeof monitor === 'string') return monitor
  if (isFiniteNumber(monitor)) return String(monitor)
  return ''
}

/**
 * RawClient → WindowInfo。appId = class ?? initialClass；focused = (address === activeWindowAddress)；
 * bounds = { x: at[0], y: at[1], w: size.w, h: size.h }。
 *
 * 返回 null 表示该行形状异常（at/size 异常、id/pid 非有限、appId 不可得 → 丢弃并计数，
 * 不整批失败）。多余字段（tags/visible/stableId 等）天然忽略。
 */
export function reduceClient(raw: RawClient, activeWindowAddress: string | null): WindowInfo | null {
  if (raw === null || typeof raw !== 'object') return null
  if (typeof raw.address !== 'string' || raw.address === '') return null

  const at = raw.at
  if (!Array.isArray(at) || at.length < 2 || !isFiniteNumber(at[0]) || !isFiniteNumber(at[1])) {
    return null
  }
  const size = parseSize(raw.size)
  if (size === null) return null
  if (raw.workspace === null || typeof raw.workspace !== 'object' || !isFiniteNumber(raw.workspace.id)) {
    return null
  }
  if (!isFiniteNumber(raw.pid)) return null

  // appId = class ?? initialClass；两者皆空 → 该行丢弃。
  const appId =
    typeof raw.class === 'string' && raw.class !== ''
      ? raw.class
      : typeof raw.initialClass === 'string' && raw.initialClass !== ''
        ? raw.initialClass
        : null
  if (appId === null) return null

  return {
    address: raw.address,
    appId,
    title: typeof raw.title === 'string' ? raw.title : '',
    workspaceId: raw.workspace.id,
    monitor: parseMonitorName(raw.monitor),
    bounds: { x: at[0], y: at[1], w: size.w, h: size.h } satisfies Rect,
    // 真机布尔语义字段可发 1/0 数字（fullscreen 等）——Boolean 强制转换容错。
    floating: Boolean(raw.floating),
    fullscreen: Boolean(raw.fullscreen),
    hidden: Boolean(raw.hidden),
    mapped: Boolean(raw.mapped),
    focused: activeWindowAddress !== null && raw.address === activeWindowAddress,
    pid: raw.pid,
    xwayland: Boolean(raw.xwayland),
  }
}

/** RawMonitor → Monitor（activeWorkspaceId = activeWorkspace.id）。缺失字段走默认值。 */
export function reduceMonitor(raw: RawMonitor): Monitor {
  const r = (raw ?? {}) as Partial<RawMonitor>
  return {
    name: typeof r.name === 'string' ? r.name : '',
    x: isFiniteNumber(r.x) ? r.x : 0,
    y: isFiniteNumber(r.y) ? r.y : 0,
    width: isFiniteNumber(r.width) ? r.width : 0,
    height: isFiniteNumber(r.height) ? r.height : 0,
    scale: isFiniteNumber(r.scale) ? r.scale : 1,
    focused: Boolean(r.focused),
    activeWorkspaceId:
      r.activeWorkspace !== null &&
      typeof r.activeWorkspace === 'object' &&
      isFiniteNumber(r.activeWorkspace.id)
        ? r.activeWorkspace.id
        : 0,
  }
}

/**
 * RawWorkspace[] + monitors → Workspace[]：visible = (所在 monitor 的 activeWorkspaceId === ws.id)。
 * special（id<0）且非 active → visible=false（自动满足：无 monitor 把 special id 记为 active）。
 */
export function reduceWorkspaces(
  raws: readonly RawWorkspace[],
  monitors: readonly Monitor[],
): Workspace[] {
  const activeById = new Map<string, number>()
  for (const m of monitors) activeById.set(m.name, m.activeWorkspaceId)
  const out: Workspace[] = []
  for (const raw of raws) {
    if (raw === null || typeof raw !== 'object' || !isFiniteNumber(raw.id)) continue
    const monitor = typeof raw.monitor === 'string' ? raw.monitor : ''
    out.push({
      id: raw.id,
      name: typeof raw.name === 'string' ? raw.name : '',
      monitor,
      visible: activeById.get(monitor) === raw.id,
    })
  }
  return out
}

/**
 * RawLayersByMonitor → Layer[]：level 字符串 key → Number(key)；geometry={x,y,w,h}。
 * 容错两种形状：`{ [monitor]: { levels: { [levelStr]: entries[] } } }`（真机）与
 * `{ [monitor]: { [levelStr]: entries[] } }`（早期精简）。非法 level key / 非数组 / 非对象元素跳过。
 */
export function reduceLayers(raw: RawLayersByMonitor): Layer[] {
  const out: Layer[] = []
  if (raw === null || typeof raw !== 'object') return out
  for (const monitorValue of Object.values(raw)) {
    if (monitorValue === null || typeof monitorValue !== 'object') continue
    const wrapped = monitorValue as { levels?: unknown }
    const levelsDict: unknown =
      wrapped.levels !== null && typeof wrapped.levels === 'object' ? wrapped.levels : monitorValue
    for (const [levelKey, entries] of Object.entries(levelsDict as Record<string, unknown>)) {
      const level = Number(levelKey)
      if (!Number.isFinite(level) || !Array.isArray(entries)) continue
      for (const entry of entries) {
        if (entry === null || typeof entry !== 'object') continue
        const e = entry as Partial<RawLayerEntry>
        if (
          !isFiniteNumber(e.x) ||
          !isFiniteNumber(e.y) ||
          !isFiniteNumber(e.w) ||
          !isFiniteNumber(e.h)
        ) {
          continue
        }
        out.push({
          namespace: typeof e.namespace === 'string' ? e.namespace : '',
          level,
          geometry: { x: e.x, y: e.y, w: e.w, h: e.h },
          pid: isFiniteNumber(e.pid) ? e.pid : 0,
          // alpha 透传（遮挡判定：alpha ≤ 0 不遮挡）；缺失时省略字段。
          ...(isFiniteNumber(e.alpha) ? { alpha: e.alpha } : {}),
        })
      }
    }
  }
  return out
}

/** 'x, y' 文本 → Point；格式不符（无逗号/空坐标/NaN）→ 抛 HYPRCTL_UNAVAILABLE('unparseable cursorpos')。 */
export function parseCursorpos(text: string): Point {
  if (typeof text !== 'string') {
    throw providerError('HYPRCTL_UNAVAILABLE', 'unparseable cursorpos')
  }
  const parts = text.split(',')
  if (parts.length < 2) {
    throw providerError('HYPRCTL_UNAVAILABLE', 'unparseable cursorpos')
  }
  const xText = parts[0].trim()
  const yText = parts[1].trim()
  // Number('') === 0 是 JS 怪癖——空坐标视为格式不符，不能静默当 0。
  if (xText === '' || yText === '') {
    throw providerError('HYPRCTL_UNAVAILABLE', 'unparseable cursorpos')
  }
  const x = Number(xText)
  const y = Number(yText)
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw providerError('HYPRCTL_UNAVAILABLE', 'unparseable cursorpos')
  }
  return { x, y }
}

/**
 * 总装：六路原始结果 → DesktopState（generation 入参传入）。
 * 容错要求：坏行丢弃并 console.warn 计数；
 * activewindow null/空对象 → activeWindow=null、全 focused=false；layers {} → []。
 */
export function reduceDesktopState(input: {
  generation: number
  clients: readonly RawClient[]
  monitors: readonly RawMonitor[]
  workspaces: readonly RawWorkspace[]
  activewindow: RawClient | null
  cursor: Point
  layers: RawLayersByMonitor
}): DesktopState {
  const monitors = input.monitors.map((raw) => reduceMonitor(raw))
  const workspaces = reduceWorkspaces(input.workspaces, monitors)

  const activeRaw = input.activewindow
  const activeWindowAddress =
    activeRaw !== null &&
    typeof activeRaw === 'object' &&
    typeof activeRaw.address === 'string' &&
    activeRaw.address !== ''
      ? activeRaw.address
      : null

  const windows: WindowInfo[] = []
  let dropped = 0
  for (const raw of input.clients) {
    const w = reduceClient(raw, activeWindowAddress)
    if (w !== null) windows.push(w)
    else dropped++
  }
  if (dropped > 0) {
    console.warn(`[dsh-hypr-cua] reduceDesktopState: dropped ${dropped} malformed client row(s)`)
  }

  return {
    generation: input.generation,
    monitors,
    workspaces,
    windows,
    activeWindow: activeWindowAddress,
    cursor: input.cursor,
    layers: reduceLayers(input.layers),
    focusedMonitor: monitors.find((m) => m.focused)?.name ?? '',
  }
}
