import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { diffTrees } from '../../src/helper/core/diff.ts'
import { SnapshotLedger } from '../../src/helper/core/snapshot.ts'

describe('diffTrees (LCS 行 diff)', () => {
  it('identical trees → empty string', () => {
    const tree = '- window a\n- window b\n'
    assert.equal(diffTrees(tree, tree), '')
    assert.equal(diffTrees('', ''), '')
  })

  it('added lines get "+ " prefix, removed lines get "- " prefix, no context lines', () => {
    const prev = 'a\nb\n'
    const cur = 'a\nc\n'
    const out = diffTrees(prev, cur)
    const lines = out.split('\n').filter((l) => l !== '')
    assert.deepEqual(lines, ['- b', '+ c'])
    for (const line of lines) {
      assert.ok(line.startsWith('+ ') || line.startsWith('- '), `unexpected line: ${line}`)
    }
  })

  it('empty previous → every current line is "+ "', () => {
    assert.equal(diffTrees('', 'x\ny'), '+ x\n+ y')
  })

  it('empty current → every previous line is "- "', () => {
    assert.equal(diffTrees('x\ny', ''), '- x\n- y')
  })

  it('deterministic: two calls produce identical output', () => {
    const prev = 'a\nb\nc\n'
    const cur = 'a\nc\nd\n'
    const first = diffTrees(prev, cur)
    const second = diffTrees(prev, cur)
    assert.equal(first, second)
    // Reverse direction mirrors +/- prefixes (same LCS length, deterministic).
    assert.equal(diffTrees(cur, prev).split('\n').length, first.split('\n').length)
  })
})

describe('showDiff strategy support (ledger + diffTrees)', () => {
  it('previousTree feeds diffTrees; first snapshot falls back to full tree', () => {
    const ledger = new SnapshotLedger()
    const first = ledger.begin('w', 1)
    ledger.setTree(first.snapshotId, 'TREE-1')
    const second = ledger.begin('w', 2)
    ledger.setTree(second.snapshotId, 'TREE-1\nTREE-2')

    const prev = ledger.previousTree('w')
    assert.equal(prev, 'TREE-1')
    const diff = diffTrees(prev ?? '', ledger.current('w')?.tree ?? '')
    assert.equal(diff, '+ TREE-2')

    // First-ever snapshot: previousTree undefined → caller falls back to full tree (no error).
    const fresh = new SnapshotLedger()
    const only = fresh.begin('w', 1)
    fresh.setTree(only.snapshotId, 'FULL')
    assert.equal(fresh.previousTree('w'), undefined)
  })
})