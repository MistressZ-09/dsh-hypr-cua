import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { DesktopStateStore } from '../../src/helper/core/state.ts'
import { CuaProviderError, providerError } from '../../src/helper/core/errors.ts'
import type { DesktopState } from '../../src/helper/core/types.ts'
import type { HyprlandQuery } from '../../src/helper/sources/hyprland/client.ts'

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

/** Fake query whose fullState is scriptable per-test. */
function fakeQuery(fullState: () => Promise<DesktopState>): HyprlandQuery {
  return {
    clients: async () => [],
    monitors: async () => [],
    workspaces: async () => [],
    activewindow: async () => null,
    cursorpos: async () => ({ x: 0, y: 0 }),
    locked: async () => null,
    layers: async () => ({}),
    fullState,
  }
}

describe('DesktopStateStore (出口标准)', () => {
  it('① fresh store: state null, generation 0, dirty false', () => {
    const store = new DesktopStateStore(fakeQuery(async () => makeState(0)))
    assert.equal(store.state, null)
    assert.equal(store.generation, 0)
    assert.equal(store.dirty, false)
  })

  it('② refresh: generation 1, state fields carried over with stamped generation', async () => {
    let counter = 0
    const store = new DesktopStateStore(
      fakeQuery(async () => {
        counter++
        return makeState(0) // query always reports placeholder 0
      }),
    )
    const state = await store.refresh()
    assert.equal(store.generation, 1)
    assert.equal(state.generation, 1, 'store stamps its own generation over the placeholder')
    assert.equal(store.state, state)
    assert.equal(store.dirty, false)
  })

  it('③ second refresh: generation 2, state replaced', async () => {
    const store = new DesktopStateStore(fakeQuery(async () => makeState(0)))
    const s1 = await store.refresh()
    const s2 = await store.refresh()
    assert.equal(store.generation, 2)
    assert.equal(s1.generation, 1)
    assert.equal(s2.generation, 2)
    assert.notEqual(s1, s2)
  })

  it('④ failing query: error propagates untouched, generation and state unchanged', async () => {
    const err = providerError('HYPRCTL_TIMEOUT', 'hyprctl clients timed out after 2000ms')
    const store = new DesktopStateStore(
      fakeQuery(async () => {
        throw err
      }),
    )
    await assert.rejects(() => store.refresh(), (caught: unknown) => {
      assert.equal(caught, err, 'same error object, not wrapped')
      assert.ok(caught instanceof CuaProviderError)
      assert.equal((caught as CuaProviderError).code, 'HYPRCTL_TIMEOUT')
      return true
    })
    assert.equal(store.generation, 0)
    assert.equal(store.state, null)
  })

  it('⑤ invalidate: dirty true, state and generation unchanged; refresh clears dirty', async () => {
    const store = new DesktopStateStore(fakeQuery(async () => makeState(0)))
    const state = await store.refresh()
    store.invalidate()
    assert.equal(store.dirty, true)
    assert.equal(store.state, state, 'invalidate does not drop state')
    assert.equal(store.generation, 1)
    await store.refresh()
    assert.equal(store.dirty, false)
    assert.equal(store.generation, 2)
  })

  // ---- m1：refresh await 期间落地的 invalidate 不得被吞（dirtyEpoch 机制）----

  it('⑥ refresh await 期间 invalidate：完成后 dirty 不被清（失效信号不吞）；下次 current() 重查', async () => {
    // executor 在 refresh() 的 await 前同步赋值；TS 会把「let x: T|null=null + 闭包赋值」在调用点窄化为 null（optional call → never），故用 definite assignment。
    let release!: (s: DesktopState) => void
    let first = true
    const query: HyprlandQuery = {
      clients: async () => [],
      monitors: async () => [],
      workspaces: async () => [],
      activewindow: async () => null,
      cursorpos: async () => ({ x: 0, y: 0 }),
      locked: async () => null,
      layers: async () => ({}),
      fullState: async () => {
        if (first) {
          first = false
          return new Promise<DesktopState>((resolve) => {
            release = resolve
          })
        }
        return makeState(0)
      },
    }
    const store = new DesktopStateStore(query)
    store.setStreamConnected(true) // 钉住连流场景：current() 重查只由 dirty 驱动，与 TTL 无关
    const flight = store.refresh()
    store.invalidate() // 事件在 await 期间落地
    release(makeState(0))
    await flight
    assert.equal(store.dirty, true, 'await 期间的 invalidate 不得被 refresh 完成清掉')
    assert.equal(store.generation, 1, '状态仍写入、generation 仍推进')
    const s2 = await store.current() // dirty → 重查
    assert.equal(store.dirty, false)
    assert.equal(store.generation, 2)
    assert.equal(s2.generation, 2)
  })

  it('⑥a 在飞期间 invalidate 两次 → 完成后只多一次重查（refresh 总次数 2）', async () => {
    let release!: (s: DesktopState) => void
    let fullStateCalls = 0
    const query: HyprlandQuery = {
      clients: async () => [],
      monitors: async () => [],
      workspaces: async () => [],
      activewindow: async () => null,
      cursorpos: async () => ({ x: 0, y: 0 }),
      locked: async () => null,
      layers: async () => ({}),
      fullState: async () => {
        fullStateCalls += 1
        if (fullStateCalls === 1) {
          return new Promise<DesktopState>((resolve) => {
            release = resolve
          })
        }
        return makeState(0)
      },
    }
    const store = new DesktopStateStore(query)
    const flight = store.refresh()
    store.invalidate()
    store.invalidate() // 两次失效合并为一次重查（epoch 前进，完成时只判定一次）
    release(makeState(0))
    await flight
    assert.equal(store.dirty, true)
    const s2 = await store.current()
    assert.equal(fullStateCalls, 2, '两次 invalidate 合并为一次重查：refresh 总次数 2')
    assert.equal(store.generation, 2)
    assert.equal(s2.generation, 2)
    assert.equal(store.dirty, false)
  })

  it('⑥b 在飞期间 invalidate 且本次 refresh 失败 → 错误原样上抛且 dirty 保持 true', async () => {
    const err = providerError('HYPRCTL_TIMEOUT', 'hyprctl clients timed out after 2000ms')
    let rejectFlight!: (e: unknown) => void
    const query: HyprlandQuery = {
      clients: async () => [],
      monitors: async () => [],
      workspaces: async () => [],
      activewindow: async () => null,
      cursorpos: async () => ({ x: 0, y: 0 }),
      locked: async () => null,
      layers: async () => ({}),
      fullState: () =>
        new Promise<DesktopState>((_resolve, rej) => {
          rejectFlight = rej
        }),
    }
    const store = new DesktopStateStore(query)
    const flight = store.refresh()
    store.invalidate() // 事件在 await 期间落地
    rejectFlight(err)
    await assert.rejects(() => flight, (caught: unknown) => {
      assert.equal(caught, err, 'same error object, not wrapped')
      return true
    })
    assert.equal(store.dirty, true, '失败路径不清 dirty（失效信号保留到下次成功 refresh）')
    assert.equal(store.generation, 0)
    assert.equal(store.state, null)
  })
})
