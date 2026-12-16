import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  VIRTUAL_POINTER_EXTENT,
  intersectionArea,
  intersectRects,
  localToExtent,
  normalizeToBox,
  pixelCenter,
  pointInRect,
  toExtent,
  toProtocolBounds,
  unionBox,
  windowToGlobal,
} from '../../src/helper/core/geometry.ts'
import { CuaProviderError } from '../../src/helper/core/errors.ts'
import { computeTruncated } from '../../src/helper/core/snapshot.ts'
import type { Monitor, Rect } from '../../src/helper/core/types.ts'

function monitor(partial: Partial<Monitor> & { name: string }): Monitor {
  return {
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
    scale: 1,
    focused: false,
    activeWorkspaceId: 0,
    ...partial,
  }
}

describe('unionBox (架构 §6.2:268-269)', () => {
  it('single monitor → that box', () => {
    assert.deepEqual(unionBox([monitor({ name: 'eDP-1', width: 3840, height: 2160 })]), {
      x: 0,
      y: 0,
      w: 3840,
      h: 2160,
    })
  })

  it('negative origin: {-1920,0,1920,1080} ∪ {0,0,1920,1080} → {x:-1920,y:0,w:3840,h:1080}', () => {
    assert.deepEqual(
      unionBox([
        monitor({ name: 'DP-1', x: -1920, width: 1920, height: 1080 }),
        monitor({ name: 'eDP-1', x: 0, width: 1920, height: 1080 }),
      ]),
      { x: -1920, y: 0, w: 3840, h: 1080 },
    )
  })

  it('gap between monitors is included in the union width', () => {
    // {0,0,100,100} and {400,0,100,100}: right edge 500, minX 0 → w 500? spec case says w=3000:
    const box = unionBox([
      monitor({ name: 'a', x: 0, width: 100, height: 100 }),
      monitor({ name: 'b', x: 3000, width: 100, height: 100 }),
    ])
    assert.deepEqual(box, { x: 0, y: 0, w: 3100, h: 100 })
    // spec's literal case: monitors spanning a gap such that union w = 3000.
    const box2 = unionBox([
      monitor({ name: 'a', x: 0, width: 1000, height: 1000 }),
      monitor({ name: 'b', x: 2000, width: 1000, height: 1000 }),
    ])
    assert.equal(box2.w, 3000)
  })

  it('empty → INVALID_CONFIG', () => {
    assert.throws(
      () => unionBox([]),
      (err: unknown) => {
        assert.ok(err instanceof CuaProviderError)
        assert.equal(err.code, 'INVALID_CONFIG')
        return true
      },
    )
  })
})

describe('pixelCenter / toExtent (定点)', () => {
  it('pixelCenter: floor(px) + 0.5', () => {
    assert.equal(VIRTUAL_POINTER_EXTENT, 65535)
    assert.equal(pixelCenter(1111), 1111.5)
    assert.equal(pixelCenter(1111.9), 1111.5)
    assert.equal(pixelCenter(-0.5), -0.5) // floor(-0.5) = -1 → -0.5
    assert.equal(pixelCenter(0), 0.5)
  })

  it('toExtent: round(n × extent); no clamp', () => {
    assert.equal(toExtent(0), 0)
    assert.equal(toExtent(1), 65535)
    assert.equal(toExtent(0.5), 32768) // 32767.5 rounds to 32768
    assert.equal(toExtent(1.5), 98303) // out-of-range NOT clamped here (clamp is M3)
    // JS Math.round ties toward +∞: round(-32767.5) = -32767.
    assert.equal(toExtent(-0.5), -32767)
    assert.equal(toExtent(0.5, 1000), 500)
  })
})

describe('normalizeToBox / windowToGlobal / localToExtent', () => {
  const box: Rect = { x: -1920, y: 0, w: 3840, h: 1080 }

  it('windowToGlobal is additive (origin may be negative)', () => {
    assert.deepEqual(windowToGlobal({ x: 10, y: 20 }, { x: -1920, y: 0 }), { x: -1910, y: 20 })
    assert.deepEqual(windowToGlobal({ x: 1, y: 1 }, { x: 0, y: 0 }), { x: 1, y: 1 })
  })

  it('normalizeToBox: box.x → 0, box.x + box.w → 1', () => {
    assert.deepEqual(normalizeToBox({ x: -1920, y: 0 }, box), { x: 0, y: 0 })
    assert.deepEqual(normalizeToBox({ x: -1920 + 3840, y: 1080 }, box), { x: 1, y: 1 })
  })

  it('normalizeToBox: degenerate box → INVALID_CONFIG', () => {
    assert.throws(
      () => normalizeToBox({ x: 0, y: 0 }, { x: 0, y: 0, w: 0, h: 100 }),
      (err: unknown) => {
        assert.ok(err instanceof CuaProviderError)
        assert.equal(err.code, 'INVALID_CONFIG')
        return true
      },
    )
    assert.throws(() => normalizeToBox({ x: 0, y: 0 }, { x: 0, y: 0, w: 10, h: -1 }), CuaProviderError)
  })

  it('localToExtent full chain: origin(-1920,0), local(100,100), box(-1920,0,3840,1080)', () => {
    const r = localToExtent({ x: 100, y: 100 }, { x: -1920, y: 0 }, box)
    // global = (-1820, 100) → pixelCenter (-1819.5, 100.5)
    assert.ok(Math.abs(r.nx - 100.5 / 3840) < 1e-12, `nx=${r.nx}`)
    assert.ok(Math.abs(r.ny - 100.5 / 1080) < 1e-12, `ny=${r.ny}`)
    assert.equal(r.ex, 1715) // round(100.5/3840 × 65535) = round(1715.14…)
    assert.equal(r.ey, 6098) // round(100.5/1080 × 65535) = round(6098.02…)
  })
})

describe('intersectRects / intersectionArea / pointInRect / toProtocolBounds', () => {
  it('edge-touching rectangles do not intersect (zero-area overlap → null)', () => {
    const a: Rect = { x: 0, y: 0, w: 10, h: 10 }
    const b: Rect = { x: 10, y: 0, w: 10, h: 10 }
    assert.equal(intersectRects(a, b), null)
    assert.equal(intersectionArea(a, b), 0)
    assert.equal(intersectRects(b, a), null)
  })

  it('containment → inner rect', () => {
    const outer: Rect = { x: 0, y: 0, w: 100, h: 100 }
    const inner: Rect = { x: 10, y: 20, w: 30, h: 40 }
    assert.deepEqual(intersectRects(outer, inner), inner)
    assert.equal(intersectionArea(outer, inner), 30 * 40)
  })

  it('partial overlap area', () => {
    const a: Rect = { x: 0, y: 0, w: 10, h: 10 }
    const b: Rect = { x: 5, y: 5, w: 10, h: 10 }
    assert.deepEqual(intersectRects(a, b), { x: 5, y: 5, w: 5, h: 5 })
    assert.equal(intersectionArea(a, b), 25)
  })

  it('pointInRect is closed: all four corners count', () => {
    const r: Rect = { x: 0, y: 0, w: 10, h: 10 }
    assert.ok(pointInRect({ x: 0, y: 0 }, r))
    assert.ok(pointInRect({ x: 10, y: 0 }, r))
    assert.ok(pointInRect({ x: 0, y: 10 }, r))
    assert.ok(pointInRect({ x: 10, y: 10 }, r))
    assert.ok(!pointInRect({ x: 10.1, y: 5 }, r))
    assert.ok(!pointInRect({ x: -0.1, y: 5 }, r))
  })

  it('toProtocolBounds maps {x,y,w,h} → {x,y,width,height}', () => {
    assert.deepEqual(toProtocolBounds({ x: 5, y: 6, w: 7, h: 8 }), {
      x: 5,
      y: 6,
      width: 7,
      height: 8,
    })
  })
})

describe('computeTruncated placement (spec §1 vs appendix)', () => {
  it('lives in snapshot.ts and follows the visits>max rule', () => {
    // spec §4 geometry.test.ts lists computeTruncated cases; implementation exports it
    // from snapshot.ts (appendix export list). Same behaviour either way.
    assert.equal(computeTruncated(801, 800), true)
    assert.equal(computeTruncated(800, 800), false)
  })
})