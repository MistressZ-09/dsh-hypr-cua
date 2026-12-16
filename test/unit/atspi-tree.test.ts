// M4 §7.1：tree.ts 单测（m4-spec §4.2 行格式）。纯函数，无桥依赖。
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { renderAtspiTree } from '../../src/helper/atspi/tree.ts'
import type { AtspiNode } from '../../src/helper/atspi/client.ts'

const OPTS = { details: false, readId: 'r3', truncated: false }

function node(partial: Partial<AtspiNode> & Pick<AtspiNode, 'n' | 'role' | 'name' | 'depth'>): AtspiNode {
  return { targetable: true, ...partial }
}

describe('renderAtspiTree：基本行格式（§4.2）', () => {
  it('可目标节点：缩进 depth+1 级、[<snapshotId>#<n>] role "name"', () => {
    const nodes = [
      node({ n: 1, role: 'frame', name: 'Dialog', depth: 0 }),
      node({ n: 2, role: 'label', name: 'Hello', depth: 1 }),
    ]
    const out = renderAtspiTree('app:zenity:1', nodes, OPTS)
    assert.deepEqual(out.lines, [
      '  [app:zenity:1#1] frame "Dialog"',
      '    [app:zenity:1#2] label "Hello"',
    ])
  })

  it('name 为空串 → 无引号段', () => {
    const out = renderAtspiTree('s:1', [node({ n: 1, role: 'panel', name: '', depth: 0 })], OPTS)
    assert.deepEqual(out.lines, ['  [s:1#1] panel'])
  })

  it('不可目标节点：· role "name" (reason)，不发 id、不进元素表', () => {
    const nodes = [
      node({ n: 1, role: 'frame', name: 'Dialog', depth: 0 }),
      node({ n: 2, role: 'push button', name: 'Hidden', depth: 1, targetable: false, reason: 'offscreen' }),
      node({ n: 3, role: 'push button', name: 'Iconified', depth: 1, targetable: false, reason: 'hidden' }),
    ]
    const out = renderAtspiTree('s:1', nodes, OPTS)
    assert.deepEqual(out.lines, [
      '  [s:1#1] frame "Dialog"',
      '    · push button "Hidden" (offscreen)',
      '    · push button "Iconified" (hidden)',
    ])
    assert.equal(out.elements.length, 1)
    assert.equal(out.elements[0].n, 1)
  })

  it('reason 缺省 → offscreen', () => {
    const out = renderAtspiTree('s:1', [node({ n: 1, role: 'x', name: 'Y', depth: 0, targetable: false })], OPTS)
    assert.deepEqual(out.lines, ['  · x "Y" (offscreen)'])
    assert.equal(out.elements.length, 0)
  })

  it('unreadable 节点：· (unreadable)，不进元素表', () => {
    const out = renderAtspiTree('s:1', [node({ n: 1, role: '', name: '', depth: 0, unreadable: true })], OPTS)
    assert.deepEqual(out.lines, ['  · (unreadable)'])
    assert.equal(out.elements.length, 0)
  })
})

describe('renderAtspiTree：元素表（§4.3）', () => {
  it('n 连续（1-based）、bridgeId=<readId>:<n>、role/name 透传', () => {
    const nodes = [
      node({ n: 1, role: 'frame', name: 'Dialog', depth: 0 }),
      node({ n: 2, role: 'label', name: '', depth: 1 }),
      node({ n: 3, role: 'push button', name: 'OK', depth: 1 }),
      node({ n: 4, role: 'push button', name: 'Cancel', depth: 1, targetable: false, reason: 'offscreen' }),
      node({ n: 5, role: 'text', name: 'Entry', depth: 2 }),
    ]
    const out = renderAtspiTree('app:zenity:2', nodes, OPTS)
    assert.deepEqual(out.elements, [
      { n: 1, bridgeId: 'r3:1', role: 'frame', name: 'Dialog' },
      { n: 2, bridgeId: 'r3:2', role: 'label', name: '' },
      { n: 3, bridgeId: 'r3:3', role: 'push button', name: 'OK' },
      { n: 5, bridgeId: 'r3:5', role: 'text', name: 'Entry' },
    ])
  })

  it('空节点序列 → 空 lines/elements', () => {
    const out = renderAtspiTree('s:1', [], OPTS)
    assert.deepEqual(out.lines, [])
    assert.deepEqual(out.elements, [])
  })
})

describe('renderAtspiTree：details=true（§4.1）', () => {
  it('extents/actions/value/desc 按序追加', () => {
    const nodes = [
      node({
        n: 1,
        role: 'text',
        name: 'Entry',
        depth: 0,
        extents: { x: 10, y: 20, w: 100, h: 30 },
        actions: ['activate', 'clear'],
        value: 'hello',
        description: 'the entry',
      }),
    ]
    const out = renderAtspiTree('s:1', nodes, { ...OPTS, details: true })
    assert.deepEqual(out.lines, [
      '  [s:1#1] text "Entry" at 10,20 100x30 actions=[activate,clear] value="hello" desc="the entry"',
    ])
  })

  it('缺省字段不追加；description 空串不追加', () => {
    const nodes = [node({ n: 1, role: 'label', name: 'L', depth: 0, description: '' })]
    const out = renderAtspiTree('s:1', nodes, { ...OPTS, details: true })
    assert.deepEqual(out.lines, ['  [s:1#1] label "L"'])
  })

  it('value 超 200 字符 → 渲染侧防御性截断', () => {
    const nodes = [node({ n: 1, role: 'text', name: 'T', depth: 0, value: 'x'.repeat(250) })]
    const out = renderAtspiTree('s:1', nodes, { ...OPTS, details: true })
    assert.match(out.lines[0], /value="x{200}"$/)
  })

  it('details=false → 无标识符段', () => {
    const nodes = [
      node({ n: 1, role: 'text', name: 'T', depth: 0, extents: { x: 0, y: 0, w: 1, h: 1 }, value: 'v' }),
    ]
    const out = renderAtspiTree('s:1', nodes, OPTS)
    assert.deepEqual(out.lines, ['  [s:1#1] text "T"'])
  })
})

describe('renderAtspiTree：truncated 透传（§4.4 步骤 4）', () => {
  it('truncated=true 原样返回（深度截断由调用方 OR）', () => {
    const out = renderAtspiTree('s:1', [], { ...OPTS, truncated: true })
    assert.equal(out.truncated, true)
  })
})
