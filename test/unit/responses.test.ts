// M1.5 Tier A：应答构建纯函数单测（responses.ts / dispatch.ts），假 query 注入，不碰真机。
// 线格式契约见 native-client.ts；Host 校验形状见 protocol.d.ts（zod 常量，运行时 import）。
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { CapabilitiesResult, StateResult, WindowsResult } from '@deepseek-ai/dsh-cua/protocol'

import { CuaProviderError } from '../../src/helper/core/errors.ts'
import { SnapshotLedger } from '../../src/helper/core/snapshot.ts'
import { DesktopStateStore } from '../../src/helper/core/state.ts'
import type { DesktopState, WindowInfo } from '../../src/helper/core/types.ts'
import { createDisabledBridge } from '../../src/helper/atspi/client.ts'
import type { HyprlandQuery } from '../../src/helper/sources/hyprland/client.ts'
import { AppRegistry } from '../../src/helper/sources/desktop.ts'
import { dispatch, type HelperContext, type WireReply } from '../../src/helper/dispatch.ts'
import type { DependencyRunner } from '../../src/helper/core/capabilities.ts'
import {
  buildCapabilitiesRuntime,
  buildPermissionStatusResult,
  buildStateTree,
  toWindowsList,
} from '../../src/helper/responses.ts'

/** 双屏 fixture：DP-1（focused，ws 1）+ HDMI-A-1（ws 2）；3 窗口，其一 hidden+unmapped。 */
function fixtureState(): DesktopState {
  const windows: WindowInfo[] = [
    {
      address: '0x500000000001',
      appId: 'firefox',
      title: 'Mozilla Firefox',
      workspaceId: 1,
      monitor: 'DP-1',
      bounds: { x: 100, y: 50, w: 800, h: 600 },
      floating: false,
      fullscreen: false,
      hidden: false,
      mapped: true,
      focused: true,
      pid: 1001,
      xwayland: false,
    },
    {
      // monitor 用数字索引字符串（真机 clients -j 形状，reduce 不映射成名字）：
      // 树构造必须按索引归到 DP-1（monitorOf 的回退路径）。
      address: '0x500000000002',
      appId: 'kitty',
      title: 'Terminal',
      workspaceId: 1,
      monitor: '0',
      bounds: { x: 200, y: 100, w: 640, h: 480 },
      floating: true,
      fullscreen: false,
      hidden: true,
      mapped: false,
      focused: false,
      pid: 1002,
      xwayland: false,
    },
    {
      address: '0x500000000003',
      appId: 'alacritty',
      title: 'Second screen',
      workspaceId: 2,
      monitor: 'HDMI-A-1',
      bounds: { x: 2000, y: 100, w: 1024, h: 600 },
      floating: false,
      fullscreen: false,
      hidden: false,
      mapped: true,
      focused: false,
      pid: 1003,
      xwayland: false,
    },
  ]
  return {
    generation: 7,
    monitors: [
      { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080, scale: 1, focused: true, activeWorkspaceId: 1 },
      { name: 'HDMI-A-1', x: 1920, y: 0, width: 1280, height: 720, scale: 1, focused: false, activeWorkspaceId: 2 },
    ],
    workspaces: [
      { id: 1, name: '1', monitor: 'DP-1', visible: true },
      { id: 2, name: '2', monitor: 'HDMI-A-1', visible: true },
    ],
    windows,
    activeWindow: '0x500000000001',
    cursor: { x: 960, y: 540 },
    layers: [],
    focusedMonitor: 'DP-1',
  }
}

function fakeQuery(state: DesktopState): HyprlandQuery {
  return {
    clients: async () => [],
    monitors: async () => [],
    workspaces: async () => [],
    activewindow: async () => null,
    cursorpos: async () => state.cursor,
    locked: async () => null,
    layers: async () => ({}),
    fullState: async () => state,
  }
}

function contextFor(state: DesktopState): HelperContext {
  const query = fakeQuery(state)
  // M3：HelperContext 新增 input（InputController）；本文件只测 M1/M1.5 读方法，
  // input 永不被触达——空对象 stub 即可（输入路由测试在 input.test.ts / dispatch-m3）。
  // M4：HelperContext 新增 atspi/occlusionMode。本文件 getState 断言合成树路径——
  // 空桥（available=false）使 getState 走合成回退（atspi.available 门控）。
  return {
    query,
    store: new DesktopStateStore(query),
    ledger: new SnapshotLedger(),
    input: {} as HelperContext['input'],
    atspi: createDisabledBridge('unit-test'),
    occlusionMode: 'report',
    // M5：HelperContext 新增 apps/lua/screenshot（本文件不触达 app 面/截图）。
    apps: new AppRegistry(query, { dirs: [] }),
    lua: { dispatchLua: async () => 'ok' },
    screenshot: async () => {
      throw new Error('screenshot is not used in this test')
    },
  }
}

/** 探测注入：command 名 → exit code（which hyprctl/grim/... 与 pkg-config）。 */
function probeRunner(codeFor: (command: string, args: string[]) => number): DependencyRunner {
  return async (command, args) => ({ code: codeFor(command, args), stdout: '' })
}

/** 判别联合收窄辅助：result 帧 / error 帧取值。 */
function resultOf(reply: WireReply): unknown {
  assert.ok('result' in reply, 'expected a result frame')
  return reply.result
}
function errorOf(reply: WireReply): { code: string; message: string } {
  assert.ok('error' in reply, 'expected an error frame')
  return reply.error
}

describe('toWindowsList（spec §6.1）', () => {
  it('3 行；hidden 窗口 isOnScreen=false；跨屏窗口 onCurrentSpace=false', () => {
    const rows = toWindowsList(fixtureState())
    assert.equal(rows.length, 3)
    const firefox = rows.find((r) => r.windowId === '0x500000000001')
    const kitty = rows.find((r) => r.windowId === '0x500000000002')
    const alacritty = rows.find((r) => r.windowId === '0x500000000003')
    assert.ok(firefox && kitty && alacritty)
    assert.equal(firefox.appName, 'firefox')
    assert.equal(firefox.title, 'Mozilla Firefox')
    assert.deepEqual(firefox.bounds, { x: 100, y: 50, width: 800, height: 600 })
    assert.equal(firefox.isOnScreen, true)
    assert.equal(firefox.onCurrentSpace, true)
    // hidden + unmapped → isOnScreen false（同屏但不可见）
    assert.equal(kitty.isOnScreen, false)
    assert.equal(kitty.onCurrentSpace, true)
    // HDMI-A-1 / ws 2 ≠ focusedMonitor DP-1 的 activeWorkspaceId 1 → false
    assert.equal(alacritty.onCurrentSpace, false)
  })

  it('focusedMonitor 不存在（"GONE"）→ 全部 onCurrentSpace=null', () => {
    const state = fixtureState()
    state.focusedMonitor = 'GONE'
    const rows = toWindowsList(state)
    assert.equal(rows.length, 3)
    for (const row of rows) assert.equal(row.onCurrentSpace, null)
  })

  it('空状态 → []，且通过 Host WindowsResult.parse', () => {
    const empty: DesktopState = { ...fixtureState(), windows: [], monitors: [], workspaces: [] }
    assert.deepEqual(toWindowsList(empty), [])
    assert.deepEqual(WindowsResult.parse(toWindowsList(fixtureState())).length, 3)
  })

  it('形状通过 Host WindowsResult.parse（zod $strip 严格字段）', () => {
    const parsed = WindowsResult.parse(toWindowsList(fixtureState()))
    assert.equal(parsed.length, 3)
    assert.equal(parsed[0]?.windowId, '0x500000000001')
  })
})

describe('buildStateTree（spec §6.1）', () => {
  const base = { windowId: null, maxElements: 2000, maxDepth: 25 }

  it('app 级树：含地址/标题/app=，数字索引 monitor 归入 DP-1，无 unresolved', () => {
    const built = buildStateTree(fixtureState(), base)
    assert.ok(built.tree.includes('desktop generation=7'))
    assert.ok(built.tree.includes('0x500000000001'))
    assert.ok(built.tree.includes('Mozilla Firefox'))
    assert.ok(built.tree.includes('app=firefox'))
    assert.ok(built.tree.includes('0x500000000002'))
    assert.ok(built.tree.includes('0x500000000003'))
    assert.ok(built.tree.includes('activeWindow=0x500000000001'))
    assert.ok(!built.tree.includes('unresolved-monitor'))
    assert.equal(built.truncated, false)
  })

  it('窗口级树：祖先路径 + 详情行（focused/hidden/mapped）', () => {
    const state = fixtureState()
    const target = state.windows[1]
    assert.ok(target)
    const built = buildStateTree(state, {
      windowId: target.address,
      target,
      maxElements: 2000,
      maxDepth: 25,
    })
    assert.ok(built.tree.includes('desktop generation=7'))
    assert.ok(built.tree.includes('monitor DP-1 focused'))
    assert.ok(built.tree.includes('workspace 1 "1"'))
    assert.ok(built.tree.includes('window 0x500000000002 "Terminal"'))
    assert.ok(built.tree.includes('hidden=true'))
    assert.ok(built.tree.includes('mapped=false'))
    assert.ok(built.tree.includes('focused=false'))
  })

  it('maxDepth=1 门控：desktop/monitor/activeWindow 行保留，workspace/window 行不出现', () => {
    const built = buildStateTree(fixtureState(), { ...base, maxDepth: 1 })
    const lines = built.tree.split('\n')
    assert.ok(lines[0]?.startsWith('desktop generation='))
    assert.ok(lines.some((l) => l.trimStart().startsWith('monitor DP-1')))
    assert.ok(lines.some((l) => l.trimStart().startsWith('monitor HDMI-A-1')))
    assert.ok(lines.at(-1)?.startsWith('activeWindow='))
    assert.ok(!built.tree.includes('workspace '), 'workspace 行应被 maxDepth=1 截断')
    assert.ok(!built.tree.includes('window 0x'), 'window 行应被 maxDepth=1 截断')
  })

  it('maxElements 小于行数 → truncated=true、停止追加、树末尾嵌截断提示行（P6）', () => {
    const built = buildStateTree(fixtureState(), { ...base, maxElements: 2 })
    assert.equal(built.truncated, true)
    const lines = built.tree.split('\n')
    assert.equal(lines.length, 3, `2 棵树行 + 1 提示行：${built.tree}`)
    assert.ok(
      lines[2]?.startsWith('(tree truncated at 2 elements'),
      `truncation note line expected: ${lines[2]}`,
    )
  })

  it('monitor 解析不出的窗口 → 兜底行且 app 级树标注（不丢窗口）', () => {
    const state = fixtureState()
    state.windows[2] = { ...state.windows[2]!, monitor: 'VGA-1' }
    const built = buildStateTree(state, base)
    assert.ok(built.tree.includes('0x500000000003'))
    // 归属失败的窗口挂在 desktop 下（indent 2），不在任何 monitor 分支内
    const kittyLine = built.tree.split('\n').find((l) => l.includes('0x500000000003'))
    assert.ok(kittyLine?.startsWith('    window '))
  })
})

describe('dispatch（spec §6.1/§6.2 契约）', () => {
  it('getCapabilities：permissions/sessionLocked 运行时字段 + CapabilitiesResult.parse', async () => {
    const reply = await dispatch(
      { id: '1', method: 'getCapabilities', params: {} },
      contextFor(fixtureState()),
    )
    assert.deepEqual(Object.keys(reply), ['id', 'result'])
    const result = resultOf(reply) as Record<string, unknown>
    // 默认 dependencyRunner 探测真机（which grim / pkg-config atspi-2）——值依赖环境，只断言形状。
    const permissions = result.permissions as { accessibility: unknown; screenRecording: unknown }
    assert.equal(typeof permissions.accessibility, 'boolean')
    assert.equal(typeof permissions.screenRecording, 'boolean')
    assert.ok(result.sessionLocked === null || typeof result.sessionLocked === 'boolean')
    // Host 会用静态字段覆写后再 parse；此处合并静态字段验证形状。
    const parsed = CapabilitiesResult.parse({
      ...result,
      platform: 'linux',
      methods: ['getCapabilities', 'listWindows', 'getState'],
      appLevelAccessibility: true,
      keyboard: [],
      systemInput: false,
      browser: false,
      coordinateSpace: 'screenshot-pixels',
    })
    assert.equal(parsed.platform, 'linux')
  })

  it('listWindows：WindowsResult.parse 通过，3 行', async () => {
    const reply = await dispatch({ id: '2', method: 'listWindows', params: { appHandle: 'hyprland' } }, contextFor(fixtureState()))
    assert.deepEqual(Object.keys(reply), ['id', 'result'])
    assert.equal(WindowsResult.parse(resultOf(reply)).length, 3)
  })

  it('getState app 级两次：snapshotId app:hyprland:1 → :2，均过 StateResult.parse', async () => {
    const ctx = contextFor(fixtureState())
    const first = await dispatch({ id: '3', method: 'getState', params: { appHandle: 'hyprland' } }, ctx)
    const second = await dispatch({ id: '4', method: 'getState', params: { appHandle: 'hyprland' } }, ctx)
    const r1 = resultOf(first) as Record<string, unknown>
    const r2 = resultOf(second) as Record<string, unknown>
    assert.equal(r1.snapshotId, 'app:hyprland:1')
    assert.equal(r2.snapshotId, 'app:hyprland:2')
    assert.equal(r1.appHandle, 'hyprland')
    assert.equal(r1.windowId, null)
    assert.equal(r1.focusedWindowId, '0x500000000001')
    assert.equal(r1.hasUnreadableElements, true)
    assert.equal(r1.truncated, false)
    StateResult.parse(r1)
    StateResult.parse(r2)
  })

  it('getState 窗口级：windowId 回显 + 树含地址', async () => {
    const reply = await dispatch(
      { id: '5', method: 'getState', params: { appHandle: 'hyprland', windowId: '0x500000000001' } },
      contextFor(fixtureState()),
    )
    const result = resultOf(reply) as Record<string, unknown>
    assert.equal(result.windowId, '0x500000000001')
    assert.ok(String(result.tree).includes('0x500000000001'))
    StateResult.parse(result)
  })

  it('F1：getState showDiff=true → 第二次返回对上一代树的 diff；账本仍存全量树', async () => {
    const ctx = contextFor(fixtureState())
    const first = await dispatch(
      { id: '20', method: 'getState', params: { appHandle: 'hyprland', showDiff: true } },
      ctx,
    )
    const tree1 = String((resultOf(first) as Record<string, unknown>).tree)
    assert.ok(tree1.includes('0x500000000001'))
    assert.ok(!tree1.startsWith('+ ') && !tree1.startsWith('- '), '首次（无上一代）→ 全量树回退')

    // 改窗口标题 + invalidate → 第二次 fullState 取新状态；previousTree = 第一代树。
    const changed = fixtureState()
    changed.generation = 8
    const firstWindow = changed.windows[0]
    assert.ok(firstWindow !== undefined)
    changed.windows[0] = { ...firstWindow, title: 'Firefox Renamed' }
    ctx.query.fullState = async () => changed
    ctx.store.invalidate()
    const second = await dispatch(
      { id: '21', method: 'getState', params: { appHandle: 'hyprland', showDiff: true } },
      ctx,
    )
    const tree2 = String((resultOf(second) as Record<string, unknown>).tree)
    assert.ok(tree2.includes('- ') && tree2.includes('+ '), `diff 输出必须带 -/+ 前缀行：${tree2.slice(0, 120)}`)
    assert.ok(tree2.includes('Firefox Renamed'))
    // 账本存的是全量树（非 diff）：含未变更窗口。
    const stored = ctx.ledger.current('app:hyprland')?.tree ?? ''
    assert.ok(stored.includes('0x500000000001') && stored.includes('0x500000000003'))
    assert.ok(!stored.startsWith('+ '))
    StateResult.parse(resultOf(second))
  })

  it('getState 未知 windowId → WINDOW_UNRESOLVED（D8）', async () => {
    const reply = await dispatch(
      { id: '6', method: 'getState', params: { appHandle: 'hyprland', windowId: '0xdeadbeef' } },
      contextFor(fixtureState()),
    )
    assert.deepEqual(Object.keys(reply), ['id', 'error'])
    const error = errorOf(reply)
    assert.deepEqual(Object.keys(error), ['code', 'message'])
    assert.equal(error.code, 'WINDOW_UNRESOLVED')
    assert.ok(error.message.includes('0xdeadbeef'))
    assert.ok(error.message.includes('listWindows'))
  })

  it('getState 缺 appHandle / 空串 → INVALID_ARGUMENT', async () => {
    const ctx = contextFor(fixtureState())
    const missing = await dispatch({ id: '7', method: 'getState', params: {} }, ctx)
    assert.equal(errorOf(missing).code, 'INVALID_ARGUMENT')
    const empty = await dispatch(
      { id: '8', method: 'getState', params: { appHandle: '' } },
      ctx,
    )
    assert.equal(errorOf(empty).code, 'INVALID_ARGUMENT')
  })

  it('未实现方法 → NATIVE_METHOD_NOT_FOUND，message 非空且不以 code 开头', async () => {
    // M5：25 method 全实现（getHeldInputs/releaseHeldInputs 也在 dispatch 实现，供
    // Host native-only 通道调用）——用一个协议外的未知 method 名作代表。
    const reply = await dispatch(
      { id: '9', method: 'unknownMethod', params: {} },
      contextFor(fixtureState()),
    )
    assert.deepEqual(Object.keys(reply), ['id', 'error'])
    const error = errorOf(reply)
    assert.deepEqual(Object.keys(error), ['code', 'message'])
    assert.equal(error.code, 'NATIVE_METHOD_NOT_FOUND')
    assert.ok(error.message.length > 0)
    assert.ok(!error.message.startsWith(error.code))
  })

  it('CuaProviderError 透传：query 抛错 → 原 code/message 进错误帧', async () => {
    const ctx = contextFor(fixtureState())
    ctx.query.fullState = async () => {
      throw new CuaProviderError('HYPRCTL_TIMEOUT', 'hyprctl clients timed out after 2000ms')
    }
    const reply = await dispatch({ id: '10', method: 'listWindows', params: { appHandle: 'hyprland' } }, ctx)
    const error = errorOf(reply)
    assert.equal(error.code, 'HYPRCTL_TIMEOUT')
    assert.equal(error.message, 'hyprctl clients timed out after 2000ms')
  })

  it('非 provider 异常 → HELPER_INTERNAL_ERROR', async () => {
    const ctx = contextFor(fixtureState())
    ctx.query.fullState = async () => {
      throw new Error('boom')
    }
    const reply = await dispatch({ id: '11', method: 'listWindows', params: { appHandle: 'hyprland' } }, ctx)
    assert.equal(errorOf(reply).code, 'HELPER_INTERNAL_ERROR')
  })
})

describe('快照账本（spec §6.1：begin 是唯一推进点）', () => {
  it('begin ×2 → :1/:2；requireCurrent(旧) 抛 STALE_SNAPSHOT 且 message 含当前 id', () => {
    const ledger = new SnapshotLedger()
    const first = ledger.begin('app:hyprland', 7)
    const second = ledger.begin('app:hyprland', 8)
    assert.equal(first.snapshotId, 'app:hyprland:1')
    assert.equal(second.snapshotId, 'app:hyprland:2')
    assert.throws(
      () => ledger.requireCurrent(first.snapshotId),
      (err: unknown) =>
        err instanceof CuaProviderError &&
        err.code === 'STALE_SNAPSHOT' &&
        err.message.includes('app:hyprland:2'),
    )
  })
})

describe('buildCapabilitiesRuntime / buildPermissionStatusResult（spec §6.1）', () => {
  it('全部探测 code=0 → permissions 均 true；sessionLocked 透传 true/false/null', async () => {
    const allZero = probeRunner(() => 0)
    for (const locked of [true, false, null] as const) {
      const state = fixtureState()
      const query = fakeQuery(state)
      query.locked = async () => locked
      const result = await buildCapabilitiesRuntime(query, allZero)
      assert.deepEqual(result.permissions, { accessibility: true, screenRecording: true })
      assert.equal(result.sessionLocked, locked)
    }
  })

  it('grim 探测 code=1 → screenRecording=false；atspi 探测 code=0 → accessibility=true', async () => {
    const state = fixtureState()
    const query = fakeQuery(state)
    const result = await buildCapabilitiesRuntime(
      query,
      probeRunner((command, args) => (command === 'which' && args[0] === 'grim' ? 1 : 0)),
    )
    assert.deepEqual(result.permissions, { accessibility: true, screenRecording: false })
  })

  it('permissionStatus：windows 形状（platform/captureAvailable/elevated/helper）', async () => {
    const state = fixtureState()
    const query = fakeQuery(state)
    query.locked = async () => false
    const result = await buildPermissionStatusResult(
      query,
      probeRunner((command, args) => (command === 'which' && args[0] === 'grim' ? 0 : 0)),
    )
    assert.equal(result.platform, 'windows')
    assert.equal(result.sessionLocked, false)
    assert.equal(result.captureAvailable, true)
    assert.equal(result.elevated, false)
    assert.equal(result.helper.path, process.execPath)
    assert.equal(result.helper.name, 'dsh-hypr-cua-helper')
  })

  it('permissionStatus：grim 缺失 → captureAvailable=false', async () => {
    const state = fixtureState()
    const query = fakeQuery(state)
    const result = await buildPermissionStatusResult(
      query,
      probeRunner((command, args) => (command === 'which' && args[0] === 'grim' ? 1 : 0)),
    )
    assert.equal(result.captureAvailable, false)
  })
})
