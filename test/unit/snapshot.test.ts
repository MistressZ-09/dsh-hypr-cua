import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { CuaProviderError } from '../../src/helper/core/errors.ts'
import { SnapshotLedger, computeTruncated } from '../../src/helper/core/snapshot.ts'

describe('SnapshotLedger: seq and current (出口标准 ①②)', () => {
  it('① begin twice: seq 1→2, ids <key>:1 / <key>:2, current is :2', () => {
    const ledger = new SnapshotLedger()
    const first = ledger.begin('0xabc:window', 5)
    assert.equal(first.snapshotId, '0xabc:window:1')
    assert.equal(first.generation, 5)
    assert.equal(first.elementCount, 0)
    assert.equal(first.truncated, false)
    assert.equal(first.tree, null)
    const second = ledger.begin('0xabc:window', 6)
    assert.equal(second.snapshotId, '0xabc:window:2')
    assert.equal(ledger.current('0xabc:window')?.snapshotId, '0xabc:window:2')
    assert.equal(ledger.current('never-begun'), undefined)
  })

  it('② requireCurrent/isStale/registerElements/setTree/current never advance seq', () => {
    const ledger = new SnapshotLedger()
    const rec = ledger.begin('k', 1)
    ledger.requireCurrent(rec.snapshotId)
    ledger.isStale(rec.snapshotId)
    ledger.registerElements(rec.snapshotId, 10)
    ledger.setTree(rec.snapshotId, 'tree')
    ledger.current('k')
    ledger.previousTree('k')
    assert.equal(ledger.current('k')?.snapshotId, 'k:1', 'read paths must not advance seq')
    const next = ledger.begin('k', 2)
    assert.equal(next.snapshotId, 'k:2')
  })
})

describe('SnapshotLedger: STALE semantics (出口标准 ③④)', () => {
  it('③ stale id: requireCurrent throws, message contains current snapshotId', () => {
    const ledger = new SnapshotLedger()
    const old = ledger.begin('w', 1)
    ledger.begin('w', 2)
    assert.equal(ledger.isStale(old.snapshotId), true)
    assert.equal(ledger.isStale('w:2'), false)
    assert.throws(
      () => ledger.requireCurrent(old.snapshotId),
      (err: unknown) => {
        assert.ok(err instanceof CuaProviderError)
        assert.equal(err.code, 'STALE_SNAPSHOT')
        assert.ok(err.message.includes('w:2'), `message must name current: ${err.message}`)
        return true
      },
    )
    assert.throws(() => ledger.requireCurrent('nope:9'), CuaProviderError)
  })

  it('④ invalidate: all snapshots of the key go STALE; a fresh begin recovers', () => {
    const ledger = new SnapshotLedger()
    const rec = ledger.begin('w', 1)
    ledger.invalidate('w')
    assert.equal(ledger.isStale(rec.snapshotId), true)
    assert.throws(() => ledger.requireCurrent(rec.snapshotId), CuaProviderError)
    assert.throws(() => ledger.registerElements(rec.snapshotId, 1), CuaProviderError)
    assert.throws(() => ledger.setTree(rec.snapshotId, 'x'), CuaProviderError)
    const fresh = ledger.begin('w', 2)
    ledger.requireCurrent(fresh.snapshotId) // no throw
    assert.equal(ledger.current('w')?.snapshotId, 'w:2', 'seq continues after invalidate (not reset)')
    // invalidate on unknown key is a no-op.
    ledger.invalidate('unknown')
  })

  it('④b invalidate 时该 id 仍是 current：message 指向失效原因，不说「current 是它自己」', () => {
    // invalidate 只增 epoch、不重置 currentId：旧文案会输出
    // 「snapshot w:1 is stale; current snapshot is w:1」——同 id 自相矛盾。
    const ledger = new SnapshotLedger()
    const rec = ledger.begin('w', 1)
    ledger.invalidate('w')
    assert.throws(
      () => ledger.requireCurrent(rec.snapshotId),
      (err: unknown) => {
        assert.ok(err instanceof CuaProviderError)
        assert.equal(err.code, 'STALE_SNAPSHOT')
        assert.ok(err.message.includes('the desktop changed since it was taken'), `message: ${err.message}`)
        assert.ok(!err.message.includes('current snapshot is'), '不得把同 id 称为 current')
        return true
      },
    )
  })
})

describe('SnapshotLedger: truncation (出口标准 ⑤)', () => {
  it('⑤ 801 elements → truncated true; 800 → false', () => {
    const ledger = new SnapshotLedger()
    const rec = ledger.begin('w', 1)
    ledger.registerElements(rec.snapshotId, 801)
    assert.equal(ledger.current('w')?.truncated, true)
    const rec2 = ledger.begin('w', 2)
    ledger.registerElements(rec2.snapshotId, 800)
    assert.equal(ledger.current('w')?.truncated, false)
    assert.equal(ledger.current('w')?.elementCount, 800)
  })

  it('⑤b custom maxElements honoured', () => {
    const ledger = new SnapshotLedger({ maxElements: 10 })
    const rec = ledger.begin('w', 1)
    ledger.registerElements(rec.snapshotId, 11)
    assert.equal(ledger.current('w')?.truncated, true)
  })
})

describe('SnapshotLedger: generation eviction (出口标准 ⑥)', () => {
  it('⑥ after 9 begins the first generation is evicted and stale', () => {
    const ledger = new SnapshotLedger()
    const first = ledger.begin('w', 1)
    for (let g = 2; g <= 9; g++) ledger.begin('w', g)
    assert.equal(ledger.isStale(first.snapshotId), true, 'generation 1 evicted by 9 begins')
    assert.throws(() => ledger.requireCurrent(first.snapshotId), CuaProviderError)
    assert.equal(ledger.current('w')?.snapshotId, 'w:9')
  })
})

describe('SnapshotLedger: previousTree (出口标准 ⑦)', () => {
  it('⑦ first snapshot → undefined; after second begin → previous tree', () => {
    const ledger = new SnapshotLedger()
    const first = ledger.begin('w', 1)
    assert.equal(ledger.previousTree('w'), undefined)
    ledger.setTree(first.snapshotId, 'TREE-1')
    const second = ledger.begin('w', 2)
    assert.equal(ledger.previousTree('w'), 'TREE-1')
    ledger.setTree(second.snapshotId, 'TREE-2')
    assert.equal(ledger.previousTree('w'), 'TREE-1', 'current tree is not the previous one')
    assert.equal(ledger.previousTree('unknown'), undefined)
  })

  it('⑦b previous generation exists but never setTree → undefined (fallback full tree)', () => {
    const ledger = new SnapshotLedger()
    ledger.begin('w', 1)
    ledger.begin('w', 2)
    assert.equal(ledger.previousTree('w'), undefined)
  })
})

describe('computeTruncated (pure)', () => {
  it('visits > max → true; visits ≤ max → false; max ≤ 0 → true (defensive)', () => {
    assert.equal(computeTruncated(801, 800), true)
    assert.equal(computeTruncated(800, 800), false)
    assert.equal(computeTruncated(0, 800), false)
    assert.equal(computeTruncated(1, 0), true)
    assert.equal(computeTruncated(1, -5), true)
  })
})

// ---- M4（m4-spec §4.3/§7.1）：元素注册表、resolveElement、registerElements 第三参、invalidateAll ----

describe('SnapshotLedger M4: begin 第三参 windowId（§4.3）', () => {
  it('窗口级 → record.windowId = address；app 级省略 → null', () => {
    const ledger = new SnapshotLedger()
    const rec = ledger.begin('0xabc:window', 1, '0xabc')
    assert.equal(rec.windowId, '0xabc')
    const appRec = ledger.begin('app:zenity', 1)
    assert.equal(appRec.windowId, null)
  })
})

describe('SnapshotLedger M4: registerElements 第三参 truncated（§4.3）', () => {
  it('显式 truncated=true/false 覆盖 computeTruncated 缺省', () => {
    const ledger = new SnapshotLedger({ maxElements: 800 })
    const rec = ledger.begin('w', 1)
    // count ≤ max 但显式 true（深度截断）→ true。
    ledger.registerElements(rec.snapshotId, 10, true)
    assert.equal(ledger.current('w')?.truncated, true)
    // count > max 但显式 false → false（显式优先）。
    const rec2 = ledger.begin('w', 2)
    ledger.registerElements(rec2.snapshotId, 900, false)
    assert.equal(ledger.current('w')?.truncated, false)
    // 缺省 → computeTruncated（M3 路径不变）。
    const rec3 = ledger.begin('w', 3)
    ledger.registerElements(rec3.snapshotId, 900)
    assert.equal(ledger.current('w')?.truncated, true)
  })

  it('stale snapshotId → STALE_SNAPSHOT', () => {
    const ledger = new SnapshotLedger()
    const rec = ledger.begin('w', 1)
    ledger.begin('w', 2)
    assert.throws(() => ledger.registerElements(rec.snapshotId, 1, true), CuaProviderError)
    assert.throws(() => ledger.registerSnapshotElements(rec.snapshotId, []), CuaProviderError)
  })
})

describe('SnapshotLedger M4: registerSnapshotElements + resolveElement（§4.3）', () => {
  function seeded(): { ledger: SnapshotLedger; rec: ReturnType<SnapshotLedger['begin']> } {
    const ledger = new SnapshotLedger()
    const rec = ledger.begin('0xabc:window', 7, '0xabc')
    ledger.registerSnapshotElements(rec.snapshotId, [
      { n: 1, bridgeId: 'r1:1', role: 'frame', name: 'Dialog' },
      { n: 3, bridgeId: 'r1:3', role: 'push button', name: 'OK' },
    ])
    return { ledger, rec }
  }

  it('正常路径：resolveElement 返回 record + element（bridgeId 透传）', () => {
    const { ledger, rec } = seeded()
    const resolved = ledger.resolveElement(`${rec.snapshotId}#3`)
    assert.equal(resolved.record.snapshotId, rec.snapshotId)
    assert.equal(resolved.element.n, 3)
    assert.equal(resolved.element.bridgeId, 'r1:3')
    assert.equal(resolved.element.role, 'push button')
    assert.equal(resolved.element.name, 'OK')
  })

  it('n 不连续也按注册表命中（只认已注册 n）', () => {
    const { ledger, rec } = seeded()
    // n=2 未注册（不可目标节点被渲染器过滤）→ ELEMENT_UNRESOLVED。
    assert.throws(
      () => ledger.resolveElement(`${rec.snapshotId}#2`),
      (err: unknown) => {
        assert.ok(err instanceof CuaProviderError)
        assert.equal(err.code, 'ELEMENT_UNRESOLVED')
        assert.ok(err.message.includes('read a fresh tree'), err.message)
        return true
      },
    )
  })

  it('坏格式 → ELEMENT_UNRESOLVED（无 #、n 非整数、n≤0、空前缀）', () => {
    const { ledger, rec } = seeded()
    const bad = [
      `${rec.snapshotId}`, // 无 #
      `${rec.snapshotId}#0`, // n ≤ 0
      `${rec.snapshotId}#-1`,
      `${rec.snapshotId}#abc`, // 非整数
      `${rec.snapshotId}#1.5`,
      '#3', // 空前缀
      `#3`,
    ]
    for (const elementId of bad) {
      assert.throws(
        () => ledger.resolveElement(elementId),
        (err: unknown) => {
          assert.ok(err instanceof CuaProviderError)
          assert.equal(err.code, 'ELEMENT_UNRESOLVED')
          return true
        },
        `expected ELEMENT_UNRESOLVED for ${JSON.stringify(elementId)}`,
      )
    }
  })

  it('前缀过期（非 current）→ STALE_SNAPSHOT（message 指向当前快照）', () => {
    const { ledger, rec } = seeded()
    ledger.begin('0xabc:window', 8, '0xabc') // :2 成为 current。
    assert.throws(
      () => ledger.resolveElement(`${rec.snapshotId}#1`),
      (err: unknown) => {
        assert.ok(err instanceof CuaProviderError)
        assert.equal(err.code, 'STALE_SNAPSHOT')
        assert.ok(err.message.includes('0xabc:window:2'), err.message)
        return true
      },
    )
  })

  it('invalidate 后（epoch 不匹配）→ STALE_SNAPSHOT', () => {
    const { ledger, rec } = seeded()
    ledger.invalidate('0xabc:window')
    assert.throws(() => ledger.resolveElement(`${rec.snapshotId}#1`), CuaProviderError)
  })

  it('跨快照：elementId 前缀 ≠ 调用方 snapshotId 由 dispatch 判定；ledger 只认自带前缀', () => {
    const { ledger, rec } = seeded()
    const other = ledger.begin('other:window', 1)
    // 两个快照都有元素；各自 resolve 自己的 id 成功（ledger 层不比较调用方 snapshotId）。
    ledger.registerSnapshotElements(other.snapshotId, [
      { n: 1, bridgeId: 'r2:1', role: 'frame', name: 'Other' },
    ])
    assert.equal(ledger.resolveElement(`${rec.snapshotId}#1`).element.role, 'frame')
    assert.equal(ledger.resolveElement(`${other.snapshotId}#1`).element.name, 'Other')
  })

  it('registerSnapshotElements 不推进 seq', () => {
    const { ledger, rec } = seeded()
    ledger.registerSnapshotElements(rec.snapshotId, [
      { n: 5, bridgeId: 'r1:5', role: 'x', name: 'y' },
    ])
    const next = ledger.begin('0xabc:window', 8, '0xabc')
    assert.equal(next.snapshotId, '0xabc:window:2')
  })
})

describe('SnapshotLedger M4: invalidateAll（§4.3/§0 决定 6）', () => {
  it('所有 key epoch+1 → 全部在途快照 STALE；不铸造新快照、不淘汰历史', () => {
    const ledger = new SnapshotLedger()
    const a = ledger.begin('ka', 1)
    const b = ledger.begin('kb', 1)
    ledger.invalidateAll()
    assert.equal(ledger.isStale(a.snapshotId), true)
    assert.equal(ledger.isStale(b.snapshotId), true)
    // 不铸造：current 不变、seq 不推进。
    assert.equal(ledger.current('ka')?.snapshotId, 'ka:1')
    const nextA = ledger.begin('ka', 2)
    assert.equal(nextA.snapshotId, 'ka:2', 'begin 后恢复可用且 seq 连续')
    // 历史未被淘汰：previousTree 仍指向 ka:1（tree 未 set → undefined，但代仍在）。
    ledger.setTree(nextA.snapshotId, 'TREE-2')
    assert.equal(ledger.previousTree('ka'), undefined, 'ka:1 never setTree → undefined')
  })

  it('空账本 invalidateAll → no-op', () => {
    const ledger = new SnapshotLedger()
    ledger.invalidateAll() // 不抛。
    assert.equal(ledger.current('nothing'), undefined)
  })
})
