import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

import {
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_QUERY_TIMEOUT_MS,
  HYPRLAND_QUERY_ARGS,
  HyprctlQuery,
} from '../../src/helper/sources/hyprland/client.ts'
import type { CommandRunner } from '../../src/helper/sources/hyprland/client.ts'
import { CuaProviderError } from '../../src/helper/core/errors.ts'
import type { RawClient } from '../../src/helper/core/types.ts'

function fixture(name: string): string {
  return readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8')
}

/** Runner that dispatches on the hyprctl subcommand (args[0]). */
function dispatchingRunner(overrides?: Partial<Record<string, string | Error>>, record?: string[]): CommandRunner {
  return async (args) => {
    const name = args[0] ?? ''
    record?.push(name)
    const override = overrides?.[name]
    if (override instanceof Error) throw override
    if (typeof override === 'string') return override
    switch (name) {
      case 'clients':
        return fixture('clients-simplified.json')
      case 'monitors':
        return fixture('monitors-simplified.json')
      case 'workspaces':
        return fixture('workspaces.json')
      case 'activewindow':
        return fixture('activewindow.json')
      case 'locked':
        return fixture('locked.json')
      case 'layers':
        return fixture('layers-overview.json')
      case 'cursorpos':
        return fixture('cursorpos.txt')
      default:
        throw new Error(`unexpected hyprctl invocation: ${name}`)
    }
  }
}

describe('HYPRLAND_QUERY_ARGS (命令参数表)', () => {
  it('JSON queries take -j; cursorpos is plain text (runtime-facts.md:25)', () => {
    assert.deepEqual(HYPRLAND_QUERY_ARGS, {
      clients: ['clients', '-j'],
      monitors: ['monitors', '-j'],
      workspaces: ['workspaces', '-j'],
      activewindow: ['activewindow', '-j'],
      locked: ['locked', '-j'],
      layers: ['layers', '-j'],
      cursorpos: ['cursorpos'],
    })
    assert.equal(DEFAULT_QUERY_TIMEOUT_MS, 2000)
    assert.equal(DEFAULT_MAX_CONCURRENCY, 4)
  })
})

describe('HyprctlQuery: concurrency cap (出口标准 ②③)', () => {
  it('② 10 concurrent queries with cap 4: peak in-flight ≤ 4, all complete', async () => {
    let inFlight = 0
    let peak = 0
    let calls = 0
    const runner: CommandRunner = async (args) => {
      calls++
      inFlight++
      peak = Math.max(peak, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 5))
      inFlight--
      return fixture(args[0] === 'cursorpos' ? 'cursorpos.txt' : 'clients-simplified.json')
    }
    const query = new HyprctlQuery({ runner, maxConcurrency: 4 })
    const results = await Promise.all(Array.from({ length: 10 }, () => query.clients()))
    assert.equal(results.length, 10)
    assert.equal(calls, 10)
    assert.ok(peak <= 4, `peak in-flight ${peak} exceeded cap 4`)
    assert.ok(peak >= 1)
  })

  it('③ cap 1 serialises: every runner call overlaps nothing', async () => {
    let inFlight = 0
    let maxSeen = 0
    const runner: CommandRunner = async () => {
      inFlight++
      maxSeen = Math.max(maxSeen, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 2))
      inFlight--
      return '[]'
    }
    const query = new HyprctlQuery({ runner, maxConcurrency: 1 })
    await Promise.all([query.clients(), query.clients(), query.clients()])
    assert.equal(maxSeen, 1)
  })
})

describe('HyprctlQuery: timeout (出口标准 ④)', () => {
  it('hanging runner + timeoutMs 30 → HYPRCTL_TIMEOUT naming command and budget', async () => {
    const runner: CommandRunner = () => new Promise<string>(() => {}) // never settles
    const query = new HyprctlQuery({ runner, timeoutMs: 30 })
    await assert.rejects(
      () => query.clients(),
      (err: unknown) => {
        assert.ok(err instanceof CuaProviderError)
        assert.equal(err.code, 'HYPRCTL_TIMEOUT')
        assert.ok(err.message.includes('clients'), `message names command: ${err.message}`)
        assert.ok(err.message.includes('30'), `message names budget: ${err.message}`)
        return true
      },
    )
  })
})

describe('HyprctlQuery: runner error mapping (规则 §2.2-2/3)', () => {
  it('⑤ ENOENT → HYPRCTL_UNAVAILABLE "hyprctl not found"', async () => {
    const runner: CommandRunner = async () => {
      throw Object.assign(new Error('spawn hyprctl ENOENT'), { code: 'ENOENT' })
    }
    const query = new HyprctlQuery({ runner })
    await assert.rejects(
      () => query.clients(),
      (err: unknown) => {
        assert.ok(err instanceof CuaProviderError)
        assert.equal(err.code, 'HYPRCTL_UNAVAILABLE')
        assert.equal(err.message, 'hyprctl not found')
        return true
      },
    )
  })

  it('⑥ non-zero exit → HYPRCTL_UNAVAILABLE "exit <code>: <stderr>"', async () => {
    const runner: CommandRunner = async () => {
      throw Object.assign(new Error('Command failed'), { code: 1, stderr: 'hyprctl error: nope' })
    }
    const query = new HyprctlQuery({ runner })
    await assert.rejects(
      () => query.monitors(),
      (err: unknown) => {
        assert.ok(err instanceof CuaProviderError)
        assert.equal(err.code, 'HYPRCTL_UNAVAILABLE')
        assert.equal(err.message, 'exit 1: hyprctl error: nope')
        return true
      },
    )
  })

  it('unparseable JSON → HYPRCTL_UNAVAILABLE', async () => {
    const runner: CommandRunner = async () => 'not json{'
    const query = new HyprctlQuery({ runner })
    await assert.rejects(
      () => query.clients(),
      (err: unknown) => {
        assert.ok(err instanceof CuaProviderError)
        assert.equal(err.code, 'HYPRCTL_UNAVAILABLE')
        return true
      },
    )
  })
})

describe('HyprctlQuery: config validation (规则 §2.2-6)', () => {
  it('⑦ timeoutMs ≤ 0 or maxConcurrency ≤ 0 → INVALID_CONFIG at construction', () => {
    assert.throws(
      () => new HyprctlQuery({ timeoutMs: 0 }),
      (err: unknown) => {
        assert.ok(err instanceof CuaProviderError)
        assert.equal(err.code, 'INVALID_CONFIG')
        return true
      },
    )
    assert.throws(
      () => new HyprctlQuery({ maxConcurrency: 0 }),
      (err: unknown) => {
        assert.ok(err instanceof CuaProviderError)
        assert.equal(err.code, 'INVALID_CONFIG')
        return true
      },
    )
    assert.throws(() => new HyprctlQuery({ timeoutMs: -1 }), CuaProviderError)
    // Finite positive values (even non-integer) are accepted; only ≤0 / non-finite rejected.
    assert.doesNotThrow(() => new HyprctlQuery({ maxConcurrency: 1.5 }))
  })
})

describe('HyprctlQuery: graceful degradation (规则 §2.2-4/5)', () => {
  it('⑧ locked failure → null, not an error', async () => {
    const runner: CommandRunner = async () => {
      throw Object.assign(new Error('gone'), { code: 1 })
    }
    const query = new HyprctlQuery({ runner })
    assert.equal(await query.locked(), null)
  })

  it('⑨ layers failure → {} (no occlusion judgement, no error)', async () => {
    const runner: CommandRunner = async () => {
      throw new Error('layers unsupported')
    }
    const query = new HyprctlQuery({ runner })
    assert.deepEqual(await query.layers(), {})
  })

  it('locked happy path parses {"locked": boolean}', async () => {
    const query = new HyprctlQuery({ runner: dispatchingRunner() })
    assert.equal(await query.locked(), false)
  })
})

describe('HyprctlQuery: cursorpos text parsing', () => {
  it('⑩ "1111, 543" → { x: 1111, y: 543 }', async () => {
    const query = new HyprctlQuery({ runner: dispatchingRunner() })
    assert.deepEqual(await query.cursorpos(), { x: 1111, y: 543 })
  })

  it('garbage cursorpos → HYPRCTL_UNAVAILABLE', async () => {
    const query = new HyprctlQuery({
      runner: async () => 'no-comma-here',
    })
    await assert.rejects(
      () => query.cursorpos(),
      (err: unknown) => {
        assert.ok(err instanceof CuaProviderError)
        assert.equal(err.code, 'HYPRCTL_UNAVAILABLE')
        return true
      },
    )
  })
})

describe('HyprctlQuery: fullState assembly', () => {
  it('six queries → reduced DesktopState (generation placeholder 0)', async () => {
    const record: string[] = []
    const query = new HyprctlQuery({ runner: dispatchingRunner(undefined, record) })
    const state = await query.fullState()
    assert.equal(state.generation, 0, 'store stamps generation later')
    assert.equal(state.windows.length, 3)
    assert.equal(state.activeWindow, '0xabc1230')
    assert.deepEqual(state.cursor, { x: 1111, y: 543 })
    assert.equal(state.focusedMonitor, 'eDP-1')
    const raw = JSON.parse(fixture('clients-simplified.json')) as RawClient[]
    assert.equal(state.windows.length, raw.length)
    // F7 回归锁：fullState 恰发六路查询，且不含 locked（locked 由 sessionLocked 探测独立查询）。
    assert.equal(record.length, 6, 'fullState issues exactly six queries')
    assert.ok(!record.includes('locked'), 'fullState must not query locked')
  })

  it('activewindow null → activeWindow null, everything unfocused', async () => {
    const query = new HyprctlQuery({
      runner: dispatchingRunner({ activewindow: 'null' }),
    })
    const state = await query.fullState()
    assert.equal(state.activeWindow, null)
    assert.ok(state.windows.every((w) => !w.focused))
  })
})
