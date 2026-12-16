// M5 单测：dispatch 应用面 + 截图 + native-only no-op（m5-spec §3/§4）。
// AppRegistry 用真类 + fixtures 目录；spawnApp/lua/screenshot 注入假件。不碰真机。
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

import { AppsResult, NativeScreenshotResult } from '@deepseek-ai/dsh-cua/protocol'

import { DesktopStateStore } from '../../src/helper/core/state.ts'
import { SnapshotLedger } from '../../src/helper/core/snapshot.ts'
import type { DesktopState, RawClient, WindowInfo } from '../../src/helper/core/types.ts'
import { createDisabledBridge } from '../../src/helper/atspi/client.ts'
import type { HyprlandQuery } from '../../src/helper/sources/hyprland/client.ts'
import { AppRegistry } from '../../src/helper/sources/desktop.ts'
import type { LuaDispatch } from '../../src/helper/sources/hyprland/lua.ts'
import type { ScreenshotCapture } from '../../src/helper/sources/grim.ts'
import { dispatch, type HelperContext, type WireReply } from '../../src/helper/dispatch.ts'

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

let dir: string
let iconPng: string
let iconJunk: string
const clients: RawClient[] = []

function makeClient(address: string, cls: string, pid: number): RawClient {
  return {
    address,
    class: cls,
    title: `${cls} title`,
    at: [0, 0],
    size: [800, 600],
    workspace: { id: 1, name: '1' },
    monitor: 'DP-1',
    floating: false,
    fullscreen: false,
    hidden: false,
    mapped: true,
    pid,
    xwayland: false,
  }
}

function fixtureState(): DesktopState {
  const windows: WindowInfo[] = [
    {
      address: '0xaaa',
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
      pid: 100,
      xwayland: false,
    },
    {
      address: '0xbbb',
      appId: 'notepadqq',
      title: 'tiny',
      workspaceId: 1,
      monitor: 'DP-1',
      bounds: { x: 0, y: 0, w: 0, h: 10 },
      floating: true,
      fullscreen: false,
      hidden: false,
      mapped: true,
      focused: false,
      pid: 200,
      xwayland: false,
    },
  ]
  return {
    generation: 1,
    monitors: [{ name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080, scale: 1, focused: true, activeWorkspaceId: 1 }],
    workspaces: [{ id: 1, name: '1', monitor: 'DP-1', visible: true }],
    windows,
    activeWindow: '0xaaa',
    cursor: { x: 0, y: 0 },
    layers: [],
    focusedMonitor: 'DP-1',
  }
}

interface Harness {
  context: HelperContext
  luaExprs: string[]
  spawnCalls: { executable: string; args: string[]; env: NodeJS.ProcessEnv }[]
}

function makeHarness(options: { spawnFails?: boolean; locked?: boolean | null } = {}): Harness {
  const state = fixtureState()
  const query: HyprlandQuery = {
    clients: async () => clients,
    // 假件按原始形态（RawMonitor）返回：reduced Monitor 的 activeWorkspaceId 映射回 activeWorkspace。
    monitors: async () =>
      state.monitors.map(({ activeWorkspaceId, ...rest }) => ({
        ...rest,
        activeWorkspace: { id: activeWorkspaceId, name: String(activeWorkspaceId) },
      })),
    workspaces: async () => state.workspaces,
    activewindow: async () => null,
    cursorpos: async () => state.cursor,
    locked: async () => options.locked ?? null,
    layers: async () => ({}),
    fullState: async () => state,
  }
  const luaExprs: string[] = []
  const lua: LuaDispatch = {
    dispatchLua: async (expr) => {
      luaExprs.push(expr)
      return 'ok'
    },
  }
  const spawnCalls: Harness['spawnCalls'] = []
  const spawnApp = async (executable: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> => {
    spawnCalls.push({ executable, args, env })
    if (options.spawnFails) throw Object.assign(new Error('spawn failed'), { code: 'ENOENT' })
  }
  const screenshot = async (): Promise<ScreenshotCapture> => ({ png: PNG_1X1, width: 1, height: 1 })
  const context: HelperContext = {
    query,
    store: new DesktopStateStore(query),
    ledger: new SnapshotLedger(),
    input: {} as HelperContext['input'],
    atspi: createDisabledBridge('unit-test'),
    occlusionMode: 'report',
    apps: new AppRegistry(query, { dirs: [dir] }),
    lua,
    screenshot,
    spawnApp,
  }
  return { context, luaExprs, spawnCalls }
}

function resultOf(reply: WireReply): unknown {
  assert.ok('result' in reply, `expected a result frame, got ${JSON.stringify(reply)}`)
  return reply.result
}
function errorOf(reply: WireReply): { code: string; message: string } {
  assert.ok('error' in reply, `expected an error frame, got ${JSON.stringify(reply)}`)
  return reply.error
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dsh-hypr-cua-dispatch-m5-'))
  await writeFile(
    join(dir, 'firefox.desktop'),
    ['[Desktop Entry]', 'Type=Application', 'Name=Firefox', 'Exec=/usr/bin/firefox %u', ''].join('\n'),
  )
  await writeFile(
    join(dir, 'electron-app.desktop'),
    ['[Desktop Entry]', 'Type=Application', 'Name=Electron App', 'Exec=/usr/bin/electron', ''].join('\n'),
  )
  await writeFile(
    join(dir, 'notrunning.desktop'),
    ['[Desktop Entry]', 'Type=Application', 'Name=Not Running', 'Exec=/usr/bin/true', ''].join('\n'),
  )
  iconPng = join(dir, 'icon.png')
  await writeFile(iconPng, PNG_1X1)
  iconJunk = join(dir, 'icon.txt')
  await writeFile(iconJunk, 'not a png')
  clients.push(makeClient('0x1', 'firefox', 100))
  clients.push(makeClient('0x4', 'alacritty', 400))
})

after(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('listApps / findApps（§4.1/§4.2）', () => {
  it('listApps：行集合过 AppsResult.parse', async () => {
    const h = makeHarness()
    const reply = await dispatch({ id: '1', method: 'listApps', params: {} }, h.context)
    const rows = resultOf(reply)
    assert.ok(Array.isArray(rows))
    AppsResult.parse(rows)
    const ids = (rows as { id: string }[]).map((r) => r.id)
    assert.ok(ids.includes('firefox'))
    assert.ok(ids.includes('class:alacritty'))
  })

  it('findApps：query 缺省 → 全部；字符串 query → 匹配', async () => {
    const h = makeHarness()
    const all = resultOf(await dispatch({ id: '2', method: 'findApps', params: {} }, h.context))
    assert.ok(Array.isArray(all) && all.length > 0)
    const fire = resultOf(
      await dispatch({ id: '3', method: 'findApps', params: { query: 'fire' } }, h.context),
    )
    assert.equal((fire as { id: string }[])[0]?.id, 'firefox')
  })
})

describe('getApp（§4.3）', () => {
  it('selector → appHandle/name/running/authorization（sha256 稳定键）', async () => {
    const h = makeHarness()
    const result = resultOf(
      await dispatch({ id: '4', method: 'getApp', params: { selector: 'firefox' } }, h.context),
    ) as Record<string, unknown>
    assert.equal(result.appHandle, 'firefox')
    assert.equal(result.name, 'Firefox')
    assert.equal(result.running, true)
    const auth = result.authorization as { id: string; name: string }
    assert.equal(auth.id, createHash('sha256').update('firefox').digest('hex'))
    assert.equal(auth.name, 'Firefox')
  })

  it('未知 selector → INVALID_ARGUMENT', async () => {
    const h = makeHarness()
    const reply = await dispatch({ id: '5', method: 'getApp', params: { selector: 'nope' } }, h.context)
    assert.equal(errorOf(reply).code, 'INVALID_ARGUMENT')
  })

  it('selector 缺失 → INVALID_ARGUMENT', async () => {
    const h = makeHarness()
    const reply = await dispatch({ id: '6', method: 'getApp', params: {} }, h.context)
    assert.equal(errorOf(reply).code, 'INVALID_ARGUMENT')
  })
})

describe('launchApp（§4.4）', () => {
  it('未运行 → detached spawn（a11y env 注入）；备路径不触达', async () => {
    const h = makeHarness()
    const result = resultOf(
      await dispatch({ id: '7', method: 'launchApp', params: { appHandle: 'notrunning' } }, h.context),
    ) as Record<string, unknown>
    assert.equal(h.spawnCalls.length, 1)
    assert.equal(h.spawnCalls[0]?.executable, '/usr/bin/true')
    assert.equal(h.spawnCalls[0]?.env.QT_ACCESSIBILITY, '1')
    assert.equal(h.spawnCalls[0]?.env.ACCESSIBILITY_ENABLED, '1')
    assert.deepEqual(h.luaExprs, [], '主路径成功 → 不走 Lua 备路径')
    assert.equal(result.running, true)
    assert.equal(result.dispatched, true)
    assert.ok('foregroundChanged' in result)
  })

  it('Chromium 系 → 追加 --force-renderer-accessibility', async () => {
    const h = makeHarness()
    await dispatch({ id: '8', method: 'launchApp', params: { appHandle: 'electron-app' } }, h.context)
    assert.ok(h.spawnCalls[0]?.args.includes('--force-renderer-accessibility'))
  })

  it('spawn 失败 → Lua 备路径 hl.dsp.exec_cmd（Exec 剥字段码）', async () => {
    // Exec basename 用 fieldcode-app：不与任何运行中 client 的 class 匹配 → 行走 spawn 路径。
    await writeFile(
      join(dir, 'fieldcodes.desktop'),
      ['[Desktop Entry]', 'Type=Application', 'Name=Fieldcodes', 'Exec=/usr/bin/fieldcode-app %u --private', ''].join('\n'),
    )
    const h = makeHarness({ spawnFails: true })
    const result = resultOf(
      await dispatch({ id: '9', method: 'launchApp', params: { appHandle: 'fieldcodes' } }, h.context),
    ) as Record<string, unknown>
    assert.equal(result.dispatched, true)
    assert.equal(h.spawnCalls.length, 1)
    assert.equal(h.spawnCalls[0]?.executable, '/usr/bin/fieldcode-app')
    assert.equal(h.luaExprs.length, 1)
    assert.match(h.luaExprs[0]!, /hl\.dsp\.exec_cmd/)
    assert.match(h.luaExprs[0]!, /\/usr\/bin\/fieldcode-app\s+--private/)
    assert.ok(!h.luaExprs[0]!.includes('%u'), '字段码应剥除')
  })

  it('已运行 → 聚焦既有实例，不重复 spawn', async () => {
    const h = makeHarness()
    const result = resultOf(
      await dispatch({ id: '10', method: 'launchApp', params: { appHandle: 'firefox' } }, h.context),
    ) as Record<string, unknown>
    assert.equal(h.spawnCalls.length, 0, '已运行不 spawn')
    assert.equal(result.running, true)
    assert.equal(result.dispatched, true)
    assert.ok(h.luaExprs.some((e) => e.includes('0xaaa')), '聚焦既有窗口')
  })

  it('空 Exec 应用 → INPUT_UNAVAILABLE（无可 spawn 命令、无备路径命令）', async () => {
    // §4.4-3/5：Exec 解析不出可执行文件 → spawn 跳过；备路径无命令 → INPUT_UNAVAILABLE。
    // 注：孤儿 class:<x> 行按定义必为运行中（来自 client），launchApp 走 §4.4-2 聚焦路径，
    // 到不了本分支——「无命令」分支只能经无 Exec 的 desktop 应用触达。
    await writeFile(
      join(dir, 'noexec.desktop'),
      ['[Desktop Entry]', 'Type=Application', 'Name=No Exec', 'Exec=', ''].join('\n'),
    )
    const h = makeHarness()
    const reply = await dispatch({ id: '11', method: 'launchApp', params: { appHandle: 'noexec' } }, h.context)
    assert.equal(errorOf(reply).code, 'INPUT_UNAVAILABLE')
    assert.equal(h.spawnCalls.length, 0, '无可执行文件 → 不 spawn')
    assert.equal(h.luaExprs.length, 0, '无备路径命令 → 不调 Lua')
  })

  it('未知 appHandle → INVALID_ARGUMENT', async () => {
    const h = makeHarness()
    const reply = await dispatch({ id: '12', method: 'launchApp', params: { appHandle: 'nope' } }, h.context)
    assert.equal(errorOf(reply).code, 'INVALID_ARGUMENT')
  })
})

describe('activate / show（§4.5/§4.6）', () => {
  it('activate：聚焦最优窗口；无窗口 → WINDOW_UNRESOLVED', async () => {
    const h = makeHarness()
    const ok = resultOf(
      await dispatch({ id: '13', method: 'activate', params: { appHandle: 'firefox' } }, h.context),
    ) as Record<string, unknown>
    assert.equal(ok.dispatched, true)
    assert.equal(ok.windowId, '0xaaa')
    const none = await dispatch({ id: '14', method: 'activate', params: { appHandle: 'notrunning' } }, h.context)
    assert.equal(errorOf(none).code, 'WINDOW_UNRESOLVED')
  })

  it('show：windowId 在列表 → 聚焦；不在 → WINDOW_UNRESOLVED', async () => {
    const h = makeHarness()
    const ok = resultOf(
      await dispatch(
        { id: '15', method: 'show', params: { appHandle: 'firefox', windowId: '0xaaa' } },
        h.context,
      ),
    ) as Record<string, unknown>
    assert.equal(ok.windowId, '0xaaa')
    const bad = await dispatch(
      { id: '16', method: 'show', params: { appHandle: 'firefox', windowId: '0xzzz' } },
      h.context,
    )
    assert.equal(errorOf(bad).code, 'WINDOW_UNRESOLVED')
    assert.match(errorOf(bad).message, /not in the application's window list/)
  })
})

describe('screenshot（§3）', () => {
  it('窗口存在 → base64 带内 + window-points + IHDR 尺寸；过 NativeScreenshotResult.parse（Host index.ts:422 同款）', async () => {
    const h = makeHarness()
    const result = resultOf(
      await dispatch(
        { id: '17', method: 'screenshot', params: { appHandle: 'firefox', windowId: '0xaaa' } },
        h.context,
      ),
    )
    NativeScreenshotResult.parse(result)
    const r = result as Record<string, unknown>
    assert.equal(r.mimeType, 'image/png')
    assert.equal(Buffer.from(r.data as string, 'base64').equals(PNG_1X1), true)
    assert.equal(r.pixelWidth, 1)
    assert.equal(r.pixelHeight, 1)
    assert.equal(r.windowId, '0xaaa')
    assert.equal(r.coordinateSpace, 'window-points')
    assert.deepEqual(r.bounds, { x: 100, y: 50, width: 800, height: 600 })
  })

  it('窗口不存在 → WINDOW_UNRESOLVED', async () => {
    const h = makeHarness()
    const reply = await dispatch(
      { id: '18', method: 'screenshot', params: { appHandle: 'firefox', windowId: '0xzzz' } },
      h.context,
    )
    assert.equal(errorOf(reply).code, 'WINDOW_UNRESOLVED')
  })

  it('非正 bounds → INVALID_ARGUMENT（消息描述窗口现状）', async () => {
    const h = makeHarness()
    const reply = await dispatch(
      { id: '19', method: 'screenshot', params: { appHandle: 'notepadqq', windowId: '0xbbb' } },
      h.context,
    )
    assert.equal(errorOf(reply).code, 'INVALID_ARGUMENT')
    assert.ok(
      errorOf(reply).message.includes('non-positive bounds'),
      `message should describe the window state: ${errorOf(reply).message}`,
    )
  })

  it('windowId 缺失 → INVALID_ARGUMENT（必填）', async () => {
    const h = makeHarness()
    const reply = await dispatch(
      { id: '20', method: 'screenshot', params: { appHandle: 'firefox' } },
      h.context,
    )
    assert.equal(errorOf(reply).code, 'INVALID_ARGUMENT')
  })
})

describe('applicationIcons / requestPermission / openPermissionSettings（§4.7-4.9）', () => {
  it('applicationIcons：PNG → data URI；不存在/非 PNG → 省略', async () => {
    const h = makeHarness()
    const result = resultOf(
      await dispatch(
        {
          id: '21',
          method: 'applicationIcons',
          params: { paths: [iconPng, join(dir, 'missing.png'), iconJunk] },
        },
        h.context,
      ),
    ) as Record<string, string>
    assert.deepEqual(Object.keys(result), [iconPng])
    assert.match(result[iconPng]!, /^data:image\/png;base64,/)
  })

  it('applicationIcons：paths 非字符串数组 → INVALID_ARGUMENT', async () => {
    const h = makeHarness()
    const reply = await dispatch({ id: '22', method: 'applicationIcons', params: { paths: 'x' } }, h.context)
    assert.equal(errorOf(reply).code, 'INVALID_ARGUMENT')
  })

  it('requestPermission：no-op → permissionStatus windows 分支形状', async () => {
    const h = makeHarness({ locked: false })
    const result = resultOf(await dispatch({ id: '23', method: 'requestPermission', params: {} }, h.context))
    const r = result as Record<string, unknown>
    assert.equal(r.platform, 'windows')
    assert.equal(r.sessionLocked, false, 'locked()=false → sessionLocked false（nullable 契约）')
    assert.equal(typeof r.captureAvailable, 'boolean')
    assert.equal(r.elevated, false)
    assert.ok(r.helper)
  })

  it('openPermissionSettings：no-op → {opened:true}', async () => {
    const h = makeHarness()
    const result = resultOf(
      await dispatch({ id: '24', method: 'openPermissionSettings', params: {} }, h.context),
    )
    assert.deepEqual(result, { opened: true })
  })
})
