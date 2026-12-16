// 遮挡判定纯函数：目标窗口被哪些「窗口栈之上」的 layer surface 遮挡。
// 只做判定不做协议输出（WINDOW_OBSCURED 门控在 elementId 点击路径，坐标点击不门控）；
// layers 不可用（state.layers 为空）→ 不判定。
import type { DesktopState, Layer, WindowInfo } from './types.ts'
import { intersectionArea } from './geometry.ts'

/**
 * 位于窗口栈之上的 layer level 集合，默认 [2, 3]（layer-shell 语义；可按部署调整）。
 */
export const DEFAULT_ABOVE_WINDOW_LEVELS: readonly number[] = [2, 3]

/**
 * 相交面积阈值（px²）。architecture.md §4:123「相交面积阈值配置化，不硬编码」；
 * 默认 1（任何正面积相交即算）；点击路径按点击点再收紧。
 */
export const DEFAULT_OCCLUSION_MIN_AREA_PX = 1

export interface OcclusionHit {
  layer: Layer
  area: number
}

/**
 * 返回 target 被哪些「窗口栈之上」的 layer surface 遮挡，按 area 降序。
 * 候选 = state.layers 中 level ∈ aboveWindowLevels 且 alpha > 0（全透明不遮挡；
 * alpha 缺省视为不透明）；命中 = intersectionArea(target.bounds, layer.geometry) ≥ minAreaPx
 * （geometry.ts:85-89，边贴边面积 0 自然不命中）。state.layers 为空 → 返回 []
 * （architecture.md §4:124「layers 不可用 → 不做遮挡判定」）。
 * special workspace 窗口（workspaceId<0）不特判：几何相交照常计算，
 * onCurrentSpace 门控由点击路径处理。
 */
export function findOccludingLayers(
  state: DesktopState,
  target: WindowInfo,
  options?: { aboveWindowLevels?: readonly number[]; minAreaPx?: number },
): OcclusionHit[] {
  const aboveWindowLevels = options?.aboveWindowLevels ?? DEFAULT_ABOVE_WINDOW_LEVELS
  const minAreaPx = options?.minAreaPx ?? DEFAULT_OCCLUSION_MIN_AREA_PX
  const hits: OcclusionHit[] = []
  for (const layer of state.layers) {
    if (!aboveWindowLevels.includes(layer.level)) continue
    const alpha = layer.alpha
    if (typeof alpha === 'number' && alpha <= 0) continue
    const area = intersectionArea(target.bounds, layer.geometry)
    if (area >= minAreaPx) hits.push({ layer, area })
  }
  hits.sort((a, b) => b.area - a.area)
  return hits
}
