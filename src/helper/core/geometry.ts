import { providerError } from './errors.ts'
import type { Monitor, Point, Rect } from './types.ts'

/** 架构 §6.2:269「定点 EXTENT=65535」。 */
export const VIRTUAL_POINTER_EXTENT = 65535

/**
 * 所有显示器逻辑盒并集（含负原点/空隙，架构 §6.2:268-269）。
 * x=min(x), y=min(y), w=max(x+width)-min(x), h=max(y+height)-min(y)。
 * monitors 为空 → 抛 CuaProviderError('INVALID_CONFIG', 'no monitors')。
 */
export function unionBox(monitors: readonly Monitor[]): Rect {
  if (monitors.length === 0) throw providerError('INVALID_CONFIG', 'no monitors')
  let minX = Infinity
  let minY = Infinity
  let maxRight = -Infinity
  let maxBottom = -Infinity
  for (const m of monitors) {
    minX = Math.min(minX, m.x)
    minY = Math.min(minY, m.y)
    maxRight = Math.max(maxRight, m.x + m.width)
    maxBottom = Math.max(maxBottom, m.y + m.height)
  }
  return { x: minX, y: minY, w: maxRight - minX, h: maxBottom - minY }
}

/** 窗口内坐标 → 全局：加注入时刻的当前窗口原点（架构 §6.2:266-267；纯加法，原点可为负）。 */
export function windowToGlobal(local: Point, origin: Point): Point {
  return { x: local.x + origin.x, y: local.y + origin.y }
}

/** 全局像素 → 像素中心：Math.floor(px) + 0.5（架构 §6.2:269、:275）。 */
export function pixelCenter(px: number): number {
  return Math.floor(px) + 0.5
}

/**
 * 归一化到并集盒：nx = (x − box.x) / box.w（架构 §6.2:269 原式）。
 * box.w/h ≤ 0 → 抛 INVALID_CONFIG（防除零）。
 */
export function normalizeToBox(p: Point, box: Rect): Point {
  if (box.w <= 0 || box.h <= 0) {
    throw providerError('INVALID_CONFIG', `normalizeToBox: degenerate box (w=${box.w}, h=${box.h})`)
  }
  return { x: (p.x - box.x) / box.w, y: (p.y - box.y) / box.h }
}

/** 归一化值 → 定点 extent：Math.round(n * extent)，extent 默认 VIRTUAL_POINTER_EXTENT。越界不 clamp（clamp 属注入层）。 */
export function toExtent(n: number, extent: number = VIRTUAL_POINTER_EXTENT): number {
  return Math.round(n * extent)
}

/**
 * 完整注入换算：
 * 窗口内点 → 全局（+origin）→ 像素中心 → 归一化 → round(n×extent)。
 */
export function localToExtent(
  local: Point,
  origin: Point,
  box: Rect,
  extent: number = VIRTUAL_POINTER_EXTENT,
): { nx: number; ny: number; ex: number; ey: number } {
  const global = windowToGlobal(local, origin)
  const centered = { x: pixelCenter(global.x), y: pixelCenter(global.y) }
  const normalized = normalizeToBox(centered, box)
  return {
    nx: normalized.x,
    ny: normalized.y,
    ex: toExtent(normalized.x, extent),
    ey: toExtent(normalized.y, extent),
  }
}

/** 矩形交；不相交（含边贴边，交叠面积为 0）返回 null。 */
export function intersectRects(a: Rect, b: Rect): Rect | null {
  const x1 = Math.max(a.x, b.x)
  const y1 = Math.max(a.y, b.y)
  const x2 = Math.min(a.x + a.w, b.x + b.w)
  const y2 = Math.min(a.y + a.h, b.y + b.h)
  if (x2 <= x1 || y2 <= y1) return null
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 }
}

/** 交叠面积（不相交 0）；遮挡阈值比较用（架构 §4:123-124）。 */
export function intersectionArea(a: Rect, b: Rect): number {
  const overlap = intersectRects(a, b)
  if (overlap === null) return 0
  return overlap.w * overlap.h
}

/** 点包含（闭区间边界：矩形四角算在内）。 */
export function pointInRect(p: Point, r: Rect): boolean {
  return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h
}

/** 内部 Rect → 协议 bounds（protocol.ts:31-33：{x,y,width,height}）。 */
export function toProtocolBounds(r: Rect): { x: number; y: number; width: number; height: number } {
  return { x: r.x, y: r.y, width: r.w, height: r.h }
}
