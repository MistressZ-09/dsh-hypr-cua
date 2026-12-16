// M3 Tier A：输入与剪贴板单测（keys / lua / keyboard / clipboard / held /
// InputController 编排 + dispatch 路由）。全部假件注入（PointerChannel /
// LuaDispatch / ProcessExec / HyprlandQuery），不碰真机、不起子进程。
// 契约来源：m3-spec §4-§6 + Host protocol.ts 请求形状（pointer 字段顶层展开）。
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { CuaProviderError, providerError } from '../../src/helper/core/errors.ts'
import { SnapshotLedger } from '../../src/helper/core/snapshot.ts'
import { DesktopStateStore } from '../../src/helper/core/state.ts'
import type { DesktopState, RawClient, WindowInfo } from '../../src/helper/core/types.ts'
import { createDisabledBridge } from '../../src/helper/atspi/client.ts'
import type { HyprlandQuery } from '../../src/helper/sources/hyprland/client.ts'
import type { CommandRunner } from '../../src/helper/sources/hyprland/client.ts'
import {
  HyprctlLua,
  TOGGLE_SPECIAL_EXPR,
  cursorMoveExpr,
  focusWindowExpr,
  focusWorkspaceExpr,
  luaString,
  sendKeyStateExpr,
  windowSelector,
  type LuaDispatch,
} from '../../src/helper/sources/hyprland/lua.ts'
import {
  BUTTONS,
  resolveButton,
  type PointerBox,
  type PointerChannel,
  type Point,
} from '../../src/helper/sources/hyprland/virtual-pointer.ts'
import {
  characterPayload,
  resolveKey,
  resolveMods,
  segmentText,
} from '../../src/helper/input/keys.ts'
import { Keyboard } from '../../src/helper/input/keyboard.ts'
import {
  Clipboard,
  type ProcessExec,
  type ProcessResult,
} from '../../src/helper/input/clipboard.ts'
import { HeldRegistry, type HeldInput, type MouseButton } from '../../src/helper/input/held.ts'
import { AppRegistry } from '../../src/helper/sources/desktop.ts'
import { InputController, resolveMouseButton } from '../../src/helper/input/input.ts'
import { dispatch, type HelperContext, type WireReply } from '../../src/helper/dispatch.ts'

// ---- fixture：与 responses.test.ts 同形（双屏 + 3 窗口 + ws 1/2 全占用）----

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

/** 并集盒（geometry.unionBox）：DP-1 ∪ HDMI-A-1 = {0,0,3200,1080}。 */
const UNION_BOX: PointerBox = { x: 0, y: 0, w: 3200, h: 1080 }

// ---- 假件 ----

interface PointerCall {
  call: string
  [key: string]: unknown
}

function makePointer(): { pointer: PointerChannel; calls: PointerCall[] } {
  const calls: PointerCall[] = []
  return {
    calls,
    pointer: {
      ensure: async () => {
        calls.push({ call: 'ensure' })
      },
      moveTo: (x: number, y: number, box: PointerBox): Point => {
        calls.push({ call: 'moveTo', x, y, box })
        return { x, y }
      },
      nudgeFocus: () => {
        calls.push({ call: 'nudgeFocus' })
      },
      buttonDown: (button: string) => {
        calls.push({ call: 'buttonDown', button })
      },
      buttonUp: (button: string) => {
        calls.push({ call: 'buttonUp', button })
      },
      drag: async (from: Point, to: Point, box: PointerBox, options?: { button?: string; durationMs?: number; steps?: number }) => {
        calls.push({ call: 'drag', from, to, box, options: options ?? null })
      },
      scroll: async (options: { dx?: number; dy?: number; source?: string; steps?: number; intervalMs?: number }) => {
        calls.push({ call: 'scroll', options })
      },
      close: () => {
        calls.push({ call: 'close' })
      },
    },
  }
}

function makeLua(): { lua: LuaDispatch; exprs: string[] } {
  const exprs: string[] = []
  return {
    exprs,
    lua: {
      dispatchLua: async (expr: string) => {
        exprs.push(expr)
        return 'ok'
      },
    },
  }
}

interface ClipCall {
  cmd: string
  args: string[]
  input: string | null
}

/**
 * 剪贴板假 exec：模型化 wl-copy 写 / wl-paste 读同一存储。
 * pasteResponses（可选）按序覆盖后续 wl-paste 的返回（回读不一致路径用）。
 */
function makeClipboard(initial: string | null, pasteResponses?: (string | null)[]): {
  exec: ProcessExec
  log: ClipCall[]
  getContents: () => string | null
} {
  let contents = initial
  let pasteIndex = 0
  const log: ClipCall[] = []
  const exec: ProcessExec = async (cmd, args, opts) => {
    log.push({ cmd, args: [...args], input: opts?.input ?? null })
    if (cmd === 'wl-copy') {
      contents = opts?.input ?? ''
      return { ok: true, code: 0, stdout: '', stderr: '' }
    }
    // wl-paste
    if (pasteResponses !== undefined && pasteIndex < pasteResponses.length) {
      const override = pasteResponses[pasteIndex]
      pasteIndex += 1
      if (override === null) return { ok: false, code: 1, stdout: '', stderr: 'no text clipboard' }
      return { ok: true, code: 0, stdout: override, stderr: '' }
    }
    if (contents === null) return { ok: false, code: 1, stdout: '', stderr: 'no text clipboard' }
    return { ok: true, code: 0, stdout: contents, stderr: '' }
  }
  return { exec, log, getContents: () => contents }
}

interface Harness {
  context: HelperContext
  controller: InputController
  pointerCalls: PointerCall[]
  luaExprs: string[]
  clipLog: ClipCall[]
  clip: ReturnType<typeof makeClipboard>
  held: HeldRegistry
  setLocked: (value: boolean | null) => void
}

function makeHarness(options?: {
  state?: DesktopState
  locked?: boolean | null
  initialClipboard?: string | null
  pasteResponses?: (string | null)[]
  /** 覆盖假 activewindow 返回（clearStuckDrag 焦点脱离验证门禁用）。 */
  activewindow?: RawClient | null
}): Harness {
  const state = options?.state ?? fixtureState()
  let lockedValue: boolean | null = options?.locked ?? null
  const query: HyprlandQuery = {
    clients: async () => [],
    monitors: async () => [],
    workspaces: async () => [],
    activewindow: async () => options?.activewindow ?? null,
    cursorpos: async () => state.cursor,
    locked: async () => lockedValue,
    layers: async () => ({}),
    fullState: async () => state,
  }
  const store = new DesktopStateStore(query)
  const { pointer, calls } = makePointer()
  const { lua, exprs } = makeLua()
  // 注意区分 undefined（缺省 'OLD'）与显式 null（空剪贴板 → PASTE_NOT_CONSUMED 路径）
  const clip = makeClipboard(
    options?.initialClipboard !== undefined ? options.initialClipboard : 'OLD',
    options?.pasteResponses,
  )
  const held = new HeldRegistry()
  const controller = new InputController({
    query,
    store,
    lua,
    clipboard: new Clipboard({ exec: clip.exec, env: {} }),
    pointer,
    held,
    wtypeEnabled: false,
  })
  return {
    // M4：HelperContext 新增 atspi（空桥，坐标路径不触达）/occlusionMode（坐标 click 无门控）。
    // M5：HelperContext 新增 apps/lua/screenshot（本文件只测输入路径，三者不触达）。
    context: {
      query,
      store,
      ledger: new SnapshotLedger(),
      input: controller,
      atspi: createDisabledBridge('unit-test'),
      occlusionMode: 'report',
      apps: new AppRegistry(query, { dirs: [] }),
      lua: { dispatchLua: async () => 'ok' },
      screenshot: async () => {
        throw new Error('screenshot is not used in this test')
      },
    },
    controller,
    pointerCalls: calls,
    luaExprs: exprs,
    clipLog: clip.log,
    clip,
    held,
    setLocked: (value) => {
      lockedValue = value
    },
  }
}

/** 错误断言辅助：code 匹配（CuaProviderError）。 */
function codeIs(code: string): (error: unknown) => boolean {
  return (error: unknown) =>
    error instanceof CuaProviderError && error.code === code
}

/** find() 结果收窄辅助（assert.ok 不做 TS 收窄）。 */
function found<T>(value: T | undefined, label: string): T {
  assert.ok(value !== undefined, `expected ${label} to be found`)
  return value
}

function resultOf(reply: WireReply): unknown {
  assert.ok('result' in reply, 'expected a result frame')
  return reply.result
}

function errorOf(reply: WireReply): { code: string; message: string } {
  assert.ok('error' in reply, 'expected an error frame')
  return reply.error
}

// ---- keys.ts ----

describe('keys：resolveKey / resolveMods / characterPayload / segmentText', () => {
  it('协议名 → Hyprland 键名（含别名）', () => {
    assert.equal(resolveKey('enter'), 'Return')
    assert.equal(resolveKey('return'), 'Return')
    assert.equal(resolveKey('esc'), 'Escape')
    assert.equal(resolveKey('escape'), 'Escape')
    assert.equal(resolveKey('pageup'), 'Page_Up')
    assert.equal(resolveKey('page_up'), 'Page_Up')
    assert.equal(resolveKey('pagedown'), 'Page_Down')
    assert.equal(resolveKey('page_down'), 'Page_Down')
    assert.equal(resolveKey('space'), 'space')
    assert.equal(resolveKey('tab'), 'Tab')
    assert.equal(resolveKey('backspace'), 'BackSpace')
    assert.equal(resolveKey('delete'), 'Delete')
    assert.equal(resolveKey('del'), 'Delete')
    assert.equal(resolveKey('insert'), 'Insert')
    assert.equal(resolveKey('home'), 'Home')
    assert.equal(resolveKey('end'), 'End')
    assert.equal(resolveKey('up'), 'Up')
    assert.equal(resolveKey('down'), 'Down')
    assert.equal(resolveKey('left'), 'Left')
    assert.equal(resolveKey('right'), 'Right')
    assert.equal(resolveKey('minus'), 'minus')
    assert.equal(resolveKey('equal'), 'equal')
    assert.equal(resolveKey('comma'), 'comma')
    assert.equal(resolveKey('period'), 'period')
    assert.equal(resolveKey('slash'), 'slash')
    assert.equal(resolveKey('semicolon'), 'semicolon')
    assert.equal(resolveKey('quote'), 'apostrophe')
    assert.equal(resolveKey('apostrophe'), 'apostrophe')
    assert.equal(resolveKey('bracketleft'), 'bracketleft')
    assert.equal(resolveKey('bracket_left'), 'bracketleft')
    assert.equal(resolveKey('bracketright'), 'bracketright')
    assert.equal(resolveKey('bracket_right'), 'bracketright')
    assert.equal(resolveKey('backslash'), 'backslash')
    assert.equal(resolveKey('grave'), 'grave')
    assert.equal(resolveKey('backtick'), 'grave')
    assert.equal(resolveKey('capslock'), 'Caps_Lock')
    assert.equal(resolveKey('caps_lock'), 'Caps_Lock')
    assert.equal(resolveKey('f1'), 'F1')
    assert.equal(resolveKey('F12'), 'F12')
  })

  it('字母/数字直通（大小写归一）；未知 → null（绝不静默忽略）', () => {
    assert.equal(resolveKey('a'), 'a')
    assert.equal(resolveKey('Z'), 'z')
    assert.equal(resolveKey('5'), '5')
    assert.equal(resolveKey('bogus'), null)
    assert.equal(resolveKey(''), null)
    assert.equal(resolveKey('中'), null)
  })

  it('resolveMods：MODMAP 名 → Hyprland 修饰；未知 → null；fn 不可表达', () => {
    assert.equal(resolveMods(undefined), '')
    assert.equal(resolveMods([]), '')
    assert.equal(resolveMods(['ctrl']), 'CTRL')
    assert.equal(resolveMods(['control']), 'CTRL')
    assert.equal(resolveMods(['shift']), 'SHIFT')
    assert.equal(resolveMods(['alt']), 'ALT')
    assert.equal(resolveMods(['option']), 'ALT')
    assert.equal(resolveMods(['win']), 'SUPER')
    assert.equal(resolveMods(['super']), 'SUPER')
    assert.equal(resolveMods(['command']), 'SUPER')
    assert.equal(resolveMods(['meta']), 'SUPER')
    assert.equal(resolveMods(['ctrl', 'shift']), 'CTRL+SHIFT')
    assert.equal(resolveMods(['fn']), null)
    assert.equal(resolveMods(['bogus']), null)
  })

  it('characterPayload：ASCII/控制符逐条；非 ASCII → null（走剪贴板）', () => {
    assert.deepEqual(characterPayload('a'), { mods: '', key: 'a' })
    assert.deepEqual(characterPayload('A'), { mods: 'SHIFT', key: 'a' })
    assert.deepEqual(characterPayload('5'), { mods: '', key: '5' })
    assert.deepEqual(characterPayload(' '), { mods: '', key: 'space' })
    assert.deepEqual(characterPayload('`'), { mods: '', key: 'grave' })
    assert.deepEqual(characterPayload('!'), { mods: 'SHIFT', key: '1' })
    assert.deepEqual(characterPayload('@'), { mods: 'SHIFT', key: '2' })
    assert.deepEqual(characterPayload('#'), { mods: 'SHIFT', key: '3' })
    assert.deepEqual(characterPayload('%'), { mods: 'SHIFT', key: '5' })
    assert.deepEqual(characterPayload('^'), { mods: 'SHIFT', key: '6' })
    assert.deepEqual(characterPayload('&'), { mods: 'SHIFT', key: '7' })
    assert.deepEqual(characterPayload('*'), { mods: 'SHIFT', key: '8' })
    assert.deepEqual(characterPayload('('), { mods: 'SHIFT', key: '9' })
    assert.deepEqual(characterPayload(')'), { mods: 'SHIFT', key: '0' })
    assert.deepEqual(characterPayload('+'), { mods: 'SHIFT', key: 'equal' })
    assert.deepEqual(characterPayload('-'), { mods: '', key: 'minus' })
    assert.deepEqual(characterPayload('='), { mods: '', key: 'equal' })
    assert.deepEqual(characterPayload('['), { mods: '', key: 'bracketleft' })
    assert.deepEqual(characterPayload(']'), { mods: '', key: 'bracketright' })
    assert.deepEqual(characterPayload(';'), { mods: '', key: 'semicolon' })
    assert.deepEqual(characterPayload(':'), { mods: 'SHIFT', key: 'semicolon' })
    assert.deepEqual(characterPayload("'"), { mods: '', key: 'apostrophe' })
    assert.deepEqual(characterPayload('"'), { mods: 'SHIFT', key: 'apostrophe' })
    assert.deepEqual(characterPayload(','), { mods: '', key: 'comma' })
    assert.deepEqual(characterPayload('<'), { mods: 'SHIFT', key: 'comma' })
    assert.deepEqual(characterPayload('.'), { mods: '', key: 'period' })
    assert.deepEqual(characterPayload('>'), { mods: 'SHIFT', key: 'period' })
    assert.deepEqual(characterPayload('/'), { mods: '', key: 'slash' })
    assert.deepEqual(characterPayload('?'), { mods: 'SHIFT', key: 'slash' })
    assert.deepEqual(characterPayload('\\'), { mods: '', key: 'backslash' })
    assert.deepEqual(characterPayload('|'), { mods: 'SHIFT', key: 'backslash' })
    assert.deepEqual(characterPayload('~'), { mods: 'SHIFT', key: 'grave' })
    assert.deepEqual(characterPayload('\n'), { mods: '', key: 'Return' })
    assert.deepEqual(characterPayload('\r'), { mods: '', key: 'Return' })
    assert.deepEqual(characterPayload('\t'), { mods: '', key: 'Tab' })
    assert.deepEqual(characterPayload('\b'), { mods: '', key: 'BackSpace' })
    assert.deepEqual(characterPayload('\x7f'), { mods: '', key: 'Delete' })
    assert.deepEqual(characterPayload('\x1b'), { mods: '', key: 'Escape' })
    assert.equal(characterPayload('中'), null)
    assert.equal(characterPayload('\x01'), null)
  })

  it('segmentText：可解析聚 keys 段、不可解析聚 clipboard 段', () => {
    assert.deepEqual(segmentText(''), [])
    assert.deepEqual(segmentText('ab中cd'), [
      { kind: 'keys', text: 'ab' },
      { kind: 'clipboard', text: '中' },
      { kind: 'keys', text: 'cd' },
    ])
    assert.deepEqual(segmentText('a\n\tb'), [{ kind: 'keys', text: 'a\n\tb' }])
    assert.deepEqual(segmentText('中'), [{ kind: 'clipboard', text: '中' }])
    assert.deepEqual(segmentText('a中b'), [
      { kind: 'keys', text: 'a' },
      { kind: 'clipboard', text: '中' },
      { kind: 'keys', text: 'b' },
    ])
  })
})

// ---- lua.ts ----

describe('lua：表达式构建 / HyprctlLua runner 接线', () => {
  it('luaString：\\\\ \\" \\n \\r \\t 转义；其余控制码 → \\ddd', () => {
    assert.equal(luaString(''), '""')
    assert.equal(luaString('a"b\\c\nd\te'), '"a\\"b\\\\c\\nd\\te"')
    assert.equal(luaString('\x01'), '"\\001"')
    assert.equal(luaString('plain'), '"plain"')
  })

  it('sendKeyStateExpr：window 省略/空串 → 无 window 字段', () => {
    assert.equal(
      sendKeyStateExpr({ mods: 'CTRL', key: 'v', state: 'down', window: 'address:0x1' }),
      'hl.dsp.send_key_state({ mods = "CTRL", key = "v", state = "down", window = "address:0x1" })',
    )
    assert.equal(
      sendKeyStateExpr({ key: 'a', state: 'up' }),
      'hl.dsp.send_key_state({ mods = "", key = "a", state = "up" })',
    )
    assert.equal(
      sendKeyStateExpr({ key: 'a', state: 'up', window: '' }),
      'hl.dsp.send_key_state({ mods = "", key = "a", state = "up" })',
    )
  })

  it('windowSelector / focus / workspace / cursor 表达式形状', () => {
    assert.equal(windowSelector('0xABC'), 'address:0xABC')
    assert.equal(focusWindowExpr('0x1'), 'hl.dsp.focus({ window = "address:0x1" })')
    assert.equal(focusWorkspaceExpr('3'), 'hl.dsp.focus({ workspace = "3" })')
    assert.equal(TOGGLE_SPECIAL_EXPR, 'hl.dsp.workspace.toggle_special("dsh-clear-drag")')
    assert.equal(cursorMoveExpr(960, 540), 'hl.dsp.cursor.move({ x = 960, y = 540 })')
    assert.equal(cursorMoveExpr(10.6, 20.4), 'hl.dsp.cursor.move({ x = 11, y = 20 })')
  })

  it('HyprctlLua：runner 收 ["dispatch", expr] + timeoutMs；默认 2000ms', async () => {
    const seen: { args: string[]; timeoutMs: number }[] = []
    const runner: CommandRunner = async (args, opts) => {
      seen.push({ args, timeoutMs: opts.timeoutMs })
      return 'ok'
    }
    const lua = new HyprctlLua({ runner })
    const out = await lua.dispatchLua('hl.dsp.focus({ workspace = "1" })')
    assert.equal(out, 'ok')
    assert.equal(seen.length, 1)
    assert.deepEqual(seen[0].args, ['dispatch', 'hl.dsp.focus({ workspace = "1" })'])
    assert.equal(seen[0].timeoutMs, 2000)
  })

  it('HyprctlLua：opts.timeoutMs 覆盖默认', async () => {
    let observed = 0
    const runner: CommandRunner = async (_args, opts) => {
      observed = opts.timeoutMs
      return 'ok'
    }
    const lua = new HyprctlLua({ runner, timeoutMs: 500 })
    await lua.dispatchLua('x')
    assert.equal(observed, 500)
  })

  it('HyprctlLua：runner 错误经 mapRunnerError（ENOENT / 非零退出 / 透传）', async () => {
    const enoent: CommandRunner = async () => {
      const err = new Error('spawn hyprctl ENOENT') as NodeJS.ErrnoException
      err.code = 'ENOENT'
      throw err
    }
    await assert.rejects(new HyprctlLua({ runner: enoent }).dispatchLua('x'), codeIs('HYPRCTL_UNAVAILABLE'))
    await assert.rejects(new HyprctlLua({ runner: enoent }).dispatchLua('x'), /hyprctl not found/)

    const failed: CommandRunner = async () => {
      const err = new Error('boom') as Error & { code: number; stderr: string }
      err.code = 1
      err.stderr = 'bad expr'
      throw err
    }
    await assert.rejects(new HyprctlLua({ runner: failed }).dispatchLua('x'), /exit 1: bad expr/)

    const passthrough: CommandRunner = async () => {
      throw providerError('STALE_SNAPSHOT', 'stale')
    }
    await assert.rejects(new HyprctlLua({ runner: passthrough }).dispatchLua('x'), codeIs('STALE_SNAPSHOT'))
  })
})

// ---- virtual-pointer：resolveButton ----

describe('virtual-pointer：resolveButton', () => {
  it('名称 / 十进制 / 0x 十六进制 / 数字直通', () => {
    assert.equal(resolveButton('left'), BUTTONS.left)
    assert.equal(resolveButton('right'), BUTTONS.right)
    assert.equal(resolveButton('middle'), BUTTONS.middle)
    assert.equal(resolveButton(272), 272)
    assert.equal(resolveButton('272'), 272)
    assert.equal(resolveButton('0x110'), 0x110)
    assert.equal(resolveButton('LEFT'), BUTTONS.left)
  })

  it('未知按钮 → INVALID_ARGUMENT', () => {
    assert.throws(() => resolveButton('bogus'), codeIs('INVALID_ARGUMENT'))
    assert.throws(() => resolveButton(''), codeIs('INVALID_ARGUMENT'))
  })
})

// ---- clipboard.ts ----

describe('clipboard：saveText / writeText / readBack（假 exec）', () => {
  it('readText：ok → stdout；非零退出 → null', async () => {
    const clip = makeClipboard('hello')
    const clipboard = new Clipboard({ exec: clip.exec, env: {} })
    assert.equal(await clipboard.saveText(100), 'hello')
    const empty = makeClipboard(null)
    const clipboard2 = new Clipboard({ exec: empty.exec, env: {} })
    assert.equal(await clipboard2.readBack(100), null)
  })

  it('writeText：wl-copy stdin；mime ≠ text/plain → --type', async () => {
    const clip = makeClipboard(null)
    const clipboard = new Clipboard({ exec: clip.exec, env: {} })
    await clipboard.writeText('payload')
    await clipboard.writeText('<b>x</b>', 'text/html')
    assert.equal(clip.log.length, 2)
    assert.deepEqual(clip.log[0].args, [])
    assert.equal(clip.log[0].input, 'payload')
    assert.deepEqual(clip.log[1].args, ['--type', 'text/html'])
    assert.equal(clip.log[1].input, '<b>x</b>')
    assert.equal(clip.getContents(), '<b>x</b>')
  })

  it('writeText 失败 → INPUT_UNAVAILABLE（message 注明可能部分写入）', async () => {
    const failing: ProcessExec = async () => ({ ok: false, code: 1, stdout: '', stderr: 'wayland error' })
    const clipboard = new Clipboard({ exec: failing, env: {} })
    await assert.rejects(clipboard.writeText('x'), codeIs('INPUT_UNAVAILABLE'))
    await assert.rejects(clipboard.writeText('x'), /wl-copy failed \(clipboard may be partially written\): wayland error/)
  })
})

// ---- held.ts ----

describe('held：HeldRegistry 登记/去重/注销/清空', () => {
  const keyEntry = (key: string, windowId?: string): HeldInput => ({
    kind: 'key',
    appHandle: 'hyprland',
    mode: windowId !== undefined ? 'window' : 'application',
    key,
    ...(windowId !== undefined ? { windowId } : {}),
  })
  const mouseEntry = (button: MouseButton, windowId: string): HeldInput => ({
    kind: 'mouse',
    appHandle: 'hyprland',
    mode: 'window',
    button,
    windowId,
  })

  it('add/list/remove（幂等）/clear', () => {
    const held = new HeldRegistry()
    assert.deepEqual(held.list(), [])
    held.add(keyEntry('a', '0x1'))
    held.add(mouseEntry('left', '0x1'))
    assert.equal(held.list().length, 2)
    held.remove(keyEntry('a', '0x1'))
    assert.equal(held.list().length, 1)
    // 重复注销不报错（Host 要求幂等成功）
    held.remove(keyEntry('a', '0x1'))
    held.remove(mouseEntry('right', '0x9'))
    assert.equal(held.list().length, 1)
    held.clear()
    assert.deepEqual(held.list(), [])
  })

  it('同 id（appHandle+key+windowId / button+windowId）去重覆盖', () => {
    const held = new HeldRegistry()
    held.add(keyEntry('a', '0x1'))
    held.add(keyEntry('a', '0x1'))
    assert.equal(held.list().length, 1)
    held.add(keyEntry('a', '0x2'))
    assert.equal(held.list().length, 2)
    held.add(mouseEntry('left', '0x1'))
    held.add(mouseEntry('left', '0x1'))
    assert.equal(held.list().length, 3)
  })

  // m5-spec §8.2：button 字面量收窄（held.ts 的 mouse button 收窄为 'left'|'right'|'middle'）
  it('resolveMouseButton：缺省 left；三值透传；非法 → INVALID_ARGUMENT', () => {
    assert.equal(resolveMouseButton(undefined), 'left')
    assert.equal(resolveMouseButton(''), 'left')
    assert.equal(resolveMouseButton('left'), 'left')
    assert.equal(resolveMouseButton('right'), 'right')
    assert.equal(resolveMouseButton('middle'), 'middle')
    assert.throws(
      () => resolveMouseButton('bogus'),
      (err: unknown) => {
        assert.ok(err instanceof CuaProviderError)
        assert.equal(err.code, 'INVALID_ARGUMENT')
        assert.match(err.message, /unknown mouseButton "bogus"/)
        return true
      },
    )
  })
})

// ---- Keyboard ----

describe('Keyboard：pressKey / sendKeyEvent / typeText（含 wtype 回退）', () => {
  function keyboardFor(options?: {
    wtypeEnabled?: boolean
    wtypeExec?: (text: string, timeoutMs: number) => Promise<boolean>
    clipFail?: boolean
  }) {
    const { lua, exprs } = makeLua()
    const clip = makeClipboard(null)
    const exec: ProcessExec = options?.clipFail
      ? async (cmd, args, opts) => {
          clip.log.push({ cmd, args: [...args], input: opts?.input ?? null })
          return { ok: false, code: 1, stdout: '', stderr: 'no wayland' }
        }
      : clip.exec
    const keyboard = new Keyboard({
      lua,
      clipboard: new Clipboard({ exec, env: {} }),
      wtypeEnabled: options?.wtypeEnabled ?? false,
      ...(options?.wtypeExec !== undefined ? { wtypeExec: options.wtypeExec } : {}),
    })
    return { keyboard, exprs, clipLog: clip.log }
  }

  it('pressKey：down → 10ms → up；window 选择器；mods 透传', async () => {
    const { keyboard, exprs } = keyboardFor()
    await keyboard.pressKey({ key: 'enter', modifiers: ['ctrl'], windowAddress: '0x1' })
    assert.equal(exprs.length, 2)
    assert.equal(
      exprs[0],
      'hl.dsp.send_key_state({ mods = "CTRL", key = "Return", state = "down", window = "address:0x1" })',
    )
    assert.equal(
      exprs[1],
      'hl.dsp.send_key_state({ mods = "CTRL", key = "Return", state = "up", window = "address:0x1" })',
    )
  })

  it('pressKey：未知键/未知修饰 → INVALID_ARGUMENT（绝不静默忽略）', async () => {
    const { keyboard, exprs } = keyboardFor()
    await assert.rejects(keyboard.pressKey({ key: 'bogus' }), codeIs('INVALID_ARGUMENT'))
    await assert.rejects(keyboard.pressKey({ key: 'a', modifiers: ['fn'] }), codeIs('INVALID_ARGUMENT'))
    assert.equal(exprs.length, 0)
  })

  it('sendKeyEvent：单事件、无修饰', async () => {
    const { keyboard, exprs } = keyboardFor()
    await keyboard.sendKeyEvent({ key: 'a', direction: 'down', windowAddress: '0x1' })
    assert.equal(exprs.length, 1)
    assert.equal(
      exprs[0],
      'hl.dsp.send_key_state({ mods = "", key = "a", state = "down", window = "address:0x1" })',
    )
  })

  it('typeText：空文本零派发；ASCII 逐字符 down+up', async () => {
    const { keyboard, exprs } = keyboardFor()
    await keyboard.typeText('')
    assert.equal(exprs.length, 0)
    await keyboard.typeText('ab', '0x1')
    assert.equal(exprs.length, 4)
    assert.equal(exprs[0], 'hl.dsp.send_key_state({ mods = "", key = "a", state = "down", window = "address:0x1" })')
    assert.equal(exprs[1], 'hl.dsp.send_key_state({ mods = "", key = "a", state = "up", window = "address:0x1" })')
    assert.equal(exprs[2], 'hl.dsp.send_key_state({ mods = "", key = "b", state = "down", window = "address:0x1" })')
    assert.equal(exprs[3], 'hl.dsp.send_key_state({ mods = "", key = "b", state = "up", window = "address:0x1" })')
  })

  it('typeText：非 ASCII 段 → wl-copy + Ctrl+V（不保存/不恢复现场）', async () => {
    const { keyboard, exprs, clipLog } = keyboardFor()
    await keyboard.typeText('a中', '0x1')
    // keys 段：a down/up；clipboard 段：Ctrl+V down/up
    assert.equal(exprs.length, 4)
    assert.equal(exprs[0].includes('key = "a", state = "down"'), true)
    assert.equal(exprs[2].includes('mods = "CTRL", key = "v", state = "down"'), true)
    assert.equal(exprs[3].includes('mods = "CTRL", key = "v", state = "up"'), true)
    const copies = clipLog.filter((entry) => entry.cmd === 'wl-copy')
    assert.equal(copies.length, 1)
    assert.equal(copies[0].input, '中')
  })

  it('typeText：剪贴板失败 + wtype 禁用 → INPUT_UNAVAILABLE', async () => {
    const { keyboard } = keyboardFor({ clipFail: true, wtypeEnabled: false })
    await assert.rejects(keyboard.typeText('中'), codeIs('INPUT_UNAVAILABLE'))
  })

  it('typeText：剪贴板失败 + wtype 启用且成功 → 不抛、无 Ctrl+V', async () => {
    const wtypeCalls: string[] = []
    const { keyboard, exprs } = keyboardFor({
      clipFail: true,
      wtypeEnabled: true,
      wtypeExec: async (text) => {
        wtypeCalls.push(text)
        return true
      },
    })
    await keyboard.typeText('中', '0x1')
    assert.deepEqual(wtypeCalls, ['中'])
    assert.equal(exprs.length, 0)
  })

  it('typeText：wtype 也失败 → INPUT_UNAVAILABLE（message 注明回退不可用）', async () => {
    const { keyboard } = keyboardFor({
      clipFail: true,
      wtypeEnabled: true,
      wtypeExec: async () => false,
    })
    await assert.rejects(keyboard.typeText('中'), codeIs('INPUT_UNAVAILABLE'))
    await assert.rejects(keyboard.typeText('中'), /wtype fallback is unavailable/)
  })
})

// ---- InputController：门控 / 解析 / 指针编排 ----

describe('InputController：锁屏门控与窗口解析', () => {
  it('locked=true → 全部输入方法 SESSION_LOCKED；读路径不受影响', async () => {
    const h = makeHarness({ locked: true })
    await assert.rejects(
      h.controller.mouseMove({ appHandle: 'hyprland', windowId: '0x500000000001', x: 1, y: 1 }),
      codeIs('SESSION_LOCKED'),
    )
    await assert.rejects(
      h.controller.click({ appHandle: 'hyprland', windowId: '0x500000000001', x: 1, y: 1 }),
      codeIs('SESSION_LOCKED'),
    )
    await assert.rejects(
      h.controller.typeText({ appHandle: 'hyprland', text: 'x' }),
      codeIs('SESSION_LOCKED'),
    )
    await assert.rejects(
      h.controller.paste({ appHandle: 'hyprland', text: 'x' }),
      codeIs('SESSION_LOCKED'),
    )
    // getHeldInputs / releaseHeldInputs 不门控（规格 §4.6：清理路径）
    assert.deepEqual(h.controller.getHeldInputs(), [])
    assert.deepEqual(await h.controller.releaseHeldInputs(), [])
  })

  it('locked=null（无法判定）→ 放行', async () => {
    const h = makeHarness({ locked: null })
    const result = await h.controller.mouseMove({
      appHandle: 'hyprland',
      windowId: '0x500000000001',
      x: 500,
      y: 500,
    })
    assert.deepEqual(result, {
      dispatched: true,
      foregroundChanged: null,
      hoverRoute: 'system-pointer',
      systemPointerMoved: true,
    })
  })

  it('resolveInputTarget：windowId 命中 / 未命中 / 省略走 activeWindow / 无焦点', async () => {
    const h = makeHarness()
    // 命中
    const result = await h.controller.mouseMove({
      appHandle: 'hyprland',
      windowId: '0x500000000001',
      x: 0,
      y: 0,
    })
    assert.equal(result.dispatched, true)
    // 未命中 → WINDOW_UNRESOLVED
    await assert.rejects(
      h.controller.mouseMove({ appHandle: 'hyprland', windowId: '0xdeadbeef', x: 0, y: 0 }),
      codeIs('WINDOW_UNRESOLVED'),
    )
    // 省略 windowId → activeWindow（0x500000000001，bounds 100,50）
    h.pointerCalls.length = 0
    await h.controller.mouseMove({ appHandle: 'hyprland', x: 10, y: 20 })
    const moved = h.pointerCalls.find((entry) => entry.call === 'moveTo')
    assert.deepEqual(moved?.x, 110)
    assert.deepEqual(moved?.y, 70)
    // 无焦点窗口 → FOREGROUND_REQUIRED
    const noFocus = makeHarness({ state: { ...fixtureState(), activeWindow: null } })
    await assert.rejects(
      noFocus.controller.mouseMove({ appHandle: 'hyprland', x: 0, y: 0 }),
      codeIs('FOREGROUND_REQUIRED'),
    )
  })
})

describe('InputController：mouseMove / click / drag / scroll / toggleMouse', () => {
  it('mouseMove：窗口内坐标 + 注入时刻原点 → 全局；motion_absolute + nudge；union 盒', async () => {
    const h = makeHarness()
    const result = await h.controller.mouseMove({
      appHandle: 'hyprland',
      windowId: '0x500000000001',
      x: 500,
      y: 500,
    })
    assert.deepEqual(result, {
      dispatched: true,
      foregroundChanged: null,
      hoverRoute: 'system-pointer',
      systemPointerMoved: true,
    })
    assert.equal(h.pointerCalls[0].call, 'ensure')
    const moved = h.pointerCalls.find((entry) => entry.call === 'moveTo')
    assert.ok(moved)
    assert.equal(moved.x, 600) // 100 + 500
    assert.equal(moved.y, 550) // 50 + 500
    assert.deepEqual(moved.box, UNION_BOX)
    // 序列：ensure → moveTo（motion_absolute）→ nudgeFocus（相对 +1,−1 + frame）
    assert.deepEqual(
      h.pointerCalls.map((entry) => entry.call),
      ['ensure', 'moveTo', 'nudgeFocus'],
    )
  })

  it('mouseMove：scale≠1 时归一化盒用逻辑尺寸（物理/scale），非 monitors -j 物理尺寸', async () => {
    // 回归（真机 M3 live 失败根因）：Hyprland 把 motion_absolute 归一化坐标映射到逻辑
    // extent；monitors -j 的 width/height 是物理像素，直接当盒会偏 scale 倍。
    const base = fixtureState()
    const state: DesktopState = {
      ...base,
      monitors: [
        {
          name: 'eDP-1',
          x: 0,
          y: 0,
          width: 3840,
          height: 2160,
          scale: 2.5,
          focused: true,
          activeWorkspaceId: 1,
        },
      ],
    }
    const h = makeHarness({ state })
    await h.controller.mouseMove({ appHandle: 'hyprland', windowId: '0x500000000001', x: 10, y: 10 })
    const moved = h.pointerCalls.find((entry) => entry.call === 'moveTo')
    assert.ok(moved)
    assert.deepEqual(moved.box, { x: 0, y: 0, w: 1536, h: 864 })
  })

  it('click：moveTo → buttonDown → buttonUp；holdMs/双击/右键/修饰键', async () => {
    const h = makeHarness()
    const result = await h.controller.click({
      appHandle: 'hyprland',
      windowId: '0x500000000001',
      x: 100,
      y: 100,
    })
    assert.deepEqual(result, { dispatched: true })
    const sequence = h.pointerCalls.map((entry) => entry.call)
    assert.deepEqual(sequence, ['ensure', 'moveTo', 'buttonDown', 'buttonUp'])
    const moved = found(h.pointerCalls.find((entry) => entry.call === 'moveTo'), 'moveTo call')
    assert.equal(moved.x, 200)
    assert.equal(moved.y, 150)
    assert.equal(found(h.pointerCalls.find((entry) => entry.call === 'buttonDown'), 'buttonDown').button, 'left')
  })

  it('click：右键 + holdMs + 双击计数', async () => {
    const h = makeHarness()
    await h.controller.click({
      appHandle: 'hyprland',
      windowId: '0x500000000001',
      x: 0,
      y: 0,
      mouseButton: 'right',
      holdMs: 30,
    })
    assert.deepEqual(
      h.pointerCalls.filter((entry) => entry.call.startsWith('button')).map((entry) => [entry.call, entry.button]),
      [['buttonDown', 'right'], ['buttonUp', 'right']],
    )

    const h2 = makeHarness()
    await h2.controller.click({
      appHandle: 'hyprland',
      windowId: '0x500000000001',
      x: 0,
      y: 0,
      clickCount: 2,
    })
    assert.deepEqual(
      h2.pointerCalls.filter((entry) => entry.call.startsWith('button')).map((entry) => entry.call),
      ['buttonDown', 'buttonUp', 'buttonDown', 'buttonUp'],
    )
  })

  it('click：修饰键按住（down 在按下前、up 在释放后，逆序释放）', async () => {
    const h = makeHarness()
    await h.controller.click({
      appHandle: 'hyprland',
      windowId: '0x500000000001',
      x: 0,
      y: 0,
      modifiers: ['ctrl'],
    })
    assert.equal(h.luaExprs.length, 2)
    assert.equal(h.luaExprs[0].includes('mods = "CTRL"') && h.luaExprs[0].includes('state = "down"'), true)
    assert.equal(h.luaExprs[1].includes('mods = "CTRL"') && h.luaExprs[1].includes('state = "up"'), true)
    // 修饰键释放后才有 buttonUp：lua 事件与指针事件交错无法从单一 log 断言顺序，
    // 这里验证修饰键事件确实发生且成对。
    const down = h.pointerCalls.findIndex((entry) => entry.call === 'buttonDown')
    assert.ok(down >= 0)
  })

  it('click：未知修饰 → INVALID_ARGUMENT，无指针事件', async () => {
    const h = makeHarness()
    await assert.rejects(
      h.controller.click({
        appHandle: 'hyprland',
        windowId: '0x500000000001',
        x: 0,
        y: 0,
        modifiers: ['fn'],
      }),
      codeIs('INVALID_ARGUMENT'),
    )
    assert.equal(h.pointerCalls.filter((entry) => entry.call.startsWith('button')).length, 0)
  })

  it('drag：from/to 全局换算 + 140ms 静止释放 + clear-drag 兜底序列', async () => {
    const h = makeHarness()
    const result = await h.controller.drag({
      appHandle: 'hyprland',
      windowId: '0x500000000001',
      fromX: 10,
      fromY: 10,
      toX: 200,
      toY: 200,
      durationMs: 200,
      steps: 10,
    })
    assert.deepEqual(result, { dispatched: true })
    const drag = h.pointerCalls.find((entry) => entry.call === 'drag')
    assert.ok(drag)
    assert.deepEqual(drag.from, { x: 110, y: 60 })
    assert.deepEqual(drag.to, { x: 300, y: 250 })
    assert.deepEqual(drag.box, UNION_BOX)
    assert.deepEqual(drag.options, { button: 'left', durationMs: 200, steps: 10 })
    // clear-drag：fixture 工作区 1/2 全占用 → toggle special 路径；Escape×2；恢复焦点/光标
    assert.ok(h.luaExprs.includes(TOGGLE_SPECIAL_EXPR))
    assert.equal(h.luaExprs.filter((expr) => expr.includes('key = "Escape"')).length, 2)
    assert.ok(h.luaExprs.includes(focusWindowExpr('0x500000000001')))
    assert.ok(h.luaExprs.includes(cursorMoveExpr(960, 540)))
  })

  it('drag：焦点未脱离（activewindow 非 null）→ 跳过 Escape tap，仍恢复焦点/光标', async () => {
    // 回归（真机 M3 live 失败根因）：全占用桌面 toggle_special 是 no-op，焦点仍停在
    // 应用窗口；无验证的 Escape tap 会被应用收到（zenity --entry Escape=取消 → 退出）。
    const focused: RawClient = {
      address: '0x500000000001',
      class: 'zenity',
      title: 'fixture',
      at: [100, 50],
      size: [480, 252],
      workspace: { id: 1, name: '1' },
      monitor: 'DP-1',
      floating: false,
      fullscreen: false,
      hidden: false,
      mapped: true,
      pid: 1001,
      xwayland: false,
    }
    const h = makeHarness({ activewindow: focused })
    await h.controller.drag({
      appHandle: 'hyprland',
      windowId: '0x500000000001',
      fromX: 0,
      fromY: 0,
      toX: 10,
      toY: 10,
    })
    assert.equal(h.luaExprs.filter((expr) => expr.includes('key = "Escape"')).length, 0)
    // 兜底其余步骤照常：toggle special（no-op 也照发）→ 恢复焦点 → 恢复光标
    assert.ok(h.luaExprs.includes(TOGGLE_SPECIAL_EXPR))
    assert.ok(h.luaExprs.includes(focusWindowExpr('0x500000000001')))
    assert.ok(h.luaExprs.includes(cursorMoveExpr(960, 540)))
  })

  it('drag：有 empty 工作区 → focus workspace 路径（不 toggle special）', async () => {
    const state = fixtureState()
    // 加一个 ws 3（无窗口占用）
    state.workspaces.push({ id: 3, name: '3', monitor: 'DP-1', visible: false })
    const h = makeHarness({ state })
    await h.controller.drag({
      appHandle: 'hyprland',
      windowId: '0x500000000001',
      fromX: 0,
      fromY: 0,
      toX: 10,
      toY: 10,
    })
    assert.ok(h.luaExprs.includes(focusWorkspaceExpr('3')))
    assert.equal(h.luaExprs.includes(TOGGLE_SPECIAL_EXPR), false)
  })

  it('drag：修饰键按住（拖拽期间 CTRL down，结束后 up）', async () => {
    const h = makeHarness()
    await h.controller.drag({
      appHandle: 'hyprland',
      windowId: '0x500000000001',
      fromX: 0,
      fromY: 0,
      toX: 10,
      toY: 10,
      modifiers: ['shift'],
    })
    const ctrlEvents = h.luaExprs.filter((expr) => expr.includes('mods = "SHIFT"'))
    assert.equal(ctrlEvents.length, 2)
    assert.equal(ctrlEvents[0].includes('state = "down"'), true)
    assert.equal(ctrlEvents[1].includes('state = "up"'), true)
  })

  it('scroll：每 notch 离散 axis；deltaLinesY 正 → -15（正=显示上方，axis 负）；X/Y 合成 steps=max', async () => {
    const h = makeHarness()
    await h.controller.scroll({
      appHandle: 'hyprland',
      windowId: '0x500000000001',
      x: 100,
      y: 100,
      deltaLinesY: 2,
    })
    let scrolled = found(h.pointerCalls.find((entry) => entry.call === 'scroll'), 'scroll call')
    assert.deepEqual(scrolled.options, { dx: 0, dy: -15, steps: 2, intervalMs: 300 })
    // moveTo 目标（窗口 100,50 + 100,100）
    const moved = found(h.pointerCalls.find((entry) => entry.call === 'moveTo'), 'moveTo call')
    assert.equal(moved.x, 200)
    assert.equal(moved.y, 150)

    const h2 = makeHarness()
    await h2.controller.scroll({
      appHandle: 'hyprland',
      windowId: '0x500000000001',
      x: 0,
      y: 0,
      deltaLinesY: -1,
    })
    scrolled = found(h2.pointerCalls.find((entry) => entry.call === 'scroll'), 'scroll call (h2)')
    assert.deepEqual(scrolled.options, { dx: 0, dy: 15, steps: 1, intervalMs: 300 })

    const h3 = makeHarness()
    await h3.controller.scroll({
      appHandle: 'hyprland',
      windowId: '0x500000000001',
      x: 0,
      y: 0,
      deltaLinesX: 3,
      deltaLinesY: -1,
    })
    scrolled = found(h3.pointerCalls.find((entry) => entry.call === 'scroll'), 'scroll call (h3)')
    assert.deepEqual(scrolled.options, { dx: -15, dy: 15, steps: 3, intervalMs: 300 })
  })

  it('scroll：双 0 → 零指针调用', async () => {
    const h = makeHarness()
    const result = await h.controller.scroll({
      appHandle: 'hyprland',
      windowId: '0x500000000001',
      x: 0,
      y: 0,
      deltaLinesX: 0,
      deltaLinesY: 0,
    })
    assert.deepEqual(result, { dispatched: true })
    assert.equal(h.pointerCalls.length, 0)
  })

  it('toggleMouse：down 登记 held / up 注销；当前光标位置（无坐标）', async () => {
    const h = makeHarness()
    await h.controller.toggleMouse({
      appHandle: 'hyprland',
      windowId: '0x500000000001',
      mouseButton: 'left',
      direction: 'down',
    })
    assert.equal(found(h.pointerCalls.find((entry) => entry.call === 'buttonDown'), 'buttonDown').button, 'left')
    const heldInputs = h.controller.getHeldInputs()
    assert.equal(heldInputs.length, 1)
    assert.deepEqual(heldInputs[0], {
      kind: 'mouse',
      appHandle: 'hyprland',
      mode: 'window',
      button: 'left',
      windowId: '0x500000000001',
    })
    await h.controller.toggleMouse({
      appHandle: 'hyprland',
      windowId: '0x500000000001',
      mouseButton: 'left',
      direction: 'up',
    })
    assert.equal(found(h.pointerCalls.find((entry) => entry.call === 'buttonUp'), 'buttonUp').button, 'left')
    assert.deepEqual(h.controller.getHeldInputs(), [])
  })
})

// ---- InputController：键盘 / paste ----

describe('InputController：typeText / pressKey / sendKeyEvent / paste', () => {
  it('typeText：ASCII → 逐字符 down+up（带窗口选择器）；空文本零派发', async () => {
    const h = makeHarness()
    await h.controller.typeText({ appHandle: 'hyprland', windowId: '0x500000000001', text: 'ab' })
    assert.equal(h.luaExprs.length, 4)
    assert.equal(h.luaExprs[0].includes('window = "address:0x500000000001"'), true)
    const h2 = makeHarness()
    await h2.controller.typeText({ appHandle: 'hyprland', text: '' })
    assert.equal(h2.luaExprs.length, 0)
    assert.equal(h2.clipLog.length, 0)
  })

  it('typeText：非 ASCII → wl-copy + Ctrl+V，不保存/不恢复', async () => {
    const h = makeHarness({ initialClipboard: 'PRESET' })
    await h.controller.typeText({ appHandle: 'hyprland', windowId: '0x500000000001', text: '中' })
    const copies = h.clipLog.filter((entry) => entry.cmd === 'wl-copy')
    assert.equal(copies.length, 1)
    assert.equal(copies[0].input, '中')
    // 现场未被恢复（PRESET 不在调用序里）
    assert.equal(h.clipLog.some((entry) => entry.input === 'PRESET'), false)
    assert.equal(h.clip.getContents(), '中')
    const pasteEvents = h.luaExprs.filter((expr) => expr.includes('mods = "CTRL", key = "v"'))
    assert.equal(pasteEvents.length, 2)
  })

  it('pressKey：down/up 成对；未知键 → INVALID_ARGUMENT', async () => {
    const h = makeHarness()
    await h.controller.pressKey({
      appHandle: 'hyprland',
      windowId: '0x500000000001',
      key: 'enter',
      modifiers: ['ctrl', 'shift'],
    })
    assert.equal(h.luaExprs.length, 2)
    assert.equal(h.luaExprs[0].includes('mods = "CTRL+SHIFT"') || h.luaExprs[0].includes('mods = "SHIFT+CTRL"'), true)
    assert.equal(h.luaExprs[0].includes('key = "Return", state = "down"'), true)
    assert.equal(h.luaExprs[1].includes('key = "Return", state = "up"'), true)
    await assert.rejects(
      h.controller.pressKey({ appHandle: 'hyprland', key: 'bogus' }),
      codeIs('INVALID_ARGUMENT'),
    )
  })

  it('sendKeyEvent：down 登记 held（window/application 模式）；up 注销', async () => {
    const h = makeHarness()
    await h.controller.sendKeyEvent({
      appHandle: 'hyprland',
      windowId: '0x500000000001',
      key: 'a',
      direction: 'down',
    })
    assert.equal(h.luaExprs.length, 1)
    assert.equal(h.luaExprs[0].includes('key = "a", state = "down"'), true)
    assert.deepEqual(h.controller.getHeldInputs(), [
      { kind: 'key', appHandle: 'hyprland', mode: 'window', key: 'a', windowId: '0x500000000001' },
    ])
    await h.controller.sendKeyEvent({
      appHandle: 'hyprland',
      windowId: '0x500000000001',
      key: 'a',
      direction: 'up',
    })
    assert.equal(h.luaExprs[1].includes('state = "up"'), true)
    assert.deepEqual(h.controller.getHeldInputs(), [])

    // 无 windowId → application 模式、表达式无 window 字段
    const h2 = makeHarness()
    await h2.controller.sendKeyEvent({ appHandle: 'hyprland', key: 'b', direction: 'down' })
    assert.equal(h2.luaExprs[0].includes('window ='), false)
    assert.deepEqual(h2.controller.getHeldInputs(), [
      { kind: 'key', appHandle: 'hyprland', mode: 'application', key: 'b' },
    ])
  })

  it('paste 五步：保存 → 注入 → Ctrl+V → settle → 回读一致 → 恢复现场', async () => {
    const h = makeHarness({ initialClipboard: 'OLD' })
    const result = await h.controller.paste({
      appHandle: 'hyprland',
      windowId: '0x500000000001',
      text: 'NEW',
    })
    assert.deepEqual(result, { dispatched: true })
    // 调用序：wl-paste(save) → wl-copy(NEW) → [lua CTRL v ×2] → wl-paste(readback) → wl-copy(OLD)
    const clipSeq = h.clipLog.map((entry) => `${entry.cmd}:${entry.input ?? ''}`)
    assert.deepEqual(clipSeq, ['wl-paste:', 'wl-copy:NEW', 'wl-paste:', 'wl-copy:OLD'])
    assert.equal(h.clip.getContents(), 'OLD') // 现场恢复
    const pasteEvents = h.luaExprs.filter((expr) => expr.includes('mods = "CTRL", key = "v"'))
    assert.equal(pasteEvents.length, 2)
    assert.equal(pasteEvents[0].includes('state = "down"') && pasteEvents[0].includes('window = "address:0x500000000001"'), true)
    assert.equal(pasteEvents[1].includes('state = "up"'), true)
  })

  it('paste：保存失败（空/非文本剪贴板）→ PASTE_NOT_CONSUMED，剪贴板未动', async () => {
    const h = makeHarness({ initialClipboard: null })
    await assert.rejects(
      h.controller.paste({ appHandle: 'hyprland', text: 'NEW' }),
      codeIs('PASTE_NOT_CONSUMED'),
    )
    assert.deepEqual(h.clipLog.map((entry) => entry.cmd), ['wl-paste'])
    assert.equal(h.luaExprs.length, 0)
  })

  it('paste：保存为空串 → 同样 PASTE_NOT_CONSUMED', async () => {
    const h = makeHarness({ initialClipboard: '' })
    await assert.rejects(
      h.controller.paste({ appHandle: 'hyprland', text: 'NEW' }),
      codeIs('PASTE_NOT_CONSUMED'),
    )
  })

  it('paste：回读不一致 → 不恢复现场，仍 dispatched:true', async () => {
    // override 按序消费 wl-paste：第一次（保存）返回 'OLD'，第二次（回读）返回 'OTHER'
    const h = makeHarness({ initialClipboard: 'OLD', pasteResponses: ['OLD', 'OTHER'] })
    const result = await h.controller.paste({ appHandle: 'hyprland', text: 'NEW' })
    assert.deepEqual(result, { dispatched: true })
    // 只有一次 wl-copy（注入），没有恢复写
    assert.equal(h.clipLog.filter((entry) => entry.cmd === 'wl-copy').length, 1)
    assert.equal(h.clipLog.filter((entry) => entry.cmd === 'wl-copy')[0].input, 'NEW')
  })

  it('paste：超过 maxClipboardBytes → INVALID_ARGUMENT，剪贴板零调用', async () => {
    const h = makeHarness()
    await assert.rejects(
      h.controller.paste({ appHandle: 'hyprland', text: 'abcd', maxClipboardBytes: 3 }),
      codeIs('INVALID_ARGUMENT'),
    )
    assert.equal(h.clipLog.length, 0)
  })

  it('paste：format=html → wl-copy --type text/html', async () => {
    const h = makeHarness({ initialClipboard: 'OLD' })
    await h.controller.paste({ appHandle: 'hyprland', text: '<b>x</b>', format: 'html' })
    const copies = h.clipLog.filter((entry) => entry.cmd === 'wl-copy')
    assert.deepEqual(copies[0].args, ['--type', 'text/html'])
    assert.equal(copies[0].input, '<b>x</b>')
  })

  it('paste：format=html 回读带 --type text/html，恢复现场（m2 回归）', async () => {
    // flavor-aware 假 exec（不改共享 makeClipboard）：wl-copy --type T 设置唯一 flavor T + 内容
    //（缺省 text/plain）；wl-paste --type T 仅当当前 flavor === T 时返回内容，否则非零退出。
    // 模拟真实 wl-clipboard：html 注入后剪贴板只有 text/html flavor，读 text/plain 失败。
    // 修复前 readBack 读 text/plain 必然 null → 恢复门永不通过 → 本测试红（用户原剪贴板丢失）。
    let flavor = 'text/plain'
    let contents = 'OLD'
    const log: ClipCall[] = []
    const flavorExec: ProcessExec = async (cmd, args, opts) => {
      log.push({ cmd, args: [...args], input: opts?.input ?? null })
      const typeIndex = args.indexOf('--type')
      const target = typeIndex >= 0 ? (args[typeIndex + 1] ?? 'text/plain') : 'text/plain'
      if (cmd === 'wl-copy') {
        flavor = target
        contents = opts?.input ?? ''
        return { ok: true, code: 0, stdout: '', stderr: '' }
      }
      // wl-paste：仅当前 flavor 与目标一致时返回内容
      if (flavor !== target) return { ok: false, code: 1, stdout: '', stderr: `no ${target} clipboard` }
      return { ok: true, code: 0, stdout: contents, stderr: '' }
    }
    const query: HyprlandQuery = {
      clients: async () => [],
      monitors: async () => [],
      workspaces: async () => [],
      activewindow: async () => null,
      cursorpos: async () => fixtureState().cursor,
      locked: async () => null,
      layers: async () => ({}),
      fullState: async () => fixtureState(),
    }
    const store = new DesktopStateStore(query)
    const { pointer } = makePointer()
    const { lua } = makeLua()
    const controller = new InputController({
      query,
      store,
      lua,
      clipboard: new Clipboard({ exec: flavorExec, env: {} }),
      pointer,
      held: new HeldRegistry(),
      wtypeEnabled: false,
    })
    const result = await controller.paste({
      appHandle: 'hyprland',
      windowId: '0x500000000001',
      text: 'NEW',
      format: 'html',
    })
    assert.deepEqual(result, { dispatched: true })
    // 回读那次 wl-paste 的 args 含 --type text/html（保存那次是 text/plain）。
    const pastes = log.filter((entry) => entry.cmd === 'wl-paste')
    assert.ok(
      pastes.some((entry) => entry.args.includes('--type') && entry.args.includes('text/html')),
      `回读 wl-paste args 应含 --type text/html：${JSON.stringify(pastes)}`,
    )
    // 恢复发生且现场为 plain flavor、内容 'OLD'（恢复 wl-copy 无 --type，input 'OLD'）。
    const copies = log.filter((entry) => entry.cmd === 'wl-copy')
    assert.equal(copies.length, 2, `应有注入 + 恢复两次 wl-copy：${JSON.stringify(copies)}`)
    const restore = copies[1]
    assert.ok(restore !== undefined)
    assert.equal(restore.args.includes('--type'), false, '恢复写入不带 --type（text/plain）')
    assert.equal(restore.input, 'OLD')
    assert.equal(flavor, 'text/plain')
    assert.equal(contents, 'OLD')
  })

  it('paste：注入失败 → INPUT_UNAVAILABLE（现场已保存但中止，无 Ctrl+V）', async () => {
    // wl-paste 成功（保存现场）、wl-copy 失败：InputController.paste 第 2 步不 catch，
    // Clipboard.writeText 的 INPUT_UNAVAILABLE 原样透传。
    const failing: ProcessExec = async (cmd) => {
      if (cmd === 'wl-paste') return { ok: true, code: 0, stdout: 'OLD', stderr: '' }
      return { ok: false, code: 1, stdout: '', stderr: 'wl-copy: boom' }
    }
    const query: HyprlandQuery = {
      clients: async () => [],
      monitors: async () => [],
      workspaces: async () => [],
      activewindow: async () => null,
      cursorpos: async () => fixtureState().cursor,
      locked: async () => null,
      layers: async () => ({}),
      fullState: async () => fixtureState(),
    }
    const store = new DesktopStateStore(query)
    const { pointer } = makePointer()
    const { lua, exprs } = makeLua()
    const controller = new InputController({
      query,
      store,
      lua,
      clipboard: new Clipboard({ exec: failing, env: {} }),
      pointer,
      held: new HeldRegistry(),
      wtypeEnabled: false,
    })
    await assert.rejects(
      controller.paste({ appHandle: 'hyprland', windowId: '0x500000000001', text: 'NEW' }),
      codeIs('INPUT_UNAVAILABLE'),
    )
    assert.equal(exprs.length, 0) // Ctrl+V 未发出
  })
})

describe('InputController：getHeldInputs / releaseHeldInputs', () => {
  it('releaseHeldInputs：逆序释放（mouse → key）、始终应答、清空登记、不门控', async () => {
    const h = makeHarness({ locked: null })
    // 先登记：key 'a'（down）→ mouse left（down）
    await h.controller.sendKeyEvent({ appHandle: 'hyprland', windowId: '0x500000000001', key: 'a', direction: 'down' })
    await h.controller.toggleMouse({ appHandle: 'hyprland', windowId: '0x500000000001', mouseButton: 'left', direction: 'down' })
    assert.equal(h.controller.getHeldInputs().length, 2)
    // 登记后锁屏：getHeldInputs / releaseHeldInputs 是清理路径，不门控
    h.setLocked(true)

    const released = await h.controller.releaseHeldInputs()
    assert.equal(released.length, 2)
    // 逆序：最后登记的 mouse 先释放
    assert.equal(released[0].kind, 'mouse')
    assert.equal(released[1].kind, 'key')
    assert.ok(h.pointerCalls.some((entry) => entry.call === 'buttonUp' && entry.button === 'left'))
    // key 释放 = sendRaw up 表达式
    assert.ok(h.luaExprs.some((expr) => expr.includes('key = "a", state = "up"')))
    assert.deepEqual(h.controller.getHeldInputs(), [])
  })

  it('releaseHeldInputs：空登记 → 空应答', async () => {
    const h = makeHarness()
    assert.deepEqual(await h.controller.releaseHeldInputs(), [])
  })
})

// ---- dispatch 路由（M3 方法表）----

describe('dispatch：M3 方法路由与参数校验', () => {
  it('mouseMove → HoverResult 形状；pointer 字段 → INVALID_ARGUMENT', async () => {
    const h = makeHarness()
    const reply = await dispatch(
      {
        id: '1',
        method: 'mouseMove',
        params: { appHandle: 'hyprland', windowId: '0x500000000001', x: 500, y: 500 },
      },
      h.context,
    )
    assert.deepEqual(resultOf(reply), {
      dispatched: true,
      foregroundChanged: null,
      hoverRoute: 'system-pointer',
      systemPointerMoved: true,
    })

    const bad = await dispatch(
      {
        id: '2',
        method: 'mouseMove',
        params: { appHandle: 'hyprland', windowId: '0x500000000001', x: 1, y: 1, mouseButton: 'left' },
      },
      h.context,
    )
    assert.equal(errorOf(bad).code, 'INVALID_ARGUMENT')
  })

  it('mouseMove：缺 x/y → INVALID_ARGUMENT；snapshot 目标 → M4 elementId 路径（STALE_SNAPSHOT）', async () => {
    const h = makeHarness()
    const missing = await dispatch(
      { id: '1', method: 'mouseMove', params: { appHandle: 'hyprland', windowId: '0x500000000001' } },
      h.context,
    )
    assert.equal(errorOf(missing).code, 'INVALID_ARGUMENT')

    // M4：snapshot 目标已实现（§5.7 elementId 指针路径）。账本无 snap-1 →
    // requireCurrent 先于 resolveElement → STALE_SNAPSHOT（不再是 NATIVE_METHOD_NOT_FOUND）。
    const snapshot = await dispatch(
      {
        id: '2',
        method: 'mouseMove',
        params: { appHandle: 'hyprland', windowId: '0x500000000001', snapshotId: 'snap-1', elementId: 'el-1' },
      },
      h.context,
    )
    assert.equal(errorOf(snapshot).code, 'STALE_SNAPSHOT')
  })

  it('坐标调用携带 snapshotId（Host 有观察记录时附上）→ 接受并忽略，正常进 input 控制器', async () => {
    // 回归（真机 M5 实测）：getState 观察后 Host coordinateParams（api.ts:86-90）给
    // 坐标调用附可选 snapshotId（protocol.ts:28/:49-51）；helper 若把它当 snapshot
    // 目标会误拒 NATIVE_METHOD_NOT_FOUND。协议元数据 → 忽略，坐标照常注入。
    const h = makeHarness()
    // 模拟「已有快照观察」：账本为该窗口铸造过快照（getState 路径的唯一推进点）。
    const record = h.context.ledger.begin('0x500000000001', 7, '0x500000000001')

    const moved = await dispatch(
      {
        id: '1',
        method: 'mouseMove',
        params: {
          appHandle: 'hyprland',
          windowId: '0x500000000001',
          snapshotId: record.snapshotId,
          x: 500,
          y: 500,
        },
      },
      h.context,
    )
    assert.deepEqual(resultOf(moved), {
      dispatched: true,
      foregroundChanged: null,
      hoverRoute: 'system-pointer',
      systemPointerMoved: true,
    })
    assert.ok(h.pointerCalls.some((entry) => entry.call === 'moveTo'))

    const clicked = await dispatch(
      {
        id: '2',
        method: 'click',
        params: {
          appHandle: 'hyprland',
          windowId: '0x500000000001',
          snapshotId: record.snapshotId,
          x: 10,
          y: 10,
        },
      },
      h.context,
    )
    assert.deepEqual(resultOf(clicked), { dispatched: true })
    assert.ok(h.pointerCalls.some((entry) => entry.call === 'buttonDown'))

    const dragged = await dispatch(
      {
        id: '3',
        method: 'drag',
        params: {
          appHandle: 'hyprland',
          windowId: '0x500000000001',
          snapshotId: record.snapshotId,
          fromX: 0,
          fromY: 0,
          toX: 50,
          toY: 50,
        },
      },
      h.context,
    )
    assert.deepEqual(resultOf(dragged), { dispatched: true })
    assert.ok(h.pointerCalls.some((entry) => entry.call === 'drag'))

    const scrolled = await dispatch(
      {
        id: '4',
        method: 'scroll',
        params: {
          appHandle: 'hyprland',
          windowId: '0x500000000001',
          snapshotId: record.snapshotId,
          x: 5,
          y: 5,
          deltaLinesX: 5,
          deltaLinesY: 3,
        },
      },
      h.context,
    )
    assert.deepEqual(resultOf(scrolled), { dispatched: true })
    assert.ok(h.pointerCalls.some((entry) => entry.call === 'scroll'))
  })

  it('drag/scroll 携带 elementId → 仍 NATIVE_METHOD_NOT_FOUND（协议外形态，最小防御）', async () => {
    // 协议 dragTargets/scroll 无 elementId 目标（protocol.ts:49-51/:95-100）；
    // 带 elementId 属协议外调用，保留拒绝语义（与修复前一致）。
    const h = makeHarness()
    const drag = await dispatch(
      {
        id: '1',
        method: 'drag',
        params: {
          appHandle: 'hyprland',
          windowId: '0x500000000001',
          snapshotId: 'snap-1',
          elementId: 'el-1',
          fromX: 0,
          fromY: 0,
          toX: 1,
          toY: 1,
        },
      },
      h.context,
    )
    assert.equal(errorOf(drag).code, 'NATIVE_METHOD_NOT_FOUND')
    const scroll = await dispatch(
      {
        id: '2',
        method: 'scroll',
        params: {
          appHandle: 'hyprland',
          windowId: '0x500000000001',
          snapshotId: 'snap-1',
          elementId: 'el-1',
          x: 1,
          y: 1,
        },
      },
      h.context,
    )
    assert.equal(errorOf(scroll).code, 'NATIVE_METHOD_NOT_FOUND')
  })

  it('click：路由 + clickCount=3 → INVALID_ARGUMENT', async () => {
    const h = makeHarness()
    const ok = await dispatch(
      {
        id: '1',
        method: 'click',
        params: { appHandle: 'hyprland', windowId: '0x500000000001', x: 10, y: 10, clickCount: 1 },
      },
      h.context,
    )
    assert.deepEqual(resultOf(ok), { dispatched: true })
    assert.ok(h.pointerCalls.some((entry) => entry.call === 'buttonDown'))

    const bad = await dispatch(
      {
        id: '2',
        method: 'click',
        params: { appHandle: 'hyprland', windowId: '0x500000000001', x: 1, y: 1, clickCount: 3 },
      },
      h.context,
    )
    assert.equal(errorOf(bad).code, 'INVALID_ARGUMENT')
  })

  it('drag：路由（durationMs/steps 透传）', async () => {
    const h = makeHarness()
    const reply = await dispatch(
      {
        id: '1',
        method: 'drag',
        params: {
          appHandle: 'hyprland',
          windowId: '0x500000000001',
          fromX: 0,
          fromY: 0,
          toX: 50,
          toY: 50,
          durationMs: 300,
          steps: 12,
        },
      },
      h.context,
    )
    assert.deepEqual(resultOf(reply), { dispatched: true })
    const drag = found(h.pointerCalls.find((entry) => entry.call === 'drag'), 'drag call')
    assert.deepEqual(drag.options, { button: 'left', durationMs: 300, steps: 12 })
  })

  it('scroll：路由 + deltaLines 越界 → INVALID_ARGUMENT', async () => {
    const h = makeHarness()
    const ok = await dispatch(
      {
        id: '1',
        method: 'scroll',
        params: { appHandle: 'hyprland', windowId: '0x500000000001', x: 5, y: 5, deltaLinesX: 5, deltaLinesY: 3 },
      },
      h.context,
    )
    assert.deepEqual(resultOf(ok), { dispatched: true })

    const bad = await dispatch(
      {
        id: '2',
        method: 'scroll',
        params: { appHandle: 'hyprland', windowId: '0x500000000001', x: 5, y: 5, deltaLinesX: 5, deltaLinesY: 11 },
      },
      h.context,
    )
    assert.equal(errorOf(bad).code, 'INVALID_ARGUMENT')
  })

  it('A3：scroll 缺 deltaLinesX/deltaLinesY → INVALID_ARGUMENT（不再 ?? 0 假成功）', async () => {
    const h = makeHarness()
    const missing = await dispatch(
      {
        id: '1',
        method: 'scroll',
        params: { appHandle: 'hyprland', windowId: '0x500000000001', x: 5, y: 5 },
      },
      h.context,
    )
    assert.equal(errorOf(missing).code, 'INVALID_ARGUMENT')
    const partial = await dispatch(
      {
        id: '2',
        method: 'scroll',
        params: { appHandle: 'hyprland', windowId: '0x500000000001', x: 5, y: 5, deltaLinesY: 3 },
      },
      h.context,
    )
    assert.equal(errorOf(partial).code, 'INVALID_ARGUMENT')
  })

  it('toggleMouse：路由 + 缺 mouseButton → INVALID_ARGUMENT', async () => {
    const h = makeHarness()
    const ok = await dispatch(
      {
        id: '1',
        method: 'toggleMouse',
        params: { appHandle: 'hyprland', windowId: '0x500000000001', mouseButton: 'left', direction: 'down' },
      },
      h.context,
    )
    assert.deepEqual(resultOf(ok), { dispatched: true })
    assert.ok(h.pointerCalls.some((entry) => entry.call === 'buttonDown'))

    const bad = await dispatch(
      {
        id: '2',
        method: 'toggleMouse',
        params: { appHandle: 'hyprland', windowId: '0x500000000001', direction: 'down' },
      },
      h.context,
    )
    assert.equal(errorOf(bad).code, 'INVALID_ARGUMENT')
  })

  it('typeText / pressKey / sendKeyEvent / paste 路由', async () => {
    const h = makeHarness({ initialClipboard: 'OLD' })
    const typed = await dispatch(
      { id: '1', method: 'typeText', params: { appHandle: 'hyprland', windowId: '0x500000000001', text: 'ab' } },
      h.context,
    )
    assert.deepEqual(resultOf(typed), { dispatched: true })
    assert.equal(h.luaExprs.length, 4)

    const pressed = await dispatch(
      { id: '2', method: 'pressKey', params: { appHandle: 'hyprland', key: 'enter' } },
      h.context,
    )
    assert.deepEqual(resultOf(pressed), { dispatched: true })

    const keyDown = await dispatch(
      {
        id: '3',
        method: 'sendKeyEvent',
        params: { appHandle: 'hyprland', windowId: '0x500000000001', key: 'a', direction: 'down' },
      },
      h.context,
    )
    assert.deepEqual(resultOf(keyDown), { dispatched: true })
    assert.equal(h.controller.getHeldInputs().length, 1)

    const pasted = await dispatch(
      { id: '4', method: 'paste', params: { appHandle: 'hyprland', text: 'NEW' } },
      h.context,
    )
    assert.deepEqual(resultOf(pasted), { dispatched: true })
    assert.equal(h.clip.getContents(), 'OLD')
  })

  it('typeText 缺 text / pressKey 缺 key → INVALID_ARGUMENT', async () => {
    const h = makeHarness()
    const noText = await dispatch(
      { id: '1', method: 'typeText', params: { appHandle: 'hyprland' } },
      h.context,
    )
    assert.equal(errorOf(noText).code, 'INVALID_ARGUMENT')
    const noKey = await dispatch(
      { id: '2', method: 'pressKey', params: { appHandle: 'hyprland' } },
      h.context,
    )
    assert.equal(errorOf(noKey).code, 'INVALID_ARGUMENT')
  })

  it('getHeldInputs / releaseHeldInputs 路由（result 为数组）', async () => {
    const h = makeHarness()
    const held = await dispatch({ id: '1', method: 'getHeldInputs', params: {} }, h.context)
    assert.deepEqual(resultOf(held), [])
    const released = await dispatch({ id: '2', method: 'releaseHeldInputs', params: {} }, h.context)
    assert.deepEqual(resultOf(released), [])
  })

  it('未实现方法 → NATIVE_METHOD_NOT_FOUND（协议外 method 名）', async () => {
    const h = makeHarness()
    // M5：25 method 全实现（requestPermission/openPermissionSettings 为 no-op 实现）
    // ——用协议外的未知 method 名作代表。
    const reply = await dispatch(
      { id: '1', method: 'unknownMethod', params: { appHandle: 'hyprland' } },
      h.context,
    )
    assert.equal(errorOf(reply).code, 'NATIVE_METHOD_NOT_FOUND')
  })

  it('锁屏：输入方法 SESSION_LOCKED；读方法（listWindows）照常', async () => {
    const h = makeHarness({ locked: true })
    const reply = await dispatch(
      { id: '1', method: 'mouseMove', params: { appHandle: 'hyprland', windowId: '0x500000000001', x: 1, y: 1 } },
      h.context,
    )
    assert.equal(errorOf(reply).code, 'SESSION_LOCKED')
    const listed = await dispatch({ id: '2', method: 'listWindows', params: { appHandle: 'hyprland' } }, h.context)
    assert.ok('result' in listed)
  })
})
