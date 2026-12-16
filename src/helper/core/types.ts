/**
 * 核心类型：DesktopState 及子类型 + hyprctl 原始 JSON 类型。
 *
 * 形状依据（2026-12-16 真机 fixture 核验）：
 * - `hyprctl clients -j` 的 `size` 为 `[w, h]` 数组（非 `{h, w}` 对象）；
 * - `monitor` 为数字索引（真机 fixture 为 0），非显示器名字符串；
 * - `fullscreen` 等布尔语义字段真机可发 1/0 数字。
 * 以上以真机 fixture（test/fixtures/clients.json）为准；reduce（sources/hyprland/reduce.ts）
 * 对两种形状（数组/对象、数字/字符串 monitor、数字/布尔 flag）均容错，类型在此声明联合。
 */

/** 逻辑坐标点（Hyprland 全局屏幕坐标，多屏可为负）。 */
export interface Point {
  x: number
  y: number
}

/** 内部矩形：宽高字段用 w/h；协议 bounds 用 width/height，转换见 geometry.toProtocolBounds。 */
export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

/** 架构 §4 DesktopState。窗口类型命名 WindowInfo（避开 DOM/全局 Window 歧义）。 */
export interface DesktopState {
  /** 每次全量重查 +1；初始 0。 */
  generation: number
  monitors: Monitor[]
  /** special workspace 为负 id（架构 §4）。 */
  workspaces: Workspace[]
  windows: WindowInfo[]
  activeWindow: string | null
  cursor: Point
  /** 仅遮挡/guidance 用，不进 listWindows（架构 §4）。 */
  layers: Layer[]
  focusedMonitor: string
}

export interface Monitor {
  name: string
  x: number
  y: number
  width: number
  height: number
  scale: number
  focused: boolean
  /** 来自 monitors -j 的 activeWorkspace.id（真机 fixture 已核验存在）。 */
  activeWorkspaceId: number
}

export interface Workspace {
  id: number
  name: string
  monitor: string
  visible: boolean
}

export interface WindowInfo {
  /** Hyprland address = 协议 windowId（架构 §4）。 */
  address: string
  /** appId = class ?? initialClass（架构 §4:111）。 */
  appId: string
  title: string
  workspaceId: number
  monitor: string
  bounds: Rect
  floating: boolean
  fullscreen: boolean
  hidden: boolean
  mapped: boolean
  /** 派生：address === activeWindow（clients -j 无 per-window focused 字段）。 */
  focused: boolean
  pid: number
  xwayland: boolean
}

export interface Layer {
  namespace: string
  level: number
  geometry: Rect
  pid: number
  /** 原始 alpha（RawLayerEntry.alpha）；reduce 缺失时省略。遮挡判定用（alpha ≤ 0 不遮挡）。 */
  alpha?: number
}

/**
 * hyprctl clients -j 单条。只声明用到的字段；32 字段清单中其余字段
 * （tags/visible/stableId 等）存在但不声明——reduce 对多余字段天然容忍。
 */
export interface RawClient {
  address: string
  class: string
  initialClass?: string
  title: string
  /** `[x, y]` 数组（架构 §4:112；真机核验一致）。 */
  at: [number, number]
  /** 真机（0.57.2）为 `[w, h]` 数组；兼容早期文档的 `{w, h}` 对象形状。 */
  size: [number, number] | { w: number; h: number }
  /** 对象 `{address, id, type, name}`；只用 id/name，多余字段容忍。 */
  workspace: { id: number; name: string }
  /** 真机为数字索引；兼容显示器名字符串形状。 */
  monitor: string | number
  floating: boolean | number
  /** 真机可发 1/0 数字（fullscreen/fullscreenClient）。 */
  fullscreen: boolean | number
  hidden: boolean | number
  mapped: boolean | number
  pid: number
  xwayland: boolean | number
}

/**
 * hyprctl monitors -j 单条。真机 fixture 含大量额外字段（description/refreshRate 等），
 * 类型只声明用到的字段，其余容忍。
 */
export interface RawMonitor {
  name: string
  x: number
  y: number
  width: number
  height: number
  scale: number
  focused: boolean
  activeWorkspace: { id: number; name: string }
}

/** hyprctl workspaces -j 单条。 */
export interface RawWorkspace {
  id: number
  name: string
  monitor: string
}

/**
 * hyprctl layers -j 元素。真机核验：元素 key 为
 * address/x/y/w/h/alpha/namespace/pid（无 window/monitor/level 字段；level 编号在父级 key）。
 */
export interface RawLayerEntry {
  address: string
  x: number
  y: number
  w: number
  h: number
  alpha: number
  namespace: string
  pid: number
}

/**
 * hyprctl layers -j：monitor 名 → 层级字典。真机形状为
 * `{ [monitor]: { levels: { [levelStr]: RawLayerEntry[] } } }`；
 * 早期精简形状为 `{ [monitor]: { [levelStr]: RawLayerEntry[] } }`（无 levels 包裹）。
 * reduceLayers 对两者均容错。
 */
export type RawLayersByMonitor = Record<string, unknown>

/** hyprctl locked -j（真机已核验）。 */
export interface RawLocked {
  locked: boolean
}
