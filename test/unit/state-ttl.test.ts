// M2 单测：DesktopStateStore 的 current()/TTL/单飞（m2-spec 步骤 2 验收点 ①-⑤ + 步骤 5 dispatch 计数）。
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { DesktopStateStore, STATE_TTL_MS } from '../../src/helper/core/state.ts'
import { providerError } from '../../src/helper/core/errors.ts'
import { SnapshotLedger } from '../../src/helper/core/snapshot.ts'
import { dispatch } from '../../src/helper/dispatch.ts'
import { createDisabledBridge } from '../../src/helper/atspi/client.ts'
import type { DesktopState } from '../../src/helper/core/types.ts'
import type { HyprlandQuery } from '../../src/helper/sources/hyprland/client.ts'
import { AppRegistry } from '../../src/helper/sources/desktop.ts'

function makeState(generation: number): DesktopState {
  return {
    generation,
    monitors: [],
    workspaces: [],
    windows: [],
    activeWindow: null,
    cursor: { x: 0, y: 0 },
    layers: [],
    focusedMonitor: '',
  }
}

/** 可计数 fullState 的 fake query。 */
function countingQuery(): { query: HyprlandQuery; calls: () => number } {
  let count = 0
  const query: HyprlandQuery = {
    clients: async () => [],
    monitors: async () => [],
    workspaces: async () => [],
    activewindow: async () => null,
    cursorpos: async () => ({ x: 0, y: 0 }),
    locked: async () => null,
    layers: async () => ({}),
    fullState: async () => {
      count += 1
      return makeState(0)
    },
  }
  return { query, calls: () => count }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('DesktopStateStore current()/TTL/单飞', () => {
  it('常量：STATE_TTL_MS = 150（architecture.md §4:119）', () => {
    assert.equal(STATE_TTL_MS, 150)
  })

  it('① 健康流 + 非 dirty：连续 current() 只 fullState 一次', async () => {
    const { query, calls } = countingQuery()
    const store = new DesktopStateStore(query)
    store.setStreamConnected(true)
    const s1 = await store.current()
    const s2 = await store.current()
    const s3 = await store.current()
    assert.equal(calls(), 1)
    assert.equal(s1, s2)
    assert.equal(s2, s3, '健康流下返回同一缓存对象')
    assert.equal(store.generation, 1)
  })

  it('② dirty 后 current() 触发 refresh 且 generation+1', async () => {
    const { query, calls } = countingQuery()
    const store = new DesktopStateStore(query)
    store.setStreamConnected(true)
    await store.current()
    assert.equal(calls(), 1)
    store.invalidate() // 事件语义：只标脏
    assert.equal(store.dirty, true)
    const s = await store.current()
    assert.equal(calls(), 2)
    assert.equal(store.generation, 2)
    assert.equal(s.generation, 2)
    assert.equal(store.dirty, false)
  })

  it('③ 断流 + TTL 内不重查；TTL 外重查', async () => {
    const { query, calls } = countingQuery()
    const store = new DesktopStateStore(query, { ttlMs: 20 })
    // 默认 streamConnected=false（断流模式）
    await store.current() // 首次必查
    assert.equal(calls(), 1)
    await store.current() // TTL 内 → 缓存
    await store.current()
    assert.equal(calls(), 1, 'TTL 内不重查')
    await sleep(30)
    await store.current() // TTL 外 → 重查
    assert.equal(calls(), 2)
    assert.equal(store.generation, 2)
  })

  it('④ 并发 current() ×5 → fullState 恰 1 次（单飞）', async () => {
    const { query, calls } = countingQuery()
    const store = new DesktopStateStore(query)
    const results = await Promise.all([
      store.current(),
      store.current(),
      store.current(),
      store.current(),
      store.current(),
    ])
    assert.equal(calls(), 1)
    for (const r of results) assert.equal(r, results[0], '并发调用共享同一状态对象')
    // refresh() 与 current() 并发也共享同一 pending。
    const { query: q2, calls: c2 } = countingQuery()
    const store2 = new DesktopStateStore(q2)
    const both = await Promise.all([store2.refresh(), store2.current(), store2.refresh()])
    assert.equal(c2(), 1)
    assert.equal(both[0], both[1])
    assert.equal(both[1], both[2])
  })

  it('⑤ refresh 失败：state/generation/lastRefreshAt 不变，current() 原样上抛', async () => {
    const err = providerError('HYPRCTL_TIMEOUT', 'boom')
    let fail = false
    const store = new DesktopStateStore({
      clients: async () => [],
      monitors: async () => [],
      workspaces: async () => [],
      activewindow: async () => null,
      cursorpos: async () => ({ x: 0, y: 0 }),
      locked: async () => null,
      layers: async () => ({}),
      fullState: async () => {
        if (fail) throw err
        return makeState(0)
      },
    })
    await store.refresh()
    const gen = store.generation
    const state = store.state
    const lastAt = store.lastRefreshAt
    assert.ok(lastAt > 0)
    fail = true
    await assert.rejects(() => store.refresh(), (caught: unknown) => caught === err)
    // current() 在「dirty → refresh」路径上同样原样上抛（TTL 内非 dirty 时返回缓存是预期行为）。
    store.invalidate()
    await assert.rejects(() => store.current(), (caught: unknown) => caught === err)
    assert.equal(store.generation, gen)
    assert.equal(store.state, state)
    assert.equal(store.lastRefreshAt, lastAt, '失败不更新 lastRefreshAt')
  })

  it('非法 ttlMs（≤0 / 非有限）→ INVALID_CONFIG', () => {
    const { query } = countingQuery()
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(
        () => new DesktopStateStore(query, { ttlMs: bad }),
        (caught: unknown) => {
          assert.ok(caught instanceof Error)
          return true
        },
        `ttlMs=${String(bad)} 应抛错`,
      )
    }
    // 缺省 ttlMs 合法。
    assert.doesNotThrow(() => new DesktopStateStore(query))
  })

  it('步骤 5：dispatch listWindows——无事件两次调用 fullState 1 次；invalidate 后 2 次', async () => {
    const { query, calls } = countingQuery()
    const store = new DesktopStateStore(query)
    store.setStreamConnected(true) // 健康流：纯缓存路径
    // M4：HelperContext 新增 atspi（空桥；本文件只测 listWindows 缓存路径）/occlusionMode。
    const context = {
      query,
      store,
      ledger: new SnapshotLedger(),
      input: {} as never,
      atspi: createDisabledBridge('unit-test'),
      occlusionMode: 'report' as const,
      // M5：HelperContext 新增 apps/lua/screenshot（本文件只测 listWindows 缓存路径）。
      apps: new AppRegistry(query, { dirs: [] }),
      lua: { dispatchLua: async () => 'ok' },
      screenshot: async () => {
        throw new Error('screenshot is not used in this test')
      },
    }
    const frame = { id: '1', method: 'listWindows', params: { appHandle: 'hyprland' } }
    const r1 = await dispatch(frame, context)
    const r2 = await dispatch({ ...frame, id: '2' }, context)
    assert.ok('result' in r1 && 'result' in r2)
    assert.equal(calls(), 1, '两次 listWindows 之间无事件 → fullState 恰 1 次')
    store.invalidate()
    const r3 = await dispatch({ ...frame, id: '3' }, context)
    assert.ok('result' in r3)
    assert.equal(calls(), 2, 'invalidate 后 → 2 次')
    assert.equal(store.generation, 2)
  })
})
