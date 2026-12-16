import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  CuaProviderError,
  PROVIDER_ERROR_CODES,
  normalizeError,
  providerError,
} from '../../src/helper/core/errors.ts'
import { SnapshotLedger } from '../../src/helper/core/snapshot.ts'

describe('errors: error code catalogue', () => {
  it('lists the 15 provider codes (7 architecture §7 + M4 ACCESSIBILITY_UNAVAILABLE + PASTE_NOT_CONSUMED + STALE_SNAPSHOT + 3 M1/M1.5 additions + M3 INVALID_ARGUMENT + M5 SCREENSHOT_UNAVAILABLE)', () => {
    assert.deepEqual(PROVIDER_ERROR_CODES, [
      'FOREGROUND_REQUIRED',
      'WINDOW_OBSCURED',
      'SESSION_LOCKED',
      'INVALID_CONFIG',
      'INPUT_UNAVAILABLE',
      'ELEMENT_UNRESOLVED',
      'ACCESSIBILITY_TIMEOUT',
      'ACCESSIBILITY_UNAVAILABLE',
      'PASTE_NOT_CONSUMED',
      'STALE_SNAPSHOT',
      'HYPRCTL_UNAVAILABLE',
      'HYPRCTL_TIMEOUT',
      'WINDOW_UNRESOLVED',
      'INVALID_ARGUMENT',
      'SCREENSHOT_UNAVAILABLE',
    ])
  })
})

describe('errors: CuaProviderError', () => {
  it('carries code, message, name and cause', () => {
    const cause = new Error('underlying')
    const err = new CuaProviderError('HYPRCTL_UNAVAILABLE', 'boom', { cause })
    assert.ok(err instanceof Error)
    assert.ok(err instanceof CuaProviderError)
    assert.equal(err.name, 'CuaProviderError')
    assert.equal(err.code, 'HYPRCTL_UNAVAILABLE')
    assert.equal(err.message, 'boom')
    assert.equal(err.cause, cause)
  })

  it('message never carries a code prefix (native-client.ts:55)', () => {
    const err = providerError('STALE_SNAPSHOT', 'snapshot a:1 is stale; current snapshot is a:2')
    assert.ok(!err.message.includes('STALE_SNAPSHOT'), `message had code prefix: ${err.message}`)
  })
})

describe('errors: normalizeError', () => {
  it('passes CuaProviderError through unchanged', () => {
    const err = providerError('FOREGROUND_REQUIRED', 'changed')
    assert.equal(normalizeError(err), err)
  })

  it('wraps plain Error as HYPRCTL_UNAVAILABLE keeping message and cause', () => {
    const cause = new Error('disk on fire')
    const wrapped = normalizeError(cause)
    assert.ok(wrapped instanceof CuaProviderError)
    assert.equal(wrapped.code, 'HYPRCTL_UNAVAILABLE')
    assert.equal(wrapped.message, 'disk on fire')
    assert.equal(wrapped.cause, cause)
  })

  it('wraps non-Error values without throwing (null-safe)', () => {
    const wrapped = normalizeError(null)
    assert.equal(wrapped.code, 'HYPRCTL_UNAVAILABLE')
    assert.equal(wrapped.message, 'null')
    assert.equal(normalizeError(undefined).message, 'undefined')
    assert.equal(normalizeError('weird').message, 'weird')
  })
})

describe('errors: STALE_SNAPSHOT message names the current snapshot', () => {
  it('message contains the current snapshotId', () => {
    const ledger = new SnapshotLedger()
    ledger.begin('0xabc:window', 1)
    const stale = ledger.begin('0xabc:window', 2) // current becomes 0xabc:window:2
    // Force :1 to go stale via a second begin, then require the old one.
    ledger.begin('0xabc:window', 3)
    assert.throws(
      () => ledger.requireCurrent(stale.snapshotId),
      (err: unknown) => {
        assert.ok(err instanceof CuaProviderError)
        assert.equal(err.code, 'STALE_SNAPSHOT')
        assert.ok(
          err.message.includes('0xabc:window:3'),
          `message must name current snapshot: ${err.message}`,
        )
        return true
      },
    )
  })
})
