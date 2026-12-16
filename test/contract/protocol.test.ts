// M5 契约测试（m5-spec §8.1 C1-C5；D14：pnpm test 同跑 unit+contract）。
//
// 目的：证明 helper 的声明面（backend.ts 的 25 method / capabilities）与
// 返回值逐方法过 Host 侧 zod schema（@deepseek-ai/dsh-cua/protocol 导出 +
// Host index.js 内联 schema 的镜像）。
//
// 两个实现取舍（偏离规格处，报告里说明）：
// 1. C1 的 M5_METHODS 不从 src/backend.ts 直接 import——backend.ts 属插件树
//    （tsc 构建，相对 import 必须 .js 后缀，tsconfig.build.json
//    allowImportingTsExtensions:false），node type-stripping 解析 './channel.js'
//    会失败（无 .js 产物）。改为读 backend.ts 源码提取 M5_METHODS 数组字面量，
//    与自建 EXPECTED_25（规格 §2.2，照 protocol.ts:63-102）逐字符串比对。
// 2. C2/C4 的 Host 内联 schema（heldInputs、systemPermissions windows 分支、
//    applicationIcons record、openPermissionSettings、ApplicationAuthorizationResult）
//    不在包导出面（lib/index.js 内部 const）。zod 也非本包直接依赖（pnpm 严格
//    node_modules，零新依赖约束）——经 createRequire 从 dsh-cua 自身依赖树解析
//    zod（与 Host 同版本 4.x），镜像定义逐字段照抄（标注来源行号）。
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { describe, it } from 'node:test'

import {
  ActionNamesResult,
  ActionResult,
  ActionSchemaResult,
  AppResult,
  ApplicationIcon,
  AppsResult,
  CapabilitiesResult,
  HoverResult,
  NativeAppsResult,
  NativeOnlyOperations,
  NativeResourceParameters,
  NativeScreenshotResult,
  Request,
  ShowResult,
  StateResult,
  SystemInputRequest,
  WindowsResult,
} from '@deepseek-ai/dsh-cua/protocol'

// ---- zod（从 dsh-cua 依赖树解析，不新增依赖）----
// 单个显式 any：zod 非本包直接依赖（pnpm 严格 node_modules），类型无法静态解析；
// 运行时与 Host 同源（同一 .pnpm/zod 实例）。镜像 schema 的保真靠逐字段照抄 + 来源行号。
const nodeRequire = createRequire(import.meta.url)
const zodPath = nodeRequire.resolve('zod', {
  paths: [dirname(nodeRequire.resolve('@deepseek-ai/dsh-cua/protocol'))],
})
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const { z } = (await import(zodPath)) as { z: any }

// ---- Host 内联 schema 镜像（来源行号标注）----

/** Host held-inputs 条目（lib/index.js:696-720，held-inputs.ts:9-13）。 */
const heldInputs = z.array(
  z.discriminatedUnion('kind', [
    z.object({
      appHandle: z.string(),
      mode: z.enum(['application', 'window', 'system']),
      kind: z.literal('key'),
      key: z.string(),
      windowId: z.string().optional(),
    }),
    z.object({
      appHandle: z.string(),
      mode: z.enum(['application', 'window', 'system']),
      kind: z.literal('mouse'),
      button: z.enum(['left', 'right', 'middle']),
      windowId: z.string(),
    }),
  ]),
)

/** Host 应用授权记录（lib/index.js:1236-1242；getApp 回执再 extend persistable，:3675）。 */
const applicationAuthorization = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  name: z.string(),
  executablePath: z.string().min(1).optional(),
  iconPath: z.string().min(1).optional(),
})
const getAppAuthorization = applicationAuthorization.extend({ persistable: z.boolean().optional() })

/** Host 权限状态（lib/index.js:2379-2398 windows 分支；permissionProcess :2371-2374）。 */
const systemPermissionsWindows = z.object({
  platform: z.literal('windows'),
  sessionLocked: z.boolean().nullable(),
  captureAvailable: z.boolean(),
  elevated: z.boolean(),
  helper: z.object({ path: z.string().optional(), name: z.string().optional() }),
})

/** Host applicationIcons 回执（lib/index.js:2788-2795：z.record(z.string(), ApplicationIcon)）。 */
const applicationIconsResult = z.record(z.string(), ApplicationIcon)

/** Host openPermissionSettings 回执（access.ts:282-286 镜像）。 */
const openPermissionSettingsResult = z.object({ opened: z.literal(true) })

/** Host activate 回执（lib/index.js:3363 ReportedWindow：windowId nullish + catchall json）。 */
const reportedWindow = z.object({ windowId: z.string().min(1).nullish() }).catchall(z.json())

// ---- 规格 §2.2 自建 25 名字列表（照 protocol.ts:63-102 discriminatedUnion 成员）----
const EXPECTED_25 = [
  'getCapabilities',
  'listApps',
  'findApps',
  'getApp',
  'launchApp',
  'activate',
  'show',
  'listWindows',
  'getState',
  'listActions',
  'getActionSchema',
  'performAction',
  'invoke',
  'toggleMouse',
  'mouseMove',
  'click',
  'setValue',
  'selectText',
  'typeText',
  'paste',
  'pressKey',
  'sendKeyEvent',
  'scroll',
  'drag',
  'screenshot',
] as const

/** 1x1 透明 PNG（规范 base64）。 */
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

/** 从 backend.ts 源码提取 M5_METHODS 数组字面量（见文件头取舍 1）。 */
function declaredMethods(): string[] {
  const source = readFileSync(new URL('../../src/backend.ts', import.meta.url), 'utf8')
  const block = source.match(/export const M5_METHODS[^=]*=\s*\[([\s\S]*?)\]/)
  assert.ok(block !== null, 'backend.ts 未找到 M5_METHODS 声明')
  return [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1] as string)
}

describe('C1 — 25 method 名一致性（m5-spec §8.1）', () => {
  it('backend M5_METHODS 与协议 25 逐字符串相等（排序后 deepStrictEqual）', () => {
    const declared = declaredMethods()
    assert.equal(declared.length, 25, `M5_METHODS 应 25 项，实际 ${declared.length}`)
    assert.deepStrictEqual([...declared].sort(), [...EXPECTED_25].sort())
  })

  it('getHeldInputs/releaseHeldInputs 不在声明面（native-only，protocol.ts:122-128）', () => {
    const declared = declaredMethods()
    assert.ok(!declared.includes('getHeldInputs'))
    assert.ok(!declared.includes('releaseHeldInputs'))
    // Host 侧也拒绝它们走模型面 Request（strict discriminatedUnion）。
    assert.equal(Request.safeParse({ method: 'getHeldInputs', params: {} }).success, false)
    assert.equal(Request.safeParse({ method: 'releaseHeldInputs', params: {} }).success, false)
    assert.equal(Request.safeParse({ method: 'bogusMethod', params: {} }).success, false)
  })

  it('M5_CAPABILITIES.methods 引用 M5_METHODS（声明与能力面同源）', () => {
    const source = readFileSync(new URL('../../src/backend.ts', import.meta.url), 'utf8')
    assert.match(source, /methods:\s*\[\.\.\.M5_METHODS\]/)
  })
})

describe('C2 — 每 method 代表性返回过 Host schema（m5-spec §8.1）', () => {
  it('getCapabilities → CapabilitiesResult（静态面 + 运行时 permissions/sessionLocked）', () => {
    const result = {
      platform: 'linux',
      permissions: { accessibility: true, screenRecording: true },
      appLevelAccessibility: true,
      systemInput: true,
      keyboard: ['window'],
      sessionLocked: null,
      methods: [...EXPECTED_25],
      coordinateSpace: 'screenshot-pixels',
      browser: false,
    }
    CapabilitiesResult.parse(result)
  })

  it('listApps/findApps → AppsResult + NativeAppsResult', () => {
    const rows = [
      { id: 'firefox', identity: 'firefox', displayName: 'Firefox', name: 'Firefox', isRunning: true, pid: 1234 },
      { id: 'class:Alacritty', identity: null, displayName: 'Alacritty', name: 'Alacritty', isRunning: false },
    ]
    AppsResult.parse(rows)
    NativeAppsResult.parse(rows)
  })

  it('getApp → AppResult + authorization（ApplicationAuthorizationResult.extend({persistable?})）', () => {
    const result = {
      appHandle: 'firefox',
      name: 'Firefox',
      running: true,
      authorization: { id: 'a'.repeat(64), name: 'Firefox', persistable: false },
    }
    AppResult.parse(result)
    getAppAuthorization.parse(result.authorization)
    // authorization.id 非 64 位小写 hex → Host parse 抛（稳定性键约束）。
    assert.equal(getAppAuthorization.safeParse({ id: 'not-a-hash', name: 'x' }).success, false)
  })

  it('launchApp → ActionResult 且 AppResult（D1 超集）', () => {
    const result = { appHandle: 'firefox', name: 'Firefox', running: true, dispatched: true, foregroundChanged: null }
    ActionResult.parse(result)
    AppResult.parse(result)
  })

  it('activate → ReportedWindow（catchall json 容纳 dispatched/foregroundChanged）', () => {
    reportedWindow.parse({ dispatched: true, foregroundChanged: true, windowId: '0xaaa' })
    reportedWindow.parse({ dispatched: true, foregroundChanged: null, windowId: null })
  })

  it('show → ShowResult', () => {
    ShowResult.parse({ dispatched: true, windowId: '0xaaa', foregroundChanged: false })
    ShowResult.parse({ dispatched: true, windowId: null, foregroundChanged: null })
  })

  it('listWindows → WindowsResult', () => {
    WindowsResult.parse([
      {
        windowId: '0xaaa',
        appName: 'firefox',
        title: 'Mozilla Firefox',
        bounds: { x: 100, y: 50, width: 800, height: 600 },
        isOnScreen: true,
        onCurrentSpace: true,
      },
    ])
  })

  it('getState → StateResult', () => {
    StateResult.parse({
      appHandle: 'firefox',
      windowId: '0xaaa',
      snapshotId: 'app:firefox:1',
      tree: '[app:firefox:1#1] frame "Firefox"',
      windows: [],
      truncated: false,
      hasUnreadableElements: true,
    })
  })

  it('listActions → ActionNamesResult；getActionSchema → ActionSchemaResult', () => {
    ActionNamesResult.parse(['click', 'activate'])
    ActionSchemaResult.parse({
      type: 'object',
      properties: { argument: {} },
      required: [],
      additionalProperties: false,
    })
  })

  it('performAction/invoke → ActionResult', () => {
    ActionResult.parse({ dispatched: true })
    ActionResult.parse({ dispatched: true, foregroundChanged: false })
  })

  it('mouseMove → HoverResult；toggleMouse/click/drag/scroll/setValue/selectText → ActionResult', () => {
    HoverResult.parse({ dispatched: true, hoverRoute: 'system-pointer', systemPointerMoved: true })
    HoverResult.parse({ dispatched: true, hoverRoute: 'accessibility', systemPointerMoved: false, foregroundChanged: null })
    for (const result of [{ dispatched: true }, { dispatched: true, foregroundChanged: null }]) {
      ActionResult.parse(result)
    }
  })

  it('screenshot → NativeScreenshotResult（window-points；Host index.ts:422 用它解析）', () => {
    NativeScreenshotResult.parse({
      mimeType: 'image/png',
      data: PNG_1X1,
      pixelWidth: 1,
      pixelHeight: 1,
      windowId: '0xaaa',
      bounds: { x: 100, y: 50, width: 800, height: 600 },
      coordinateSpace: 'window-points',
    })
    // window-pixels 也合法；screenshot-pixels（模型面字面量）不是 native 回执形态。
    assert.equal(
      NativeScreenshotResult.safeParse({
        mimeType: 'image/png',
        data: PNG_1X1,
        pixelWidth: 1,
        pixelHeight: 1,
        windowId: '0xaaa',
        bounds: { x: 0, y: 0, width: 1, height: 1 },
        coordinateSpace: 'screenshot-pixels',
      }).success,
      false,
    )
  })

  it('permissionStatus/requestPermission → systemPermissions（windows 分支）', () => {
    systemPermissionsWindows.parse({
      platform: 'windows',
      sessionLocked: null,
      captureAvailable: true,
      elevated: false,
      helper: { path: '/usr/bin/node', name: 'dsh-hypr-cua-helper' },
    })
  })

  it('applicationIcons → z.record(z.string(), ApplicationIcon)', () => {
    applicationIconsResult.parse({ '/usr/share/pixmaps/firefox.png': `data:image/png;base64,${PNG_1X1}` })
    // 非 PNG data URI → ApplicationIcon regex 拒绝。
    assert.equal(applicationIconsResult.safeParse({ '/x': 'data:image/jpeg;base64,abc' }).success, false)
  })

  it('openPermissionSettings → {opened: true} 字面量', () => {
    openPermissionSettingsResult.parse({ opened: true })
    assert.equal(openPermissionSettingsResult.safeParse({ opened: false }).success, false)
  })
})

describe('C3 — 25 method 请求参数过 Request / SystemInputRequest（m5-spec §8.1）', () => {
  const APP = { appHandle: 'firefox' }
  const SNAP = { appHandle: 'firefox', windowId: '0xaaa', snapshotId: 'app:firefox:1', elementId: 'el-1' }

  it('全部 25 method 过 Request（protocol.ts:107 镜像 discriminatedUnion）', () => {
    const params: Record<string, Record<string, unknown>> = {
      getCapabilities: {},
      listApps: {},
      findApps: { query: 'fire' },
      getApp: { selector: 'firefox' },
      launchApp: APP,
      activate: APP,
      show: { ...APP, windowId: '0xaaa' },
      listWindows: APP,
      getState: { ...APP, windowId: '0xaaa', includeMenus: true, details: true, showDiff: false, maxElements: 100, maxDepth: 10 },
      listActions: SNAP,
      getActionSchema: { action: 'click' },
      performAction: { ...SNAP, action: 'click', argument: { x: 1 } },
      invoke: SNAP,
      toggleMouse: { ...APP, windowId: '0xaaa', mouseButton: 'left', direction: 'down' },
      mouseMove: SNAP,
      click: { ...SNAP, clickCount: 1, holdMs: 16, mouseButton: 'left' },
      setValue: { ...SNAP, value: 'hello' },
      selectText: { ...SNAP, text: 'hi', prefix: 'a', suffix: 'b', selectionType: 'text' },
      typeText: { ...APP, windowId: '0xaaa', text: 'hello' },
      paste: { ...APP, windowId: '0xaaa', text: 'hi', format: 'text' },
      pressKey: { ...APP, windowId: '0xaaa', key: 'Enter', modifiers: ['ctrl'] },
      sendKeyEvent: { ...APP, windowId: '0xaaa', key: 'ctrl', direction: 'down' },
      scroll: { ...APP, windowId: '0xaaa', x: 10, y: 20, deltaLinesX: 0, deltaLinesY: -3 },
      drag: { ...APP, windowId: '0xaaa', fromX: 10, fromY: 20, toX: 30, toY: 40, mouseButton: 'left' },
      screenshot: { ...APP, windowId: '0xaaa' },
    }
    assert.deepStrictEqual(Object.keys(params).sort(), [...EXPECTED_25].sort(), 'C3 参数表应覆盖全部 25 method')
    for (const method of EXPECTED_25) {
      const parsed = Request.parse({ method, params: params[method] })
      assert.equal(parsed.method, method, `${method} 解析后 method 应保持`)
    }
    // findApps query 可为 null；show 可无 windowId。
    Request.parse({ method: 'findApps', params: { query: null } })
    Request.parse({ method: 'show', params: APP })
  })

  it('6 个系统输入 method 过 SystemInputRequest（useSystemInput:true，protocol.ts:110）', () => {
    const systemInputMethods: Array<[string, Record<string, unknown>]> = [
      ['toggleMouse', { ...APP, windowId: '0xaaa', mouseButton: 'right', direction: 'up' }],
      ['mouseMove', SNAP],
      ['click', { ...SNAP, mouseButton: 'middle' }],
      ['pressKey', { ...APP, windowId: '0xaaa', key: 'a' }],
      ['sendKeyEvent', { ...APP, windowId: '0xaaa', key: 'shift', direction: 'up' }],
      ['drag', { ...APP, windowId: '0xaaa', fromX: 0, fromY: 0, toX: 5, toY: 5 }],
    ]
    for (const [method, p] of systemInputMethods) {
      SystemInputRequest.parse({ method, params: { ...p, useSystemInput: true } })
    }
    // 其余方法不接受 useSystemInput（strict）。
    assert.equal(Request.safeParse({ method: 'listApps', params: { useSystemInput: true } }).success, false)
    assert.equal(SystemInputRequest.safeParse({ method: 'typeText', params: { ...APP, text: 'x', useSystemInput: true } }).success, false)
  })

  it('native-only 6 操作过 NativeOnlyOperations（protocol.ts:122-128，Host 控制通道注入）', () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['permissionStatus', {}],
      ['applicationIcons', { paths: ['/usr/bin/firefox'] }],
      ['requestPermission', { permission: 'accessibility' }],
      ['openPermissionSettings', { permission: 'screenRecording' }],
      ['getHeldInputs', {}],
      ['releaseHeldInputs', {}],
    ]
    for (const [method, params] of cases) {
      const frame = { method, params }
      const matched = NativeOnlyOperations.some((op) => op.safeParse(frame).success)
      assert.ok(matched, `${method} 应过 NativeOnlyOperations 对应 schema`)
    }
    // native-only 不在模型面 Request（strict）。
    assert.equal(Request.safeParse({ method: 'permissionStatus', params: {} }).success, false)
    assert.equal(Request.safeParse({ method: 'getHeldInputs', params: {} }).success, false)
  })

  it('Host 原生注入参数过 NativeResourceParameters（getState/drag/paste/findApps）', () => {
    NativeResourceParameters.getState.parse({ maxElements: 10_000, maxDepth: 100 })
    NativeResourceParameters.drag.parse({ durationMs: 1, steps: 240 })
    NativeResourceParameters.paste.parse({ maxClipboardBytes: 1024, pasteReadTimeoutMs: 1, maxElements: 1, maxDepth: 1 })
    NativeResourceParameters.findApps.parse({ maxAppMatches: 1000 })
    assert.equal(NativeResourceParameters.findApps.safeParse({ maxAppMatches: 0 }).success, false)
  })
})

describe('C4 — held 输入过 Host heldInputs schema（m5-spec §8.1）', () => {
  it('HeldRegistry.list()（key + mouse 条目）过 heldInputs；mouse 带 windowId + button 字面量', async () => {
    const { HeldRegistry } = await import('../../src/helper/input/held.ts')
    const held = new HeldRegistry()
    held.add({ kind: 'key', appHandle: 'firefox', mode: 'window', key: 'ctrl', windowId: '0xaaa' })
    held.add({ kind: 'key', appHandle: 'firefox', mode: 'application', key: 'shift' })
    held.add({ kind: 'mouse', appHandle: 'firefox', mode: 'window', button: 'left', windowId: '0xaaa' })
    held.add({ kind: 'mouse', appHandle: 'firefox', mode: 'system', button: 'right', windowId: '0xaaa' })
    const listed = held.list()
    heldInputs.parse(listed)
    assert.equal(listed.length, 4)
    const mouse = listed.find((i) => i.kind === 'mouse')
    assert.ok(mouse !== undefined && typeof mouse.windowId === 'string' && mouse.windowId.length > 0)
    // button 三值均过 Host enum；第四值（Host enum 外）parse 失败——收窄的字面量联合在 runtime 亦成立。
    heldInputs.parse([{ kind: 'mouse', appHandle: 'x', mode: 'window', button: 'middle', windowId: '0x1' }])
    assert.equal(
      heldInputs.safeParse([{ kind: 'mouse', appHandle: 'x', mode: 'window', button: 'back', windowId: '0x1' }]).success,
      false,
    )
    // key 型 windowId 可缺省（Host key 分支 optional）。
    heldInputs.parse([{ kind: 'key', appHandle: 'x', mode: 'application', key: 'a' }])
    // mouse 型缺 windowId → Host parse 失败（mouse 分支 windowId 必填）。
    assert.equal(
      heldInputs.safeParse([{ kind: 'mouse', appHandle: 'x', mode: 'window', button: 'left' }]).success,
      false,
    )
  })
})

describe('C5 — screenshot base64 规范性（m5-spec §8.1）', () => {
  it('规范 base64 round-trip 恒等；NativeScreenshotResult 拒绝非规范输入', () => {
    assert.equal(Buffer.from(PNG_1X1, 'base64').toString('base64'), PNG_1X1)
    const valid = {
      mimeType: 'image/png',
      data: PNG_1X1,
      pixelWidth: 1,
      pixelHeight: 1,
      windowId: '0xaaa',
      bounds: { x: 0, y: 0, width: 1, height: 1 },
      coordinateSpace: 'window-points',
    }
    NativeScreenshotResult.parse(valid)
    // 带空白的 base64 非规范（imageBase64 refine round-trip 不等）→ parse 失败。
    assert.equal(NativeScreenshotResult.safeParse({ ...valid, data: `${PNG_1X1}\n` }).success, false)
    // 空 data → min(1) 拒绝。
    assert.equal(NativeScreenshotResult.safeParse({ ...valid, data: '' }).success, false)
  })
})