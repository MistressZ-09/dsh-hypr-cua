// M2 单测：fixture 回放（m2-spec 步骤 7 events-replay）——
// ① test/fixtures/s2-events.txt 非 '#' 行全部解析成功；② 事件名集合 = 16 种实测清单；
// ③ 经 main 的 onEvent 语义（→ store.invalidate）回放后 store 变 dirty，current() 推进 generation。
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

import { parseS2Line } from '../../src/helper/sources/hyprland/events.ts'
import { DesktopStateStore } from '../../src/helper/core/state.ts'
import type { DesktopState } from '../../src/helper/core/types.ts'
import type { HyprlandQuery } from '../../src/helper/sources/hyprland/client.ts'

const FIXTURE = fileURLToPath(new URL('../fixtures/s2-events.txt', import.meta.url))

/** runtime-facts.md:49-64 实测 16 种事件（m2-spec §3 表）。 */
const OBSERVED_EVENT_NAMES = [
  'workspace',
  'workspacev2',
  'createworkspace',
  'createworkspacev2',
  'destroyworkspace',
  'destroyworkspacev2',
  'activespecial',
  'activespecialv2',
  'activewindow',
  'activewindowv2',
  'windowtitle',
  'windowtitlev2',
  'urgent',
  'openwindow',
  'closewindow',
  'activelayout',
]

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

async function loadEvents(): Promise<Array<{ name: string; data: string }>> {
  const text = await readFile(FIXTURE, 'utf8')
  const events: Array<{ name: string; data: string }> = []
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    if (line === '' || line.startsWith('#')) continue // 注释/空行跳过
    const ev = parseS2Line(line)
    assert.ok(ev !== null, `非注释行必须解析成功：${JSON.stringify(line)}`)
    events.push(ev)
  }
  return events
}

describe('S2 fixture 回放', () => {
  it('① 非 # 行全部解析成功且行数 > 0', async () => {
    const events = await loadEvents()
    assert.ok(events.length >= 30, `fixture 应有 ~34 条事件，实际 ${events.length}`)
  })

  it('② 事件名集合 = 16 种实测清单（无多余、无缺失）', async () => {
    const events = await loadEvents()
    const names = new Set(events.map((e) => e.name))
    assert.deepEqual(
      [...names].sort(),
      [...OBSERVED_EVENT_NAMES].sort(),
      '事件名集合与 runtime-facts.md:49-64 清单一致',
    )
  })

  it('③ 每条事件经 onEvent 语义 → invalidate；current() 后 generation 推进', async () => {
    const events = await loadEvents()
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
        return makeState(0)
      },
    }
    const store = new DesktopStateStore(query)
    store.setStreamConnected(true) // 健康流：事件是唯一失效来源
    await store.current()
    assert.equal(store.generation, 1)

    // main.ts 接线语义：onEvent: () => { store.invalidate() }（含未知事件名）。
    for (const _ev of events) store.invalidate() // 每条事件标脏（幂等）
    assert.equal(store.dirty, true)
    const state = await store.current()
    assert.equal(store.generation, 2, '一批事件 → 一次全量重查（单飞合并）')
    assert.equal(fullStateCalls, 2)
    assert.equal(state.generation, 2)

    // 未知事件名同样走 invalidate（架构 §2.2「未知事件一律 → 全量重查」）。
    const unknown = parseS2Line('focusedmon>>DP-1,2')
    assert.ok(unknown)
    assert.equal(unknown.name, 'focusedmon')
    store.invalidate()
    await store.current()
    assert.equal(store.generation, 3)
    assert.equal(fullStateCalls, 3)
  })
})
