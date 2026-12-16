// M2 单测：findOccludingLayers 纯函数（m2-spec 步骤 3 验收点 ①-⑥），fixture 走 reduceLayers。
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

import {
  DEFAULT_ABOVE_WINDOW_LEVELS,
  DEFAULT_OCCLUSION_MIN_AREA_PX,
  findOccludingLayers,
} from '../../src/helper/core/occlusion.ts'
import { reduceLayers } from '../../src/helper/sources/hyprland/reduce.ts'
import type { RawLayersByMonitor } from '../../src/helper/core/types.ts'
import type { DesktopState, Layer, WindowInfo } from '../../src/helper/core/types.ts'

const FIXTURE = fileURLToPath(new URL('../fixtures/layers-overview.json', import.meta.url))

function makeWindow(bounds: { x: number; y: number; w: number; h: number }): WindowInfo {
  return {
    address: '0xwin',
    appId: 'app',
    title: 't',
    workspaceId: 1,
    monitor: 'eDP-1',
    bounds: { x: bounds.x, y: bounds.y, w: bounds.w, h: bounds.h },
    floating: false,
    fullscreen: false,
    hidden: false,
    mapped: true,
    focused: true,
    pid: 1,
    xwayland: false,
  }
}

function makeState(layers: Layer[]): DesktopState {
  return {
    generation: 1,
    monitors: [],
    workspaces: [],
    windows: [],
    activeWindow: null,
    cursor: { x: 0, y: 0 },
    layers,
    focusedMonitor: '',
  }
}

function makeLayer(overrides: Partial<Layer>): Layer {
  return { namespace: 'ns', level: 2, geometry: { x: 0, y: 0, w: 10, h: 10 }, pid: 1, ...overrides }
}

describe('findOccludingLayers', () => {
  it('常量：above levels [2,3]、minArea 1', () => {
    assert.deepEqual(DEFAULT_ABOVE_WINDOW_LEVELS, [2, 3])
    assert.equal(DEFAULT_OCCLUSION_MIN_AREA_PX, 1)
  })

  it('fixture（layers-overview.json）经 reduceLayers：wallpaper level 0 / bar level 2', async () => {
    const raw = JSON.parse(await readFile(FIXTURE, 'utf8')) as RawLayersByMonitor
    const layers = reduceLayers(raw)
    assert.equal(layers.length, 2)
    const wallpaper = layers.find((l) => l.namespace === 'quickshell:wallpaper')
    const bar = layers.find((l) => l.namespace === 'quickshell:bar')
    assert.ok(wallpaper && bar)
    assert.equal(wallpaper.level, 0)
    assert.equal(bar.level, 2)
    assert.deepEqual(bar.geometry, { x: 0, y: 2100, w: 3840, h: 60 })
    assert.equal(wallpaper.alpha, 1, 'alpha 透传（M2 types.ts 扩展）')
  })

  it('① level 2 的 bar 与窗口矩形相交 → 命中且 area 正确', async () => {
    const raw = JSON.parse(await readFile(FIXTURE, 'utf8')) as RawLayersByMonitor
    const state = makeState(reduceLayers(raw))
    // 窗口 (0,2000,100×150)：与 bar (0,2100,3840×60) 相交 = 100 宽 × 50 高（2100..2150）= 5000
    const hits = findOccludingLayers(state, makeWindow({ x: 0, y: 2000, w: 100, h: 150 }))
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.layer.namespace, 'quickshell:bar')
    assert.equal(hits[0]?.area, 5000)
  })

  it('② level 0 的 wallpaper 全覆盖 → 不命中（在窗口下）', async () => {
    const raw = JSON.parse(await readFile(FIXTURE, 'utf8')) as RawLayersByMonitor
    const state = makeState(reduceLayers(raw))
    // 窗口完全在 wallpaper (0,0,1536×864) 内，但 bar 在 y≥2100 不相交 → 0 命中
    const hits = findOccludingLayers(state, makeWindow({ x: 10, y: 10, w: 100, h: 100 }))
    assert.deepEqual(hits, [])
  })

  it('③ 边贴边（bar.y = window.y + window.h）→ 不命中（intersectionArea = 0）', () => {
    const bar = makeLayer({
      namespace: 'edge:bar',
      level: 2,
      geometry: { x: 0, y: 100, w: 100, h: 50 },
    })
    const state = makeState([bar])
    const hits = findOccludingLayers(state, makeWindow({ x: 0, y: 0, w: 100, h: 100 }))
    assert.deepEqual(hits, [])
  })

  it('④ alpha = 0 → 不命中；alpha 缺省视为不透明', () => {
    const transparent = makeLayer({ namespace: 'ghost', alpha: 0 })
    const opaque = makeLayer({ namespace: 'solid' }) // 无 alpha 字段
    const state = makeState([transparent, opaque])
    const target = makeWindow({ x: 0, y: 0, w: 10, h: 10 })
    const hits = findOccludingLayers(state, target)
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.layer.namespace, 'solid')
    assert.equal(hits[0]?.area, 100)
  })

  it('⑤ 多命中按 area 降序', () => {
    const big = makeLayer({ namespace: 'big', level: 3, geometry: { x: 0, y: 0, w: 100, h: 100 } })
    const small = makeLayer({ namespace: 'small', level: 2, geometry: { x: 0, y: 0, w: 10, h: 10 } })
    const state = makeState([small, big])
    const hits = findOccludingLayers(state, makeWindow({ x: 0, y: 0, w: 100, h: 100 }))
    assert.deepEqual(
      hits.map((h) => h.layer.namespace),
      ['big', 'small'],
    )
    assert.equal(hits[0]?.area, 10000)
    assert.equal(hits[1]?.area, 100)
  })

  it('⑥ layers 空 → []（layers 不可用 → 不判定）', () => {
    assert.deepEqual(findOccludingLayers(makeState([]), makeWindow({ x: 0, y: 0, w: 10, h: 10 })), [])
  })

  it('附加：aboveWindowLevels/minAreaPx 可覆盖；level 1 默认不算窗口之上', () => {
    const l1 = makeLayer({ namespace: 'under', level: 1, geometry: { x: 0, y: 0, w: 10, h: 10 } })
    const state = makeState([l1])
    const target = makeWindow({ x: 0, y: 0, w: 10, h: 10 })
    assert.deepEqual(findOccludingLayers(state, target), [], 'level 1 ∉ [2,3]')
    const widened = findOccludingLayers(state, target, { aboveWindowLevels: [1] })
    assert.equal(widened.length, 1)
    const strict = findOccludingLayers(state, target, { aboveWindowLevels: [1], minAreaPx: 101 })
    assert.deepEqual(strict, [], 'minAreaPx 提高后 100px² 不达标')
  })
})
