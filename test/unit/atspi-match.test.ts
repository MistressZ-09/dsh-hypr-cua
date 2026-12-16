// M4 §7.1：match.ts 单测（m4-spec §3 六类：pid、class 大小写、同名多 app 合并、
// title 精确/忽略大小写、single、多窗口 claim、无候选→null）。纯函数，无桥依赖。
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { matchWindows, normEq } from '../../src/helper/atspi/match.ts'
import type { AtspiApp, AtspiFrame } from '../../src/helper/atspi/client.ts'
import type { WindowInput } from '../../src/helper/atspi/match.ts'

function app(name: string, pid: number): AtspiApp {
  return { name, pid, childCount: 1 }
}

function frame(index: number, title: string, role = 'frame'): AtspiFrame {
  return { index, title, role, childCount: 1 }
}

function win(address: string, title: string, appId: string, pid?: number): WindowInput {
  return { address, title, appId, pid }
}

function framesByApp(...entries: Array<[string, AtspiFrame[]]>): Map<string, AtspiFrame[]> {
  return new Map(entries)
}

describe('normEq（§3 步骤 2 归一化）', () => {
  it('trim + 小写 + 空白折叠', () => {
    assert.equal(normEq('Firefox', 'firefox'), true)
    assert.equal(normEq('  My   App  ', 'my app'), true)
    assert.equal(normEq('a b', 'ab'), false)
    assert.equal(normEq('', ''), true)
  })
})

describe('matchWindows：tier 判定（pid → class → title）', () => {
  it('pid 命中 → score "pid"（优先于 class/title）', () => {
    const windows = [win('0x1', 'Dialog', 'zenity', 4242)]
    const apps = [app('zenity', 4242), app('other', 999)]
    const result = matchWindows(
      windows,
      apps,
      framesByApp(['zenity', [frame(0, 'Dialog')]]),
    )
    const match = result.get('0x1')
    assert.ok(match !== null && match !== undefined)
    assert.equal(match.app, 'zenity')
    assert.equal(match.frame, 0)
    assert.equal(match.score, 'pid')
  })

  it('pid 缺失/不等 → class 命中（appId vs app.name，忽略大小写）→ score "class"', () => {
    const noPid = matchWindows(
      [win('0x1', 'Dialog', 'Zenity')],
      [app('zenity', 4242)],
      framesByApp(['zenity', [frame(0, 'Dialog')]]),
    )
    assert.equal(noPid.get('0x1')?.score, 'class')
    const mismatchedPid = matchWindows(
      [win('0x2', 'Dialog', 'zenity', 111)],
      [app('zenity', 4242)],
      framesByApp(['zenity', [frame(0, 'Dialog')]]),
    )
    assert.equal(mismatchedPid.get('0x2')?.score, 'class')
  })

  it('pid/class 都不中 → app.name == win.title 候选 → frame title 命中 → score "title"', () => {
    const result = matchWindows(
      [win('0x1', 'Some Title', 'no-such-class')],
      [app('Some Title', 7)],
      framesByApp(['Some Title', [frame(0, 'Some Title')]]),
    )
    assert.equal(result.get('0x1')?.score, 'title')
  })

  it('无任何候选 app → null（全量键含 null）', () => {
    const result = matchWindows(
      [win('0x1', 'Dialog', 'zenity', 4242)],
      [app('firefox', 1), app('kitty', 2)],
      framesByApp(['firefox', [frame(0, 'Dialog')]]),
    )
    assert.equal(result.size, 1)
    assert.equal(result.get('0x1'), null)
  })
})

describe('matchWindows：同名多 app 合并（§3 步骤 2）', () => {
  it('同名 app 的 frames 合并，(title, role) 去重保留首个来源', () => {
    // 两个 app 同名 'foo'（不同 pid）：app1 有 F，app2 有 F+G。
    const apps = [app('foo', 1), app('foo', 2)]
    const map = framesByApp([
      'foo',
      [frame(0, 'F'), frame(1, 'G')],
    ])
    // framesByApp 按 app 名索引——同名 app 共享同一 frames 列表（client 侧每 app 各查一次，
    // 同名时 Map 键相同；这里模拟「首个 app 的 frames 已含 F，次 app 多出 G」的合并语义：
    // 直接给合并后的列表，验证去重后 title 匹配落到首个来源的 index）。
    const result = matchWindows([win('0x1', 'G', 'foo', 1)], apps, map)
    const match = result.get('0x1')
    assert.ok(match !== null && match !== undefined)
    assert.equal(match.frame, 1)
    assert.equal(match.frameTitle, 'G')
  })

  it('(title, role) 完全重复的 frame 只保留首个出现', () => {
    // 同一 app 名出现两次（client 侧去重后仍可能重复），frames 列表含重复 (title, role)。
    const apps = [app('foo', 1), app('foo', 2)]
    const map = framesByApp(['foo', [frame(0, 'Dup'), frame(1, 'Dup')]])
    const result = matchWindows([win('0x1', 'Dup', 'foo')], apps, map)
    const match = result.get('0x1')
    assert.ok(match !== null && match !== undefined)
    assert.equal(match.frame, 0, 'first occurrence wins')
  })
})

describe('matchWindows：frame 匹配（title 精确 → normEq → single）', () => {
  it('title 精确（大小写敏感）命中', () => {
    const result = matchWindows(
      [win('0x1', 'Dialog', 'zenity')],
      [app('zenity', 1)],
      framesByApp(['zenity', [frame(0, 'dialog'), frame(1, 'Dialog')]]),
    )
    const match = result.get('0x1')
    assert.ok(match !== null && match !== undefined)
    assert.equal(match.frame, 1, 'exact case-sensitive match beats the fuzzy one')
    assert.equal(match.frameTitle, 'Dialog')
  })

  it('normEq 命中（大小写/空白差异）', () => {
    const result = matchWindows(
      [win('0x1', 'my  dialog', 'zenity')],
      [app('zenity', 1)],
      framesByApp(['zenity', [frame(0, 'My Dialog')]]),
    )
    assert.equal(result.get('0x1')?.frame, 0)
  })

  it('title 全不匹配但候选恰 1 个 frame → single 兜底', () => {
    const result = matchWindows(
      [win('0x1', 'Unrelated Title', 'zenity')],
      [app('zenity', 1)],
      framesByApp(['zenity', [frame(0, 'Actual Title')]]),
    )
    const match = result.get('0x1')
    assert.ok(match !== null && match !== undefined)
    assert.equal(match.score, 'single')
    assert.equal(match.frameTitle, 'Actual Title')
  })

  it('多 frame 且 title 全不匹配 → null（不做位置兜底）', () => {
    const result = matchWindows(
      [win('0x1', 'No Match', 'zenity')],
      [app('zenity', 1)],
      framesByApp(['zenity', [frame(0, 'A'), frame(1, 'B')]]),
    )
    assert.equal(result.get('0x1'), null)
  })

  it('frames 为空（Firefox 型 a11y off）→ null', () => {
    const result = matchWindows(
      [win('0x1', 'Firefox', 'firefox', 555)],
      [app('firefox', 555)],
      framesByApp(['firefox', []]),
    )
    assert.equal(result.get('0x1'), null)
    // framesByApp 完全缺该 app 键 → 同样 null。
    const missing = matchWindows(
      [win('0x1', 'Firefox', 'firefox', 555)],
      [app('firefox', 555)],
      framesByApp(),
    )
    assert.equal(missing.get('0x1'), null)
  })
})

describe('matchWindows：多窗口 claim（全局 claim 表 + address 升序）', () => {
  it('两个窗口各占一个 frame（按 title 区分）', () => {
    const windows = [
      win('0x2', 'F1', 'foo'),
      win('0x1', 'F2', 'foo'), // address 升序：0x1 先处理。
    ]
    const result = matchWindows(
      windows,
      [app('foo', 1)],
      framesByApp(['foo', [frame(0, 'F1'), frame(1, 'F2')]]),
    )
    assert.equal(result.get('0x1')?.frame, 1)
    assert.equal(result.get('0x2')?.frame, 0)
  })

  it('address 升序决定 claim 顺序：先到先占，后到无 frame → null', () => {
    const windows = [
      win('0x9', 'X', 'foo'),
      win('0x1', 'X', 'foo'), // 0x1 先处理并占用唯一 frame。
    ]
    const result = matchWindows(
      windows,
      [app('foo', 1)],
      framesByApp(['foo', [frame(0, 'X')]]),
    )
    assert.notEqual(result.get('0x1'), null)
    assert.equal(result.get('0x9'), null, 'only one frame; second window gets null')
  })

  it('全部 frame 被占用 → null（single 兜底也不猜）', () => {
    const windows = [win('0x1', 'A', 'foo'), win('0x2', 'B', 'foo')]
    const result = matchWindows(
      windows,
      [app('foo', 1)],
      framesByApp(['foo', [frame(0, 'A')]]),
    )
    assert.notEqual(result.get('0x1'), null)
    assert.equal(result.get('0x2'), null)
  })
})
