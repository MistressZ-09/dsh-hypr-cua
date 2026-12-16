// 模型可见 guidance 契约测试（任务：照官方 cua-macos/cua-windows 组装方式）。
//
// 目的：证明 dsh-hypr-cua 交给模型的 guidance 描述的是 cua_run_code 里真实存在的
// 对象门面（cua.getApp(selector) → app.getWindows() → window.click(...)、
// window.getScreenshot() -> Image，来自 @deepseek-ai/dsh-cua/guidance 的
// COMMON_GUIDANCE），而不是旧 backend.ts GUIDANCE 常量的协议层扁平 25-method 签名
// （cua.listWindows()/cua.getState(appHandle,...) 等门面里不存在的调用方式）。
//
// 取舍：guidance.ts 是纯模块（只 import 包导出，无相对 .js 依赖），故可直接
// import（区别于 backend.ts——它 import './channel.js'，node type-stripping 解析
// 失败，protocol.test.ts 只能读源码文本）。Host 装配管线
// （withHeldInputGuidance + withSystemInputGuidance）也从同一个包导出， here 用
// 真实函数验证兼容性，而非镜像其正则。
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { hyprGuidance, PLATFORM_GUIDANCE } from '../../src/guidance.ts'
import {
  PLATFORM_INPUT_NOTES,
  withHeldInputGuidance,
  withSystemInputGuidance,
} from '@deepseek-ai/dsh-cua/guidance'

// 旧 backend.ts GUIDANCE 的协议层扁平签名：以 appHandle 为第一参数。对象门面用
// selector/target/elementId 等，绝不出现这些形式（已对 raw/standalone 全量核验）。
const FLAT_SIGNATURES = [
  'listWindows(appHandle',
  'getState(appHandle',
  'click(appHandle',
  'typeText(appHandle',
  'screenshot(appHandle',
  'launchApp(appHandle',
  'performAction(appHandle',
  'mouseMove(appHandle',
] as const

// 平台约束关键词（PLATFORM_GUIDANCE + inputNotes），逐条与 helper 实现一致。
const PLATFORM_KEYWORDS = [
  'Linux (Hyprland)',
  'AT-SPI',
  'synthesized Hyprland geometry tree',
  'window level only',
  'wlr virtual-pointer',
  'system-pointer',
  'SESSION_LOCKED',
  'INVALID_ARGUMENT',
] as const

// withSystemInputGuidance 只改写这 6 个方法行；每行必须保留 `) -> ` 分隔符，
// 否则 Host 抛 "System input guidance is missing the result separator for X"。
const SYSTEM_INPUT_METHODS = ['mouseMove', 'toggleMouse', 'click', 'drag', 'pressKey', 'sendKeyEvent'] as const

describe('hyprGuidance: object-facade guidance, not flat protocol signatures', () => {
  for (const kind of ['raw', 'standalone'] as const) {
    it(`${kind}: non-empty and describes the cua object facade`, () => {
      const g = hyprGuidance(kind, false)
      assert.ok(g.length > 0, 'guidance must not be empty')
      assert.ok(g.includes('cua.getApp'), 'must describe cua.getApp(selector)')
      assert.ok(g.includes('CuaAppInfo'), 'must carry the CuaAppInfo catalog line')
      assert.ok(g.includes('cua.getCapabilities()'))
      assert.ok(g.includes('app.getWindows()'))
      assert.ok(g.includes('app.getWindow('))
      assert.ok(g.includes('getAccessibilityTree'))
      assert.ok(g.includes('getScreenshot()'))
    })

    it(`${kind}: contains no flat protocol signature`, () => {
      const g = hyprGuidance(kind, false)
      for (const flat of FLAT_SIGNATURES) {
        assert.ok(!g.includes(flat), `must not contain flat signature ${flat}`)
      }
    })

    it(`${kind}: contains no unresolved {platform-input-notes} placeholder`, () => {
      const g = hyprGuidance(kind, false)
      assert.ok(!g.includes(PLATFORM_INPUT_NOTES), 'placeholder must be replaced')
      assert.ok(!g.includes('{platform-input-notes}'))
    })

    it(`${kind}: carries Linux/Hyprland platform constraints`, () => {
      const g = hyprGuidance(kind, false)
      for (const kw of PLATFORM_KEYWORDS) {
        assert.ok(g.includes(kw), `missing platform keyword: ${kw}`)
      }
    })

    it(`${kind}: preserves the held-input insertion sentence`, () => {
      const g = hyprGuidance(kind, false)
      assert.ok(g.includes('click, drag, and pressKey are convenience operations;'))
    })

    // A7：COMMON_GUIDANCE 的三处 replace 都必须生效（① CuaAppInfo 行追加、
    // ② 隐式启动句替换、③ input-notes 槽位替换）——任何一处 no-op 都是契约破坏。
    it(`${kind}: applies all three COMMON_GUIDANCE replacements`, () => {
      const g = hyprGuidance(kind, false)
      const appInfoLine = g.split('\n').find((l) => l.startsWith('CuaAppInfo ='))
      assert.ok(appInfoLine !== undefined, 'CuaAppInfo line must exist')
      assert.ok(
        appInfoLine.includes("On Linux, a running row's identity is its window class"),
        'replace ① (CuaAppInfo append) did not take effect',
      )
      assert.ok(!g.includes('launch() is implicitly called to start it in the background'))
      assert.ok(
        g.includes('cua.getApp does not launch it; use app.launch() to start it.'),
        'replace ② (launch sentence) did not take effect',
      )
      assert.ok(!g.includes(PLATFORM_INPUT_NOTES))
      assert.ok(g.includes('wlr virtual-pointer'), 'replace ③ (input notes) did not take effect')
    })
  }

  it('starts with the platform prefix', () => {
    assert.ok(hyprGuidance('raw', false).startsWith(PLATFORM_GUIDANCE))
  })

  it('raw and standalone differ only in the tree-reading advice', () => {
    const raw = hyprGuidance('raw', false)
    const standalone = hyprGuidance('standalone', false)
    assert.notEqual(raw, standalone)
    // raw = 常驻 PTC 环境，指向 tools.* 工具面；standalone = 独立程序，指向 node:fs/promises。
    assert.ok(raw.includes('persistent PTC'), 'raw points at the persistent PTC tool surface')
    assert.ok(!raw.includes('node:fs/promises'))
    assert.ok(standalone.includes('node:fs/promises'), 'standalone points at node:fs/promises')
    assert.ok(!standalone.includes('persistent PTC'))
  })

  it('systemInput toggles the routing note', () => {
    const off = hyprGuidance('raw', false)
    const on = hyprGuidance('raw', true)
    const note = 'useSystemInput does not change the injection route'
    assert.ok(!off.includes(note), 'systemInput=false must omit the routing note')
    assert.ok(on.includes(note), 'systemInput=true must add the routing note')
    assert.ok(on.length > off.length)
  })
})

describe('hyprGuidance: Host assembly pipeline compatibility', () => {
  // Host installCuaRuntime 用 heldInputState:true 套 withHeldInputGuidance，
  // capabilities.systemInput 套 withSystemInputGuidance。here 用真实函数验证：
  // 追加的平台细节不破坏 `) -> ` 分隔符，管线不抛错。
  for (const kind of ['raw', 'standalone'] as const) {
    it(`${kind}: survives withHeldInputGuidance + withSystemInputGuidance`, () => {
      let g = hyprGuidance(kind, true)
      g = withHeldInputGuidance(g)
      g = withSystemInputGuidance(g)
      assert.ok(g.includes('remain held across programs and turns'), 'held paragraph inserted')
      assert.ok(g.includes('useSystemInput?: boolean'), 'system-input option extended')
      assert.ok(g.includes('most disruptive option (level 1)'), 'system-input approval appended')
      assert.ok(g.includes('click, drag, and pressKey are convenience operations;'))
      assert.ok(!g.includes(PLATFORM_INPUT_NOTES))
      for (const flat of FLAT_SIGNATURES) {
        assert.ok(!g.includes(flat), `pipeline reintroduced flat signature ${flat}`)
      }
    })
  }

  it('every system-input method line keeps its result separator', () => {
    const g = hyprGuidance('raw', true)
    for (const method of SYSTEM_INPUT_METHODS) {
      const line = g.split('\n').find((l) => l.startsWith(`- ${method}(`))
      if (line === undefined) assert.fail(`missing catalog line for ${method}`)
      assert.ok(line.includes(') -> '), `${method} line lost its result separator`)
    }
  })
})

// B 批（易用性）：P1 对照表、P3 pressKey 生效语义、P4 关窗替代路径、P6 截断
// 提示行措辞、P7 getActionSchema stub 说明——guidance 契约断言。
describe('hyprGuidance: batch B usability additions', () => {
  for (const kind of ['raw', 'standalone'] as const) {
    it(`${kind}: P1 carries the protocol-name to facade-call mapping`, () => {
      const g = hyprGuidance(kind, false)
      assert.ok(g.includes('not callable members of the cua object'))
      assert.ok(g.includes('app.getWindows()'))
      assert.ok(g.includes('window.getScreenshot()'))
      // N-2：getState 不在「cua 同名方法」列表里；协议 getState（树读取）对应 getAccessibilityTree。
      assert.ok(g.includes('getCapabilities, listApps, findApps, and getApp are same-named methods on cua'))
      assert.ok(g.includes('the protocol getState (a state-tree read) corresponds to getAccessibilityTree()'))
      assert.ok(g.includes('Never call cua.<protocolName>() directly.'))
    })

    it(`${kind}: P3 explains pressKey dispatched semantics`, () => {
      const g = hyprGuidance(kind, false)
      assert.ok(
        g.includes('dispatched: true means the event was injected, not that an effect occurred'),
      )
      assert.ok(g.includes("the user's own compositor configuration"))
    })

    it(`${kind}: P4 teaches generic close-window paths`, () => {
      const g = hyprGuidance(kind, false)
      assert.ok(g.includes('There is no close-window primitive in this protocol.'))
      assert.ok(g.includes('AT-SPI close control'))
      assert.ok(g.includes("hl.dsp.window.close()"))
    })
  }

  it('P6: truncation wording points at the in-tree note line (both tree paths)', () => {
    const g = hyprGuidance('raw', false)
    assert.ok(g.includes('the tree text ends with a note line naming the limit'))
    assert.ok(!g.includes('on a synthesized geometry tree the tree text'))
    assert.ok(!g.includes('sets the truncated flag'))
  })

  it('P7: getActionSchema line notes the generic stub', () => {
    const g = hyprGuidance('raw', false)
    assert.ok(g.includes('Returns a generic argument schema'))
  })
})
