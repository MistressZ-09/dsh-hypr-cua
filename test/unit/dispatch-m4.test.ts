// M4 §7.1：dispatch-m4.test.ts——六语义方法 + elementId 指针分支 + getState 窗口级 AT-SPI。
// 假桥（FakeAtspi）注入 HelperContext；指针/Lua/剪贴板假件同 input.test.ts 模式。
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { ActionSchemaResult } from '@deepseek-ai/dsh-cua/protocol'

import { CuaProviderError } from '../../src/helper/core/errors.ts'
import { SnapshotLedger, type SnapshotRecord } from '../../src/helper/core/snapshot.ts'
import { DesktopStateStore } from '../../src/helper/core/state.ts'
import type { DesktopState, Layer, WindowInfo } from '../../src/helper/core/types.ts'
import {
  AtspiBridgeError,
  type AtspiApp,
  type AtspiBridge,
  type AtspiFrame,
  type AtspiNode,
  type AtspiRect,
  type ReadTreeParams,
  type ReadTreeResult,
  type SelectTextParams,
} from '../../src/helper/atspi/client.ts'
import type { HyprlandQuery } from '../../src/helper/sources/hyprland/client.ts'
import { AppRegistry } from '../../src/helper/sources/desktop.ts'
import type { LuaDispatch } from '../../src/helper/sources/hyprland/lua.ts'
import type {
  PointerBox,
  PointerChannel,
  Point,
} from '../../src/helper/sources/hyprland/virtual-pointer.ts'
import { Clipboard, type ProcessExec } from '../../src/helper/input/clipboard.ts'
import { HeldRegistry } from '../../src/helper/input/held.ts'
import { InputController } from '../../src/helper/input/input.ts'
import { dispatch, type HelperContext, type WireReply } from '../../src/helper/dispatch.ts'

// ---- fixture：zenity 对话框窗口（pid 与假桥 app 对齐）----

const WINDOW_ADDRESS = '0x500000000001'

function fixtureState(layers?: Layer[]): DesktopState {
  const windows: WindowInfo[] = [
    {
      address: WINDOW_ADDRESS,
      appId: 'zenity',
      title: 'A Modal Dialog',
      workspaceId: 1,
      monitor: 'DP-1',
      bounds: { x: 100, y: 50, w: 800, h: 600 },
      floating: false,
      fullscreen: false,
      hidden: false,
      mapped: true,
      focused: true,
      pid: 4242,
      xwayland: false,
    },
  ]
  return {
    generation: 7,
    monitors: [{ name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080, scale: 1, focused: true, activeWorkspaceId: 1 }],
    workspaces: [{ id: 1, name: '1', monitor: 'DP-1', visible: true }],
    windows,
    activeWindow: WINDOW_ADDRESS,
    cursor: { x: 960, y: 540 },
    layers: layers ?? [],
    focusedMonitor: 'DP-1',
  }
}

const UNION_BOX: PointerBox = { x: 0, y: 0, w: 1920, h: 1080 }

// ---- 假桥 ----

class FakeAtspi implements AtspiBridge {
  availableValue = true
  calls: Array<{ method: string; args: unknown[] }> = []
  apps: AtspiApp[] = []
  framesByApp = new Map<string, AtspiFrame[]>()
  readTreeResult: ReadTreeResult = {
    readId: 'r1',
    nodes: [],
    truncated: false,
    depthTruncated: false,
    unreadable: 0,
    visited: 0,
  }
  extentsResult: AtspiRect = { x: 0, y: 0, w: 10, h: 10 }
  actionsResult: string[] = []
  doActionResult: { dispatched: boolean } = { dispatched: true }
  setValueResult: { dispatched: boolean } = { dispatched: true }
  selectTextResult: { dispatched: boolean } = { dispatched: true }
  errors = new Map<string, unknown>()

  get available(): boolean {
    return this.availableValue
  }

  #record(method: string, ...args: unknown[]): void {
    this.calls.push({ method, args })
  }

  #throwIfError(method: string): void {
    const error = this.errors.get(method)
    if (error !== undefined) throw error
  }

  lastCall(method: string): { method: string; args: unknown[] } | undefined {
    for (let i = this.calls.length - 1; i >= 0; i--) {
      if (this.calls[i].method === method) return this.calls[i]
    }
    return undefined
  }

  async ping(): Promise<{ atspiVersion: number[]; pid: number }> {
    this.#record('ping')
    this.#throwIfError('ping')
    return { atspiVersion: [2, 44, 0], pid: 4242 }
  }

  async listApps(): Promise<AtspiApp[]> {
    this.#record('listApps')
    this.#throwIfError('listApps')
    return this.apps
  }

  async listFrames(app: string): Promise<AtspiFrame[]> {
    this.#record('listFrames', app)
    this.#throwIfError('listFrames')
    return this.framesByApp.get(app) ?? []
  }

  async readTree(params: ReadTreeParams): Promise<ReadTreeResult> {
    this.#record('readTree', params)
    this.#throwIfError('readTree')
    return this.readTreeResult
  }

  async getExtents(element: string): Promise<AtspiRect> {
    this.#record('getExtents', element)
    this.#throwIfError('getExtents')
    return this.extentsResult
  }

  async listActions(element: string): Promise<string[]> {
    this.#record('listActions', element)
    this.#throwIfError('listActions')
    return this.actionsResult
  }

  async doAction(element: string, action?: string, argument?: unknown): Promise<{ dispatched: boolean }> {
    this.#record('doAction', { element, action, argument })
    this.#throwIfError('doAction')
    return this.doActionResult
  }

  async setValue(element: string, value: unknown): Promise<{ dispatched: boolean }> {
    this.#record('setValue', { element, value })
    this.#throwIfError('setValue')
    return this.setValueResult
  }

  async selectText(element: string, params: SelectTextParams): Promise<{ dispatched: boolean }> {
    this.#record('selectText', { element, params })
    this.#throwIfError('selectText')
    return this.selectTextResult
  }

  async releaseRead(readId: string): Promise<void> {
    this.#record('releaseRead', readId)
  }

  async shutdown(): Promise<void> {
    this.#record('shutdown')
  }
}

// ---- 假件（同 input.test.ts 模式）----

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
      drag: async () => {
        calls.push({ call: 'drag' })
      },
      scroll: async () => {
        calls.push({ call: 'scroll' })
      },
      close: () => {
        calls.push({ call: 'close' })
      },
    },
  }
}

function makeLua(): LuaDispatch {
  return {
    dispatchLua: async () => 'ok',
  }
}

const NOOP_EXEC: ProcessExec = async () => ({ ok: true, code: 0, stdout: '', stderr: '' })

interface M4Harness {
  context: HelperContext
  ledger: SnapshotLedger
  fake: FakeAtspi
  pointerCalls: PointerCall[]
  setLayers: (layers: Layer[]) => void
  setState: (state: DesktopState) => void
}

function makeM4Harness(options?: { layers?: Layer[]; occlusionMode?: 'report' | 'allow' }): M4Harness {
  let state = fixtureState(options?.layers)
  const query: HyprlandQuery = {
    clients: async () => [],
    monitors: async () => [],
    workspaces: async () => [],
    activewindow: async () => null,
    cursorpos: async () => state.cursor,
    locked: async () => null,
    layers: async () => ({}),
    fullState: async () => state,
  }
  const store = new DesktopStateStore(query)
  const { pointer, calls } = makePointer()
  const held = new HeldRegistry()
  const controller = new InputController({
    query,
    store,
    lua: makeLua(),
    clipboard: new Clipboard({ exec: NOOP_EXEC, env: {} }),
    pointer,
    held,
    wtypeEnabled: false,
  })
  const fake = new FakeAtspi()
  const ledger = new SnapshotLedger()
  const context: HelperContext = {
    query,
    store,
    ledger,
    input: controller,
    atspi: fake,
    occlusionMode: options?.occlusionMode ?? 'report',
    // M5：HelperContext 新增 apps/lua/screenshot。本文件不触达 app 面/截图
    // ——空目录 registry + 假 lua + 抛错 stub 即可。
    apps: new AppRegistry(query, { dirs: [] }),
    lua: makeLua(),
    screenshot: async () => {
      throw new Error('screenshot is not used in this test')
    },
  }
  return {
    context,
    ledger,
    fake,
    pointerCalls: calls,
    setLayers: (layers) => {
      state = { ...state, layers }
    },
    setState: (next) => {
      state = next
    },
  }
}

/** 语义方法公共前置的 seeding：一个窗口级快照 + 一个可目标元素（bridgeId r1:1）。 */
function seedElement(
  ledger: SnapshotLedger,
  opts?: { key?: string; windowId?: string | null; generation?: number },
): { snapshotId: string; elementId: string } {
  const key = opts?.key ?? WINDOW_ADDRESS
  const windowId = opts?.windowId !== undefined ? opts.windowId : WINDOW_ADDRESS
  const record = ledger.begin(key, opts?.generation ?? 7, windowId)
  ledger.registerSnapshotElements(record.snapshotId, [
    { n: 1, bridgeId: 'r1:1', role: 'push button', name: 'OK' },
  ])
  return { snapshotId: record.snapshotId, elementId: `${record.snapshotId}#1` }
}

async function call(context: HelperContext, method: string, params: Record<string, unknown> = {}): Promise<WireReply> {
  return dispatch({ id: 't1', method, params }, context)
}

function resultOf(reply: WireReply): unknown {
  assert.ok('result' in reply, `expected a result frame, got ${JSON.stringify(reply)}`)
  return reply.result
}

function errorOf(reply: WireReply): { code: string; message: string } {
  assert.ok('error' in reply, `expected an error frame, got ${JSON.stringify(reply)}`)
  return reply.error
}

function codeIs(code: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof CuaProviderError && error.code === code
}

// ---- 公共前置（六语义方法共用，§5）----

describe('M4 dispatch：语义方法公共前置', () => {
  it('elementId 缺失/非字符串 → INVALID_ARGUMENT', async () => {
    const h = makeM4Harness()
    for (const params of [
      { appHandle: 'zenity', snapshotId: 's' },
      { appHandle: 'zenity', snapshotId: 's', elementId: '' },
      { appHandle: 'zenity', snapshotId: 's', elementId: 42 },
    ]) {
      const error = errorOf(await call(h.context, 'listActions', params))
      assert.equal(error.code, 'INVALID_ARGUMENT')
      assert.match(error.message, /elementId/)
    }
  })

  it('snapshotId 缺失 → INVALID_ARGUMENT', async () => {
    const h = makeM4Harness()
    const { elementId } = seedElement(h.ledger)
    const error = errorOf(await call(h.context, 'listActions', { appHandle: 'zenity', elementId }))
    assert.equal(error.code, 'INVALID_ARGUMENT')
    assert.match(error.message, /snapshotId/)
  })

  it('elementId 前缀 ≠ snapshotId → ELEMENT_UNRESOLVED', async () => {
    const h = makeM4Harness()
    const a = seedElement(h.ledger, { key: 'ka' })
    const b = seedElement(h.ledger, { key: 'kb' })
    const error = errorOf(
      await call(h.context, 'listActions', { appHandle: 'zenity', snapshotId: a.snapshotId, elementId: b.elementId }),
    )
    assert.equal(error.code, 'ELEMENT_UNRESOLVED')
    assert.match(error.message, /does not belong to snapshotId/)
  })

  it('快照过期（新 begin 后）→ STALE_SNAPSHOT', async () => {
    const h = makeM4Harness()
    const { snapshotId, elementId } = seedElement(h.ledger)
    h.ledger.begin(WINDOW_ADDRESS, 8, WINDOW_ADDRESS) // :2 成为 current。
    const error = errorOf(
      await call(h.context, 'listActions', { appHandle: 'zenity', snapshotId, elementId }),
    )
    assert.equal(error.code, 'STALE_SNAPSHOT')
    assert.match(error.message, new RegExp(`${WINDOW_ADDRESS}:2`))
  })

  it('坏格式 elementId → ELEMENT_UNRESOLVED', async () => {
    const h = makeM4Harness()
    const { snapshotId } = seedElement(h.ledger)
    const error = errorOf(
      await call(h.context, 'listActions', {
        appHandle: 'zenity',
        snapshotId,
        elementId: `${snapshotId}#abc`,
      }),
    )
    assert.equal(error.code, 'ELEMENT_UNRESOLVED')
  })

  it('appHandle 缺失 → INVALID_ARGUMENT（前置 1）', async () => {
    const h = makeM4Harness()
    const { snapshotId, elementId } = seedElement(h.ledger)
    const error = errorOf(
      await call(h.context, 'listActions', { snapshotId, elementId }),
    )
    assert.equal(error.code, 'INVALID_ARGUMENT')
    assert.match(error.message, /appHandle/)
  })
})

// ---- §5.1 listActions / §5.2 getActionSchema ----

describe('M4 dispatch：listActions / getActionSchema', () => {
  it('listActions：命中 → 桥返回 actions（bridgeId 透传）', async () => {
    const h = makeM4Harness()
    h.fake.actionsResult = ['Click', 'Press']
    const { snapshotId, elementId } = seedElement(h.ledger)
    const result = resultOf(
      await call(h.context, 'listActions', { appHandle: 'zenity', snapshotId, elementId }),
    )
    assert.deepEqual(result, ['Click', 'Press'])
    assert.deepEqual(h.fake.lastCall('listActions')?.args, ['r1:1'])
  })

  it('listActions：无 Action 接口 → 桥返回 []（不是错误帧）', async () => {
    const h = makeM4Harness()
    h.fake.actionsResult = []
    const { snapshotId, elementId } = seedElement(h.ledger)
    const result = resultOf(
      await call(h.context, 'listActions', { appHandle: 'zenity', snapshotId, elementId }),
    )
    assert.deepEqual(result, [])
  })

  it('listActions：桥 NOT_FOUND → ELEMENT_UNRESOLVED', async () => {
    const h = makeM4Harness()
    h.fake.errors.set('listActions', new AtspiBridgeError('NOT_FOUND', 'read r1 is no longer registered'))
    const { snapshotId, elementId } = seedElement(h.ledger)
    const error = errorOf(
      await call(h.context, 'listActions', { appHandle: 'zenity', snapshotId, elementId }),
    )
    assert.equal(error.code, 'ELEMENT_UNRESOLVED')
  })

  it('listActions：桥 TIMEOUT → ACCESSIBILITY_TIMEOUT', async () => {
    const h = makeM4Harness()
    h.fake.errors.set('listActions', new AtspiBridgeError('TIMEOUT', 'AT-SPI bridge listActions timed out after 5000ms'))
    const { snapshotId, elementId } = seedElement(h.ledger)
    const error = errorOf(
      await call(h.context, 'listActions', { appHandle: 'zenity', snapshotId, elementId }),
    )
    assert.equal(error.code, 'ACCESSIBILITY_TIMEOUT')
  })

  it('listActions：空桥（DISABLE）→ ACCESSIBILITY_UNAVAILABLE', async () => {
    const h = makeM4Harness()
    h.context.atspi = (await import('../../src/helper/atspi/client.ts')).createDisabledBridge('test')
    const { snapshotId, elementId } = seedElement(h.ledger)
    const error = errorOf(
      await call(h.context, 'listActions', { appHandle: 'zenity', snapshotId, elementId }),
    )
    assert.equal(error.code, 'ACCESSIBILITY_UNAVAILABLE')
  })

  it('getActionSchema：静态 schema（不经桥）且过 ActionSchemaResult parse', async () => {
    const h = makeM4Harness()
    const result = resultOf(await call(h.context, 'getActionSchema', { action: 'Click' }))
    assert.deepEqual(result, {
      type: 'object',
      properties: { argument: {} },
      required: [],
      additionalProperties: false,
    })
    // Host 协议校验（protocol.d.ts:825 ActionSchemaResult）必须通过。
    const parsed = ActionSchemaResult.parse(result)
    assert.equal(parsed.type, 'object')
    // 不经桥：无调用记录。
    assert.equal(h.fake.calls.length, 0)
  })

  it('getActionSchema：action 缺失 → INVALID_ARGUMENT', async () => {
    const h = makeM4Harness()
    const error = errorOf(await call(h.context, 'getActionSchema', {}))
    assert.equal(error.code, 'INVALID_ARGUMENT')
  })
})

// ---- §5.3 performAction / §5.4 invoke ----

describe('M4 dispatch：performAction / invoke', () => {
  it('performAction：action + string argument → 桥 doAction(element, action, argument)', async () => {
    const h = makeM4Harness()
    const { snapshotId, elementId } = seedElement(h.ledger)
    const result = resultOf(
      await call(h.context, 'performAction', {
        appHandle: 'zenity',
        snapshotId,
        elementId,
        action: 'Click',
        argument: 'hello',
      }),
    )
    assert.deepEqual(result, { dispatched: true })
    assert.deepEqual(h.fake.lastCall('doAction')?.args, [{ element: 'r1:1', action: 'Click', argument: 'hello' }])
  })

  it('performAction：number argument 透传（回退链在桥侧，§5.3）', async () => {
    const h = makeM4Harness()
    const { snapshotId, elementId } = seedElement(h.ledger)
    await call(h.context, 'performAction', {
      appHandle: 'zenity',
      snapshotId,
      elementId,
      action: 'SetValue',
      argument: 42,
    })
    assert.deepEqual(h.fake.lastCall('doAction')?.args, [{ element: 'r1:1', action: 'SetValue', argument: 42 }])
  })

  it('performAction：argument 省略 → doAction(element, action, undefined)', async () => {
    const h = makeM4Harness()
    const { snapshotId, elementId } = seedElement(h.ledger)
    await call(h.context, 'performAction', { appHandle: 'zenity', snapshotId, elementId, action: 'Click' })
    assert.deepEqual(h.fake.lastCall('doAction')?.args, [{ element: 'r1:1', action: 'Click', argument: undefined }])
  })

  it('performAction：桥 ACTION_NOT_FOUND → INVALID_ARGUMENT', async () => {
    const h = makeM4Harness()
    h.fake.errors.set('doAction', new AtspiBridgeError('ACTION_NOT_FOUND', 'action "Nope" not found; available: Click'))
    const { snapshotId, elementId } = seedElement(h.ledger)
    const error = errorOf(
      await call(h.context, 'performAction', {
        appHandle: 'zenity',
        snapshotId,
        elementId,
        action: 'Nope',
      }),
    )
    assert.equal(error.code, 'INVALID_ARGUMENT')
    assert.match(error.message, /available: Click/)
  })

  it('performAction：桥 ELEMENT_GONE → ELEMENT_UNRESOLVED', async () => {
    const h = makeM4Harness()
    h.fake.errors.set('doAction', new AtspiBridgeError('ELEMENT_GONE', 'element r1:1 is defunct'))
    const { snapshotId, elementId } = seedElement(h.ledger)
    const error = errorOf(
      await call(h.context, 'performAction', { appHandle: 'zenity', snapshotId, elementId, action: 'Click' }),
    )
    assert.equal(error.code, 'ELEMENT_UNRESOLVED')
  })

  it('invoke：action 省略 → 桥 doAction(element)（默认动作 index 0）', async () => {
    const h = makeM4Harness()
    const { snapshotId, elementId } = seedElement(h.ledger)
    const result = resultOf(
      await call(h.context, 'invoke', { appHandle: 'zenity', snapshotId, elementId }),
    )
    assert.deepEqual(result, { dispatched: true })
    assert.deepEqual(h.fake.lastCall('doAction')?.args, [{ element: 'r1:1', action: undefined, argument: undefined }])
  })

  it('invoke：无 Action/无动作 → {dispatched:false}（不是错误帧）', async () => {
    const h = makeM4Harness()
    h.fake.doActionResult = { dispatched: false }
    const { snapshotId, elementId } = seedElement(h.ledger)
    const result = resultOf(await call(h.context, 'invoke', { appHandle: 'zenity', snapshotId, elementId }))
    assert.deepEqual(result, { dispatched: false })
  })
})

// ---- §5.5 setValue / §5.6 selectText ----

describe('M4 dispatch：setValue / selectText', () => {
  it('setValue：非 string value → INVALID_ARGUMENT（AT-SPI EditableText 只收 string）', async () => {
    const h = makeM4Harness()
    const { snapshotId, elementId } = seedElement(h.ledger)
    for (const value of [42, null, true, {}]) {
      const error = errorOf(
        await call(h.context, 'setValue', { appHandle: 'zenity', snapshotId, elementId, value }),
      )
      assert.equal(error.code, 'INVALID_ARGUMENT')
      assert.match(error.message, /setValue requires a string value/)
    }
    assert.equal(h.fake.calls.filter((c) => c.method === 'setValue').length, 0, '类型校验在桥调用之前')
  })

  it('setValue：string → 桥 setValue(element, value)', async () => {
    const h = makeM4Harness()
    const { snapshotId, elementId } = seedElement(h.ledger)
    const result = resultOf(
      await call(h.context, 'setValue', { appHandle: 'zenity', snapshotId, elementId, value: 'hello' }),
    )
    assert.deepEqual(result, { dispatched: true })
    assert.deepEqual(h.fake.lastCall('setValue')?.args, [{ element: 'r1:1', value: 'hello' }])
  })

  it('setValue：无 EditableText 接口 → {dispatched:false}（不是错误帧）', async () => {
    const h = makeM4Harness()
    h.fake.setValueResult = { dispatched: false }
    const { snapshotId, elementId } = seedElement(h.ledger)
    const result = resultOf(
      await call(h.context, 'setValue', { appHandle: 'zenity', snapshotId, elementId, value: 'x' }),
    )
    assert.deepEqual(result, { dispatched: false })
  })

  it('setValue：桥 INVALID_ARGUMENT → INVALID_ARGUMENT 透传', async () => {
    const h = makeM4Harness()
    h.fake.errors.set(
      'setValue',
      new AtspiBridgeError('INVALID_ARGUMENT', 'element exposes AtspiValue but not AtspiEditableText'),
    )
    const { snapshotId, elementId } = seedElement(h.ledger)
    const error = errorOf(
      await call(h.context, 'setValue', { appHandle: 'zenity', snapshotId, elementId, value: 'x' }),
    )
    assert.equal(error.code, 'INVALID_ARGUMENT')
  })

  it('selectText：合法参数 → 桥 selectText(element, {text,prefix,suffix,selectionType})', async () => {
    const h = makeM4Harness()
    const { snapshotId, elementId } = seedElement(h.ledger)
    const result = resultOf(
      await call(h.context, 'selectText', {
        appHandle: 'zenity',
        snapshotId,
        elementId,
        text: 'world',
        prefix: 'hello ',
        suffix: '!',
        selectionType: 'text',
      }),
    )
    assert.deepEqual(result, { dispatched: true })
    assert.deepEqual(h.fake.lastCall('selectText')?.args, [
      {
        element: 'r1:1',
        params: { text: 'world', prefix: 'hello ', suffix: '!', selectionType: 'text' },
      },
    ])
  })

  it('selectText：selectionType 非法 → INVALID_ARGUMENT', async () => {
    const h = makeM4Harness()
    const { snapshotId, elementId } = seedElement(h.ledger)
    const error = errorOf(
      await call(h.context, 'selectText', {
        appHandle: 'zenity',
        snapshotId,
        elementId,
        text: 'x',
        selectionType: 'caret',
      }),
    )
    assert.equal(error.code, 'INVALID_ARGUMENT')
    assert.match(error.message, /selectionType/)
  })

  it('selectText：text 缺失 → INVALID_ARGUMENT', async () => {
    const h = makeM4Harness()
    const { snapshotId, elementId } = seedElement(h.ledger)
    const error = errorOf(
      await call(h.context, 'selectText', { appHandle: 'zenity', snapshotId, elementId }),
    )
    assert.equal(error.code, 'INVALID_ARGUMENT')
  })

  it('selectText：桥 UNSUPPORTED_INTERFACE → INVALID_ARGUMENT（无键盘回退，设计使然）', async () => {
    const h = makeM4Harness()
    h.fake.errors.set(
      'selectText',
      new AtspiBridgeError('UNSUPPORTED_INTERFACE', 'element does not implement AtspiText'),
    )
    const { snapshotId, elementId } = seedElement(h.ledger)
    const error = errorOf(
      await call(h.context, 'selectText', { appHandle: 'zenity', snapshotId, elementId, text: 'x' }),
    )
    assert.equal(error.code, 'INVALID_ARGUMENT')
    assert.match(error.message, /keyboard fallback is disabled by design/)
  })

  it('selectText：桥 INVALID_ARGUMENT（文本未找到）→ INVALID_ARGUMENT 透传', async () => {
    const h = makeM4Harness()
    h.fake.errors.set(
      'selectText',
      new AtspiBridgeError('INVALID_ARGUMENT', 'selectText: text not found in element contents'),
    )
    const { snapshotId, elementId } = seedElement(h.ledger)
    const error = errorOf(
      await call(h.context, 'selectText', { appHandle: 'zenity', snapshotId, elementId, text: 'x' }),
    )
    assert.equal(error.code, 'INVALID_ARGUMENT')
    assert.match(error.message, /text not found/)
  })
})

// ---- §5.7 mouseMove / click elementId 全链 ----

describe('M4 dispatch：mouseMove/click elementId（§5.7）', () => {
  const EXTENTS: AtspiRect = { x: 200, y: 150, w: 100, h: 40 }

  it('mouseMove：extents 中心 +0.5px（窗口相对）→ InputController 加窗口原点 → 全局注入点', async () => {
    const h = makeM4Harness()
    h.fake.extentsResult = EXTENTS
    const { snapshotId, elementId } = seedElement(h.ledger)
    const result = resultOf(
      await call(h.context, 'mouseMove', {
        appHandle: 'zenity',
        snapshotId,
        elementId,
      }),
    )
    assert.deepEqual(result, {
      dispatched: true,
      foregroundChanged: null,
      hoverRoute: 'system-pointer',
      systemPointerMoved: true,
    })
    // extents 为窗口相对矩形：中心 = (200+50+0.5, 150+20+0.5) = (250.5, 170.5)
    // → dispatch 直接交给 InputController（不再减窗口 bounds）
    // → InputController 加窗口原点 (100,50) → 全局注入点 (350.5, 220.5)。
    const moveTo = h.pointerCalls.find((c) => c.call === 'moveTo')
    assert.ok(moveTo !== undefined)
    assert.equal(moveTo.x, 350.5)
    assert.equal(moveTo.y, 220.5)
    assert.deepEqual(moveTo.box, UNION_BOX)
    assert.ok(h.pointerCalls.some((c) => c.call === 'nudgeFocus'))
    assert.deepEqual(h.fake.lastCall('getExtents')?.args, ['r1:1'])
  })

  it('mouseMove：dispatch 交给 InputController 的点 = extents 中心（窗口相对，不减窗口 bounds）', async () => {
    const h = makeM4Harness()
    h.fake.extentsResult = EXTENTS
    const seen: Array<Record<string, unknown>> = []
    h.context.input = {
      mouseMove: async (params: Record<string, unknown>) => {
        seen.push(params)
        return {
          dispatched: true,
          foregroundChanged: null,
          hoverRoute: 'system-pointer',
          systemPointerMoved: true,
        }
      },
    } as unknown as InputController
    const { snapshotId, elementId } = seedElement(h.ledger)
    const result = resultOf(
      await call(h.context, 'mouseMove', {
        appHandle: 'zenity',
        snapshotId,
        elementId,
      }),
    )
    assert.deepEqual(result, {
      dispatched: true,
      foregroundChanged: null,
      hoverRoute: 'system-pointer',
      systemPointerMoved: true,
    })
    // 直接断言：返回的输入点 = extents 中心（窗口相对）。窗口 bounds 原点
    // (100,50) 由 InputController 注入时刻自加，不出现在这里。
    assert.equal(seen.length, 1)
    assert.equal(seen[0].x, 250.5)
    assert.equal(seen[0].y, 170.5)
    assert.equal(seen[0].windowId, WINDOW_ADDRESS)
  })

  it('mouseMove：getExtents UNSUPPORTED_INTERFACE → ELEMENT_UNRESOLVED', async () => {
    const h = makeM4Harness()
    h.fake.errors.set(
      'getExtents',
      new AtspiBridgeError('UNSUPPORTED_INTERFACE', 'element does not implement AtspiComponent'),
    )
    const { snapshotId, elementId } = seedElement(h.ledger)
    const error = errorOf(
      await call(h.context, 'mouseMove', { appHandle: 'zenity', snapshotId, elementId }),
    )
    assert.equal(error.code, 'ELEMENT_UNRESOLVED')
    assert.match(error.message, /no accessible component extents/)
  })

  it('mouseMove：零尺寸 extents → ELEMENT_UNRESOLVED', async () => {
    const h = makeM4Harness()
    h.fake.extentsResult = { x: 0, y: 0, w: 0, h: 10 }
    const { snapshotId, elementId } = seedElement(h.ledger)
    const error = errorOf(
      await call(h.context, 'mouseMove', { appHandle: 'zenity', snapshotId, elementId }),
    )
    assert.equal(error.code, 'ELEMENT_UNRESOLVED')
    assert.match(error.message, /no on-screen extents/)
  })

  it('mouseMove：桥 TIMEOUT → ACCESSIBILITY_TIMEOUT', async () => {
    const h = makeM4Harness()
    h.fake.errors.set('getExtents', new AtspiBridgeError('TIMEOUT', 'getExtents timed out'))
    const { snapshotId, elementId } = seedElement(h.ledger)
    const error = errorOf(
      await call(h.context, 'mouseMove', { appHandle: 'zenity', snapshotId, elementId }),
    )
    assert.equal(error.code, 'ACCESSIBILITY_TIMEOUT')
  })

  it('click：report 模式 + 遮挡 layer → WINDOW_OBSCURED（namespace + level 入 message）', async () => {
    const h = makeM4Harness({
      layers: [
        { namespace: 'wayland:dconf', level: 2, geometry: { x: 200, y: 100, w: 200, h: 200 }, pid: 0, alpha: 1 },
      ],
      occlusionMode: 'report',
    })
    h.fake.extentsResult = EXTENTS
    const { snapshotId, elementId } = seedElement(h.ledger)
    const error = errorOf(
      await call(h.context, 'click', { appHandle: 'zenity', snapshotId, elementId }),
    )
    assert.equal(error.code, 'WINDOW_OBSCURED')
    assert.match(error.message, /wayland:dconf/)
    assert.match(error.message, /level 2/)
    // 门控在指针动作之前：无 buttonDown。
    assert.equal(h.pointerCalls.filter((c) => c.call === 'buttonDown').length, 0)
  })

  it('click：allow 模式 → 遮挡也放行（dispatched）', async () => {
    const h = makeM4Harness({
      layers: [
        { namespace: 'wayland:dconf', level: 2, geometry: { x: 200, y: 100, w: 200, h: 200 }, pid: 0, alpha: 1 },
      ],
      occlusionMode: 'allow',
    })
    h.fake.extentsResult = EXTENTS
    const { snapshotId, elementId } = seedElement(h.ledger)
    const result = resultOf(
      await call(h.context, 'click', { appHandle: 'zenity', snapshotId, elementId }),
    )
    assert.deepEqual(result, { dispatched: true })
    assert.ok(h.pointerCalls.some((c) => c.call === 'buttonDown'))
  })

  it('click：report 模式无遮挡 → 放行', async () => {
    const h = makeM4Harness({ occlusionMode: 'report' })
    h.fake.extentsResult = EXTENTS
    const { snapshotId, elementId } = seedElement(h.ledger)
    const result = resultOf(
      await call(h.context, 'click', { appHandle: 'zenity', snapshotId, elementId }),
    )
    assert.deepEqual(result, { dispatched: true })
  })

  it('click：快照期窗口已消失 → WINDOW_UNRESOLVED', async () => {
    const h = makeM4Harness()
    h.fake.extentsResult = EXTENTS
    // 快照挂在不在当前状态里的窗口上。
    const { snapshotId, elementId } = seedElement(h.ledger, { key: '0xdead', windowId: '0xdead' })
    const error = errorOf(
      await call(h.context, 'click', { appHandle: 'zenity', snapshotId, elementId }),
    )
    assert.equal(error.code, 'WINDOW_UNRESOLVED')
    assert.match(error.message, /0xdead/)
  })

  it('click：elementId 路径 clickCount 校验（非 1/2 → INVALID_ARGUMENT）', async () => {
    const h = makeM4Harness()
    h.fake.extentsResult = EXTENTS
    const { snapshotId, elementId } = seedElement(h.ledger)
    const error = errorOf(
      await call(h.context, 'click', { appHandle: 'zenity', snapshotId, elementId, clickCount: 3 }),
    )
    assert.equal(error.code, 'INVALID_ARGUMENT')
  })
})

// ---- §4.4/§4.5 getState 窗口级 AT-SPI 树 + 合成回退 ----

function atspiFixture(): FakeAtspi {
  const fake = new FakeAtspi()
  fake.apps = [{ name: 'zenity', pid: 4242, childCount: 3 }]
  fake.framesByApp.set('zenity', [
    { index: 0, title: 'A Modal Dialog', role: 'frame', childCount: 2 },
  ])
  fake.readTreeResult = {
    readId: 'r1',
    nodes: [
      { n: 1, role: 'frame', name: 'A Modal Dialog', depth: 0, targetable: true },
      { n: 2, role: 'label', name: 'Hello', depth: 1, targetable: true },
      { n: 3, role: 'push button', name: 'OK', depth: 1, targetable: true },
      { n: 4, role: 'push button', name: 'Cancel', depth: 1, targetable: false, reason: 'offscreen' },
    ],
    truncated: false,
    depthTruncated: false,
    unreadable: 0,
    visited: 4,
  }
  return fake
}

describe('M4 dispatch：getState 窗口级 AT-SPI（§4.4）', () => {
  it('命中：树含 elementId 行 + 不可目标行；账本元素表落地；回显字段齐全', async () => {
    const h = makeM4Harness()
    h.fake = atspiFixture()
    h.context.atspi = h.fake
    const reply = await call(h.context, 'getState', { appHandle: 'zenity', windowId: WINDOW_ADDRESS })
    const result = resultOf(reply) as {
      appHandle: string
      windowId: string
      focusedWindowId: string | null
      snapshotId: string
      tree: string
      truncated: boolean
      hasUnreadableElements: boolean
      windows: unknown[]
    }
    assert.equal(result.appHandle, 'zenity')
    assert.equal(result.windowId, WINDOW_ADDRESS)
    assert.equal(result.focusedWindowId, WINDOW_ADDRESS)
    assert.equal(result.snapshotId, `${WINDOW_ADDRESS}:1`)
    assert.equal(result.truncated, false)
    assert.equal(result.hasUnreadableElements, false)
    // AT-SPI 树行（头部行由 buildWindowStateLines 提供，这里只断言树体）。
    assert.ok(result.tree.includes(`[${result.snapshotId}#1] frame "A Modal Dialog"`), result.tree)
    assert.ok(result.tree.includes(`[${result.snapshotId}#3] push button "OK"`), result.tree)
    assert.ok(result.tree.includes('· push button "Cancel" (offscreen)'), result.tree)
    // 元素表：resolveElement 命中，bridgeId = readId:n。
    const resolved = h.ledger.resolveElement(`${result.snapshotId}#3`)
    assert.equal(resolved.element.bridgeId, 'r1:3')
    // 桥调用链：listApps → listFrames → readTree（frame 0，maxNodes=min(2000,800)=800）。
    assert.ok(h.fake.calls.some((c) => c.method === 'listApps'))
    assert.deepEqual(h.fake.lastCall('listFrames')?.args, ['zenity'])
    assert.deepEqual(h.fake.lastCall('readTree')?.args, [
      { app: 'zenity', frame: 0, maxNodes: 800, maxDepth: 25, details: false, includeMenus: false },
    ])
  })

  it('maxNodes 预算：maxElements < 800 → min(maxElements, 800)', async () => {
    const h = makeM4Harness()
    h.fake = atspiFixture()
    h.context.atspi = h.fake
    await call(h.context, 'getState', { appHandle: 'zenity', windowId: WINDOW_ADDRESS, maxElements: 100 })
    const params = h.fake.lastCall('readTree')?.args[0] as ReadTreeParams
    assert.equal(params.maxNodes, 100)
  })

  it('details=true → 树含标识符段（extents/actions/value）', async () => {
    const h = makeM4Harness()
    h.fake = atspiFixture()
    h.fake.readTreeResult.nodes = [
      {
        n: 1,
        role: 'push button',
        name: 'OK',
        depth: 0,
        targetable: true,
        extents: { x: 200, y: 150, w: 100, h: 40 },
        actions: ['Click'],
        value: '',
        description: 'the OK button',
      },
    ]
    h.context.atspi = h.fake
    const result = resultOf(
      await call(h.context, 'getState', {
        appHandle: 'zenity',
        windowId: WINDOW_ADDRESS,
        details: true,
      }),
    ) as { tree: string; snapshotId: string }
    assert.ok(
      result.tree.includes('at 200,150 100x40 actions=[Click] value="" desc="the OK button"'),
      result.tree,
    )
  })

  it('unreadable > 0 → hasUnreadableElements true', async () => {
    const h = makeM4Harness()
    h.fake = atspiFixture()
    h.fake.readTreeResult.unreadable = 1
    h.context.atspi = h.fake
    const result = resultOf(
      await call(h.context, 'getState', { appHandle: 'zenity', windowId: WINDOW_ADDRESS }),
    ) as { hasUnreadableElements: boolean }
    assert.equal(result.hasUnreadableElements, true)
  })

  it('节点预算截断 || 深度截断 → truncated true', async () => {
    const h = makeM4Harness()
    h.fake = atspiFixture()
    h.fake.readTreeResult.truncated = true
    h.context.atspi = h.fake
    const r1 = resultOf(
      await call(h.context, 'getState', { appHandle: 'zenity', windowId: WINDOW_ADDRESS }),
    ) as { truncated: boolean }
    assert.equal(r1.truncated, true)

    const h2 = makeM4Harness()
    h2.fake = atspiFixture()
    h2.fake.readTreeResult.depthTruncated = true
    h2.context.atspi = h2.fake
    const r2 = resultOf(
      await call(h2.context, 'getState', { appHandle: 'zenity', windowId: WINDOW_ADDRESS }),
    ) as { truncated: boolean }
    assert.equal(r2.truncated, true)
  })

  it('P6: 元素预算截断 → 树末尾追加注记行（N=有效预算）；仅深度截断不追加', async () => {
    // 缺省 maxElements=2000 → N 取硬帽 800。
    const h = makeM4Harness()
    h.fake = atspiFixture()
    h.fake.readTreeResult.truncated = true
    h.context.atspi = h.fake
    const r1 = resultOf(
      await call(h.context, 'getState', { appHandle: 'zenity', windowId: WINDOW_ADDRESS }),
    ) as { tree: string; truncated: boolean }
    assert.equal(r1.truncated, true)
    assert.ok(
      r1.tree.endsWith(
        '(tree truncated at 800 elements; read a narrower target or raise maxElements to see more)',
      ),
      '树末尾应为截断注记行（N=800）',
    )

    // 显式 maxElements=5 → N=5。
    const h2 = makeM4Harness()
    h2.fake = atspiFixture()
    h2.fake.readTreeResult.truncated = true
    h2.context.atspi = h2.fake
    const r2 = resultOf(
      await call(h2.context, 'getState', {
        appHandle: 'zenity',
        windowId: WINDOW_ADDRESS,
        maxElements: 5,
      }),
    ) as { tree: string }
    assert.ok(
      r2.tree.endsWith(
        '(tree truncated at 5 elements; read a narrower target or raise maxElements to see more)',
      ),
      '树末尾应为截断注记行（N=5）',
    )

    // 仅 depthTruncated → truncated true，但不追加注记（不编造）。
    const h3 = makeM4Harness()
    h3.fake = atspiFixture()
    h3.fake.readTreeResult.depthTruncated = true
    h3.context.atspi = h3.fake
    const r3 = resultOf(
      await call(h3.context, 'getState', { appHandle: 'zenity', windowId: WINDOW_ADDRESS }),
    ) as { tree: string; truncated: boolean }
    assert.equal(r3.truncated, true)
    assert.ok(!r3.tree.includes('tree truncated at'), '仅深度截断不应追加注记')
  })

  it('无候选 app → 合成回退（hasUnreadableElements true，桥只调 listApps）', async () => {
    const h = makeM4Harness()
    h.fake.apps = []
    h.context.atspi = h.fake
    const result = resultOf(
      await call(h.context, 'getState', { appHandle: 'zenity', windowId: WINDOW_ADDRESS }),
    ) as { tree: string; hasUnreadableElements: boolean }
    assert.equal(result.hasUnreadableElements, true)
    assert.ok(!result.tree.includes('#1] frame'), '合成树不应含 AT-SPI elementId 行')
    assert.deepEqual(
      h.fake.calls.map((c) => c.method),
      ['listApps'],
    )
  })

  it('match 无命中（frame title 全不匹配且多 frame）→ 合成回退', async () => {
    const h = makeM4Harness()
    h.fake = atspiFixture()
    h.fake.framesByApp.set('zenity', [
      { index: 0, title: 'Other One', role: 'frame', childCount: 1 },
      { index: 1, title: 'Other Two', role: 'frame', childCount: 1 },
    ])
    h.context.atspi = h.fake
    const result = resultOf(
      await call(h.context, 'getState', { appHandle: 'zenity', windowId: WINDOW_ADDRESS }),
    ) as { hasUnreadableElements: boolean }
    assert.equal(result.hasUnreadableElements, true)
    assert.equal(h.fake.calls.filter((c) => c.method === 'readTree').length, 0)
  })

  it('桥异常（AtspiBridgeError）→ 合成回退，getState 不失败', async () => {
    const h = makeM4Harness()
    h.fake = atspiFixture()
    h.fake.errors.set('listApps', new AtspiBridgeError('BRIDGE_INTERNAL', 'bridge died'))
    h.context.atspi = h.fake
    const result = resultOf(
      await call(h.context, 'getState', { appHandle: 'zenity', windowId: WINDOW_ADDRESS }),
    ) as { hasUnreadableElements: boolean; snapshotId: string }
    assert.equal(result.hasUnreadableElements, true)
    assert.equal(result.snapshotId, `${WINDOW_ADDRESS}:1`, '回退路径仍铸造快照')
  })

  it('非桥错误 → 上抛（HELPER_INTERNAL_ERROR）', async () => {
    const h = makeM4Harness()
    h.fake = atspiFixture()
    h.fake.errors.set('listApps', new Error('boom'))
    h.context.atspi = h.fake
    const error = errorOf(await call(h.context, 'getState', { appHandle: 'zenity', windowId: WINDOW_ADDRESS }))
    assert.equal(error.code, 'HELPER_INTERNAL_ERROR')
  })

  it('available=false（空桥/冷却）→ 直接合成，不触桥', async () => {
    const h = makeM4Harness()
    h.fake = atspiFixture()
    h.fake.availableValue = false
    h.context.atspi = h.fake
    const result = resultOf(
      await call(h.context, 'getState', { appHandle: 'zenity', windowId: WINDOW_ADDRESS }),
    ) as { hasUnreadableElements: boolean }
    assert.equal(result.hasUnreadableElements, true)
    assert.equal(h.fake.calls.length, 0)
  })

  it('app 级（windowId 省略）→ 恒合成，不触桥', async () => {
    const h = makeM4Harness()
    h.fake = atspiFixture()
    h.context.atspi = h.fake
    const result = resultOf(
      await call(h.context, 'getState', { appHandle: 'zenity' }),
    ) as { windowId: null; snapshotId: string; hasUnreadableElements: boolean }
    assert.equal(result.windowId, null)
    assert.equal(result.snapshotId, 'app:zenity:1')
    assert.equal(result.hasUnreadableElements, true)
    assert.equal(h.fake.calls.length, 0)
  })

  it('windowId 不在当前窗口列表 → WINDOW_UNRESOLVED', async () => {
    const h = makeM4Harness()
    const error = errorOf(
      await call(h.context, 'getState', { appHandle: 'zenity', windowId: '0xnosuch' }),
    )
    assert.equal(error.code, 'WINDOW_UNRESOLVED')
    assert.match(error.message, /re-read the window list/)
  })
})
