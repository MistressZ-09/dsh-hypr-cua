import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

import {
  parseCursorpos,
  reduceClient,
  reduceDesktopState,
  reduceLayers,
  reduceMonitor,
  reduceWorkspaces,
} from '../../src/helper/sources/hyprland/reduce.ts'
import { CuaProviderError } from '../../src/helper/core/errors.ts'
import type {
  RawClient,
  RawLayersByMonitor,
  RawMonitor,
  RawWorkspace,
} from '../../src/helper/core/types.ts'

function fixtureJson<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8')) as T
}

/** Silence console.warn for the duration of fn (dropped-row counter must not pollute test output). */
async function quietWarn(fn: () => void): Promise<string[]> {
  const original = console.warn
  const calls: string[] = []
  console.warn = (...args: unknown[]) => {
    calls.push(args.map(String).join(' '))
  }
  try {
    fn()
  } finally {
    console.warn = original
  }
  return calls
}

const clients = fixtureJson<RawClient[]>('clients-simplified.json')
const monitorsRaw = fixtureJson<RawMonitor[]>('monitors-simplified.json')
const workspacesRaw = fixtureJson<RawWorkspace[]>('workspaces.json')
const layersRaw = fixtureJson<RawLayersByMonitor>('layers-overview.json')
const activewindow = fixtureJson<RawClient>('activewindow.json')

describe('reduceDesktopState: full assembly on simplified fixtures (出口标准 ①)', () => {
  it('3 windows, activeWindow 0xabc1230, focus flags, appIds, bounds, generation 7', () => {
    const state = reduceDesktopState({
      generation: 7,
      clients,
      monitors: monitorsRaw,
      workspaces: workspacesRaw,
      activewindow,
      cursor: { x: 1111, y: 543 },
      layers: layersRaw,
    })
    assert.equal(state.generation, 7)
    assert.equal(state.windows.length, 3)
    assert.equal(state.activeWindow, '0xabc1230')
    assert.deepEqual(state.cursor, { x: 1111, y: 543 })
    assert.equal(state.focusedMonitor, 'eDP-1')

    const [firefox, steam, kitty] = state.windows
    // window 1: firefox — focused (address matches activewindow)
    assert.equal(firefox.appId, 'firefox')
    assert.equal(firefox.focused, true)
    assert.deepEqual(firefox.bounds, { x: 100, y: 200, w: 1280, h: 720 })
    assert.equal(firefox.monitor, 'eDP-1')
    assert.equal(firefox.workspaceId, 1)
    // window 2: steam on special workspace — hidden/unmapped/xwayland, negative-origin bounds
    assert.equal(steam.appId, 'Steam')
    assert.equal(steam.focused, false)
    assert.equal(steam.workspaceId, -9)
    assert.equal(steam.hidden, true)
    assert.equal(steam.mapped, false)
    assert.equal(steam.xwayland, true)
    assert.equal(steam.floating, true)
    assert.deepEqual(steam.bounds, { x: -1920, y: 50, w: 800, h: 600 })
    // window 3: kitty — no initialClass, appId falls back to class
    assert.equal(kitty.appId, 'kitty')
    assert.equal(kitty.focused, false)
    assert.deepEqual(kitty.bounds, { x: 0, y: 0, w: 640, h: 480 })
  })

  it('monitors reduce: activeWorkspaceId 1, scale 2.5, focused true', () => {
    const state = reduceDesktopState({
      generation: 1,
      clients: [],
      monitors: monitorsRaw,
      workspaces: [],
      activewindow: null,
      cursor: { x: 0, y: 0 },
      layers: {},
    })
    assert.equal(state.monitors.length, 1)
    const [m] = state.monitors
    assert.equal(m.name, 'eDP-1')
    assert.equal(m.x, 0)
    assert.equal(m.y, 0)
    assert.equal(m.width, 3840)
    assert.equal(m.height, 2160)
    assert.equal(m.scale, 2.5)
    assert.equal(m.focused, true)
    assert.equal(m.activeWorkspaceId, 1)
  })

  it('workspaces reduce: ws 1 visible, ws 2 not, special -9 not', () => {
    const state = reduceDesktopState({
      generation: 1,
      clients: [],
      monitors: monitorsRaw,
      workspaces: workspacesRaw,
      activewindow: null,
      cursor: { x: 0, y: 0 },
      layers: {},
    })
    const byId = new Map(state.workspaces.map((w) => [w.id, w]))
    assert.equal(byId.get(1)?.visible, true)
    assert.equal(byId.get(2)?.visible, false)
    assert.equal(byId.get(-9)?.visible, false, 'special workspace is never visible')
    assert.equal(byId.get(-9)?.name, 'steam')
  })

  it('layers reduce: 2 entries at levels 0 and 2', () => {
    const layers = reduceLayers(layersRaw)
    assert.equal(layers.length, 2)
    const byLevel = new Map(layers.map((l) => [l.level, l]))
    const wallpaper = byLevel.get(0)
    const bar = byLevel.get(2)
    assert.ok(wallpaper && bar)
    assert.equal(wallpaper.namespace, 'quickshell:wallpaper')
    assert.deepEqual(wallpaper.geometry, { x: 0, y: 0, w: 1536, h: 864 })
    assert.equal(wallpaper.pid, 1320)
    assert.equal(bar.namespace, 'quickshell:bar')
    assert.deepEqual(bar.geometry, { x: 0, y: 2100, w: 3840, h: 60 })
    assert.equal(bar.pid, 1320)
  })

  it('activewindow null → activeWindow null, all unfocused', () => {
    const state = reduceDesktopState({
      generation: 1,
      clients,
      monitors: monitorsRaw,
      workspaces: [],
      activewindow: null,
      cursor: { x: 0, y: 0 },
      layers: {},
    })
    assert.equal(state.activeWindow, null)
    assert.ok(state.windows.every((w) => !w.focused))
  })

  it('empty clients + empty layers → [] with no warnings', async () => {
    const warns = await quietWarn(() => {
      const state = reduceDesktopState({
        generation: 1,
        clients: [],
        monitors: [],
        workspaces: [],
        activewindow: null,
        cursor: { x: 0, y: 0 },
        layers: {},
      })
      assert.deepEqual(state.windows, [])
      assert.deepEqual(state.layers, [])
      assert.equal(state.focusedMonitor, '')
    })
    assert.deepEqual(warns, [])
  })
})

describe('reduceClient: row-level tolerance (规则 §3.2)', () => {
  it('⑥ bad rows dropped, good row survives; drop counter warns once', async () => {
    const good = clients[0]
    const badAt = { ...good, address: '0xbad1', at: 'not-an-array' } as unknown as RawClient
    const badSize = { ...good, address: '0xbad2', size: { w: 'x', h: 1 } } as unknown as RawClient
    const badNaN = { ...good, address: '0xbad3', at: [Number.NaN, 0] } as unknown as RawClient
    assert.equal(reduceClient(badAt, null), null)
    assert.equal(reduceClient(badSize, null), null)
    assert.equal(reduceClient(badNaN, null), null)
    assert.ok(reduceClient(good, '0xabc1230') !== null)

    const warns = await quietWarn(() => {
      const state = reduceDesktopState({
        generation: 1,
        clients: [badAt, badSize, badNaN, good],
        monitors: monitorsRaw,
        workspaces: [],
        activewindow: activewindow,
        cursor: { x: 0, y: 0 },
        layers: {},
      })
      assert.equal(state.windows.length, 1, 'only the good row survives')
    })
    assert.equal(warns.length, 1)
    assert.ok(warns[0].includes('dropped 3'), `warn text: ${warns[0]}`)
  })

  it('appId precedence: class wins over initialClass; both empty → dropped', () => {
    const base = clients[2] // kitty: no initialClass
    const withBoth = { ...base, class: 'firefox', initialClass: 'steam' }
    assert.equal(reduceClient(withBoth, null)?.appId, 'firefox')
    const noInitial = { ...base, class: '', initialClass: 'fallback' }
    assert.equal(reduceClient(noInitial, null)?.appId, 'fallback')
    const neither = { ...base, class: '', initialClass: '' }
    assert.equal(reduceClient(neither, null), null)
  })

  it('monitor number coerced to string (real machine sends 0)', () => {
    const numericMonitor = { ...clients[0], monitor: 0 } as unknown as RawClient
    assert.equal(reduceClient(numericMonitor, null)?.monitor, '0')
  })

  it('numeric fullscreen flag coerced to boolean (real machine sends 1/0)', () => {
    const fs1 = { ...clients[0], fullscreen: 1 }
    const fs0 = { ...clients[0], fullscreen: 0 }
    assert.equal(reduceClient(fs1, null)?.fullscreen, true)
    assert.equal(reduceClient(fs0, null)?.fullscreen, false)
  })
})

describe('reduceMonitor / reduceWorkspaces units', () => {
  it('reduceMonitor defaults on missing fields', () => {
    const m = reduceMonitor({} as RawMonitor)
    assert.deepEqual(m, {
      name: '',
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      scale: 1,
      focused: false,
      activeWorkspaceId: 0,
    })
  })

  it('reduceWorkspaces visibility follows monitor.activeWorkspaceId', () => {
    const monitors = monitorsRaw.map(reduceMonitor)
    const ws = reduceWorkspaces(workspacesRaw, monitors)
    assert.equal(ws.length, 3)
    assert.equal(ws.find((w) => w.id === 1)?.visible, true)
    assert.equal(ws.find((w) => w.id === 2)?.visible, false)
    assert.equal(ws.find((w) => w.id === -9)?.visible, false)
  })
})

describe('parseCursorpos', () => {
  it('⑤ "1111, 543" → { x: 1111, y: 543 }; whitespace tolerated', () => {
    assert.deepEqual(parseCursorpos('1111, 543'), { x: 1111, y: 543 })
    assert.deepEqual(parseCursorpos(' 12 , 34 '), { x: 12, y: 34 })
    assert.deepEqual(parseCursorpos('-5,-7'), { x: -5, y: -7 })
  })

  it('missing comma / NaN → HYPRCTL_UNAVAILABLE "unparseable cursorpos"', () => {
    for (const bad of ['no-comma', 'abc, def', '12,', ',34']) {
      assert.throws(
        () => parseCursorpos(bad),
        (err: unknown) => {
          assert.ok(err instanceof CuaProviderError)
          assert.equal(err.code, 'HYPRCTL_UNAVAILABLE')
          assert.equal(err.message, 'unparseable cursorpos')
          return true
        },
        `expected throw for ${JSON.stringify(bad)}`,
      )
    }
  })
})

describe('reduceLayers: shape tolerance', () => {
  it('accepts the direct-dict shape (no levels wrapper)', () => {
    const direct: RawLayersByMonitor = {
      'eDP-1': {
        '0': [{ address: '0xa', x: 1, y: 2, w: 3, h: 4, namespace: 'ns', pid: 7 }],
      },
    }
    const layers = reduceLayers(direct)
    assert.equal(layers.length, 1)
    assert.equal(layers[0].level, 0)
    assert.equal(layers[0].namespace, 'ns')
    assert.deepEqual(layers[0].geometry, { x: 1, y: 2, w: 3, h: 4 })
  })

  it('skips non-finite levels, non-array entries, malformed entries', () => {
    const messy: RawLayersByMonitor = {
      m: {
        levels: {
          notanumber: [{ x: 0, y: 0, w: 1, h: 1 }],
          '1': 'not-an-array',
          '2': [null, { x: 0, y: 0, w: 1 }, { x: 0, y: 0, w: 2, h: 2, namespace: 'ok', pid: 1 }],
        },
      },
    }
    const layers = reduceLayers(messy)
    assert.equal(layers.length, 1)
    assert.equal(layers[0].namespace, 'ok')
  })
})

describe('real M0 fixtures (clients.json / monitors.json, Hyprland 0.57.2)', () => {
  it('5 windows reduce: array size, numeric monitor, numeric fullscreen flags', () => {
    const realClients = fixtureJson<RawClient[]>('clients.json')
    const realMonitors = fixtureJson<RawMonitor[]>('monitors.json')
    const state = reduceDesktopState({
      generation: 1,
      clients: realClients,
      monitors: realMonitors,
      workspaces: [],
      activewindow: null,
      cursor: { x: 0, y: 0 },
      layers: {},
    })
    assert.equal(state.windows.length, 5)
    const [first] = state.windows
    // Real shape: size [w,h] array, monitor numeric 0, class/initialClass 'app'.
    assert.deepEqual(first.bounds, { x: 55, y: 51, w: 1475, h: 807 })
    assert.equal(first.monitor, '0')
    assert.equal(first.appId, 'app')
    assert.equal(first.fullscreen, true, 'real fixture row 1 has fullscreen: 1')
    assert.equal(typeof first.focused, 'boolean')
    assert.equal(state.activeWindow, null)
    assert.ok(state.windows.every((w) => !w.focused))
    // Monitor reduces from the real capture too.
    assert.equal(state.monitors[0].name, 'eDP-1')
    assert.equal(state.monitors[0].activeWorkspaceId, 1)
    assert.equal(state.monitors[0].scale, 2.5)
  })

  it('real clients all carry finite pid and workspace id', () => {
    const realClients = fixtureJson<RawClient[]>('clients.json')
    for (const raw of realClients) {
      const w = reduceClient(raw, null)
      assert.ok(w !== null, `row ${raw.address} reduced`)
      assert.ok(Number.isFinite(w.pid))
      assert.ok(Number.isFinite(w.workspaceId))
    }
  })
})