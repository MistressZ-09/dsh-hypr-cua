// M4 §7.1：atspi-client.test.ts——桥线协议/超时/重启/冷却/shutdown/空桥。
// 测试 seam：AtspiBridgeOptions.spawnImpl 替换 spawn，用 process.execPath -e 跑假桥脚本
// （真实子进程 + 真实管道，覆盖帧编解码、ready 握手、退出/重启编排）。
import assert from 'node:assert/strict'
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

import {
  AtspiBridgeError,
  createAtspiBridge,
  createDisabledBridge,
  type AtspiBridge,
} from '../../src/helper/atspi/client.ts'

// ---- 假桥脚本（node -e 运行；行为由 FAKE_MODE/FAKE_LOG/FAKE_STATE 驱动）----

const FAKE_SCRIPT = `
'use strict'
var fs = require('fs')
var mode = process.env.FAKE_MODE || 'ok'
var logPath = process.env.FAKE_LOG || ''
var statePath = process.env.FAKE_STATE || ''

// timeout-first-then-ok：进程启动时一次性判定（不能按请求判定，否则同一进程内
// 第 1 次 ping 写的 state 文件会让第 2 次 ping 误判为"新进程"而应答，永不触发第 2 次超时）。
// 无 state 文件 → 首个进程（对所有 ping 挂起）；有 state 文件 → 重启后的进程（应答）。
var isFirstProcess = true
if (mode === 'timeout-first-then-ok' && statePath) {
  if (fs.existsSync(statePath)) {
    isFirstProcess = false
  } else {
    fs.writeFileSync(statePath, '1')
  }
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n')
}

if (mode === 'die-before-ready') {
  process.stderr.write('fake bridge: dying before ready\\n')
  process.exit(1)
}

if (mode === 'split-multibyte-log') {
  // 'NOTE 窗口' + 换行 在 '窗'（E7 AA | 97）中间切开：验证客户端 StringDecoder 重组。
  var mbLine = Buffer.from('NOTE \\u7a97\\u53e3\\n', 'utf8')
  process.stdout.write(mbLine.subarray(0, 7))
  process.stdout.write(mbLine.subarray(7))
}

emit({ event: 'ready', atspiVersion: [2, 44, 0] })

var buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', function (chunk) {
  buf += chunk
  var idx
  while ((idx = buf.indexOf('\\n')) >= 0) {
    var line = buf.slice(0, idx)
    buf = buf.slice(idx + 1)
    if (line.trim() === '') continue
    var frame
    try {
      frame = JSON.parse(line)
    } catch (e) {
      continue
    }
    if (logPath) {
      try { fs.appendFileSync(logPath, line + '\\n') } catch (e) {}
    }
    handle(frame)
  }
})

function shouldHang(command) {
  if (mode === 'timeout-all') return true
  if (mode.indexOf('timeout-on:') === 0 && mode.slice('timeout-on:'.length) === command) return true
  if (mode === 'timeout-first-then-ok' && command === 'ping') {
    return isFirstProcess
  }
  return false
}

function handle(frame) {
  var id = frame.id
  var command = frame.command
  if (command === 'shutdown') {
    emit({ id: id, ok: true, result: {} })
    process.exit(0)
  }
  if (shouldHang(command)) return
  if (mode.indexOf('exit-on:') === 0 && mode.slice('exit-on:'.length) === command) {
    process.exit(3)
  }
  if (command === 'ping') {
    emit({ id: id, ok: true, result: { atspiVersion: [2, 44, 0], pid: 4242 } })
  } else if (command === 'listApps') {
    emit({ id: id, ok: true, result: { apps: [{ name: 'zenity', pid: 4242, childCount: 3 }] } })
  } else if (command === 'listFrames') {
    if (frame.params && frame.params.app === 'nope') {
      emit({ id: id, ok: false, error: { code: 'NOT_FOUND', message: 'app nope not found' } })
    } else {
      emit({ id: id, ok: true, result: { frames: [{ index: 0, title: 'Dialog', role: 'frame', childCount: 2 }] } })
    }
  } else if (command === 'readTree') {
    emit({ id: id, ok: true, result: { readId: 'r1', nodes: [{ n: 1, role: 'frame', name: 'Dialog', depth: 0, targetable: true }], truncated: false, depthTruncated: false, unreadable: 0, visited: 1 } })
  } else if (command === 'getExtents') {
    // 先写一行非 JSON（客户端应转 onLog 并继续解析后续帧）。
    process.stdout.write('garbage-stdout-line\\n')
    emit({ id: id, ok: true, result: { x: 10, y: 20, w: 100, h: 30 } })
  } else if (command === 'listActions') {
    emit({ id: id, ok: true, result: { actions: ['Click', 'Press'] } })
  } else if (command === 'doAction') {
    process.stderr.write('fake-stderr-cmd\\n')
    emit({ id: id, ok: true, result: { dispatched: true } })
  } else if (command === 'setValue') {
    emit({ id: id, ok: true, result: { dispatched: true } })
  } else if (command === 'selectText') {
    emit({ id: id, ok: true, result: { dispatched: true } })
  } else if (command === 'releaseRead') {
    emit({ id: id, ok: true, result: {} })
  } else {
    emit({ id: id, ok: false, error: { code: 'BRIDGE_INTERNAL', message: 'unknown command ' + String(command) } })
  }
}
`

interface SpawnHarness {
  spawnImpl: typeof spawn
  spawnCount: () => number
  spawned: ChildProcess[]
}

function makeSpawnHarness(env: Record<string, string>): SpawnHarness {
  const spawned: ChildProcess[] = []
  let count = 0
  const spawnImpl = ((
    _command: string,
    _args: readonly string[],
    options?: SpawnOptions,
  ): ChildProcess => {
    count += 1
    const proc = spawn(process.execPath, ['-e', FAKE_SCRIPT], {
      ...options,
      env: { ...options?.env, ...env },
    })
    spawned.push(proc)
    return proc
  }) as unknown as typeof spawn
  return { spawnImpl, spawnCount: () => count, spawned }
}

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }
})

function makeBridge(
  mode: string,
  overrides?: {
    requestTimeoutMs?: number
    readTreeTimeoutMs?: number
    onLog?: (line: string) => void
    extraEnv?: Record<string, string>
  },
): { bridge: AtspiBridge; harness: SpawnHarness } {
  const extraEnv = overrides?.extraEnv ?? {}
  const harness = makeSpawnHarness({ FAKE_MODE: mode, ...extraEnv })
  const bridge = createAtspiBridge({
    pythonExec: process.execPath,
    scriptPath: 'fake-bridge',
    env: {},
    requestTimeoutMs: overrides?.requestTimeoutMs,
    readTreeTimeoutMs: overrides?.readTreeTimeoutMs,
    onLog: overrides?.onLog,
    spawnImpl: harness.spawnImpl,
  })
  return { bridge, harness }
}

function codeOf(error: unknown): string | undefined {
  return error instanceof AtspiBridgeError ? error.code : undefined
}

describe('AtspiBridge：线协议 + id 关联（§7.1）', () => {
  it('lazy：未 spawn 前 available=true（冷却判定，非进程存在判定）', () => {
    const { bridge, harness } = makeBridge('ok')
    assert.equal(bridge.available, true)
    assert.equal(harness.spawnCount(), 0, 'lazy spawn：首次请求前不 spawn')
    void bridge.shutdown()
  })

  it('A2：ready 握手期多字节字符跨 chunk 拆散 → onLog 收到重组完整行', async () => {
    const logs: string[] = []
    const { bridge } = makeBridge('split-multibyte-log', { onLog: (line) => logs.push(line) })
    try {
      assert.deepEqual(await bridge.ping(), { atspiVersion: [2, 44, 0], pid: 4242 })
      assert.ok(
        logs.includes('NOTE 窗口'),
        `onLog must receive the reassembled line: ${JSON.stringify(logs)}`,
      )
    } finally {
      await bridge.shutdown()
    }
  })

  it('请求/应答 round-trip：ping/listApps/listFrames/readTree/getExtents/listActions/doAction/setValue/selectText/releaseRead', async () => {
    const dir = makeTempDir('atspi-client-wire-')
    const logPath = path.join(dir, 'frames.log')
    const { bridge } = makeBridge('ok', { extraEnv: { FAKE_LOG: logPath } })
    try {
      assert.deepEqual(await bridge.ping(), { atspiVersion: [2, 44, 0], pid: 4242 })
      assert.deepEqual(await bridge.listApps(), [{ name: 'zenity', pid: 4242, childCount: 3 }])
      assert.deepEqual(await bridge.listFrames('zenity'), [
        { index: 0, title: 'Dialog', role: 'frame', childCount: 2 },
      ])
      const read = await bridge.readTree({
        app: 'zenity',
        frame: 0,
        maxNodes: 800,
        maxDepth: 25,
        details: true,
        includeMenus: false,
      })
      assert.equal(read.readId, 'r1')
      assert.equal(read.nodes.length, 1)
      assert.deepEqual(await bridge.getExtents('r1:1'), { x: 10, y: 20, w: 100, h: 30 })
      assert.deepEqual(await bridge.listActions('r1:1'), ['Click', 'Press'])
      assert.deepEqual(await bridge.doAction('r1:1', 'Click', 'arg'), { dispatched: true })
      assert.deepEqual(await bridge.doAction('r1:1'), { dispatched: true })
      assert.deepEqual(await bridge.setValue('r1:1', 'hello'), { dispatched: true })
      assert.deepEqual(await bridge.selectText('r1:1', { text: 'hello' }), { dispatched: true })
      await bridge.releaseRead('r1')

      // 线格式：每行一个 JSON 帧 {id, command, params}；id 唯一、req-N 递增。
      const frames = fs
        .readFileSync(logPath, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as { id: string; command: string; params: Record<string, unknown> })
      assert.equal(frames.length, 11)
      assert.deepEqual(
        frames.map((frame) => frame.command),
        ['ping', 'listApps', 'listFrames', 'readTree', 'getExtents', 'listActions', 'doAction', 'doAction', 'setValue', 'selectText', 'releaseRead'],
      )
      assert.equal(frames[0].command, 'ping')
      assert.deepEqual(frames[0].params, {})
      assert.equal(frames[2].command, 'listFrames')
      assert.deepEqual(frames[2].params, { app: 'zenity' })
      assert.equal(frames[3].command, 'readTree')
      assert.deepEqual(frames[3].params, {
        app: 'zenity',
        frame: 0,
        maxNodes: 800,
        maxDepth: 25,
        details: true,
        includeMenus: false,
      })
      assert.equal(frames[6].command, 'doAction')
      assert.deepEqual(frames[6].params, { element: 'r1:1', action: 'Click', argument: 'arg' })
      assert.equal(frames[7].command, 'doAction')
      assert.deepEqual(frames[7].params, { element: 'r1:1' }, 'action/argument 省略 → 不带字段')
      assert.equal(frames[8].command, 'setValue')
      assert.deepEqual(frames[8].params, { element: 'r1:1', value: 'hello' })
      assert.equal(frames[9].command, 'selectText')
      assert.deepEqual(frames[9].params, { element: 'r1:1', text: 'hello' })
      assert.equal(frames[10].command, 'releaseRead')
      assert.deepEqual(frames[10].params, { readId: 'r1' })
      // id 唯一且格式 req-<seq>-<ts>。
      const ids = frames.map((frame) => frame.id)
      assert.equal(new Set(ids).size, ids.length)
      for (const id of ids) assert.match(id, /^req-\d+-\d+$/)
    } finally {
      await bridge.shutdown()
    }
  })

  it('错误帧 → AtspiBridgeError(code, message)；ok=false 不 resolve', async () => {
    const { bridge } = makeBridge('ok')
    try {
      await assert.rejects(
        bridge.listFrames('nope'),
        (error: unknown) => {
          assert.equal(codeOf(error), 'NOT_FOUND')
          assert.match(String((error as Error).message), /app nope not found/)
          return true
        },
      )
      // 错误帧不毒化管线：后续请求正常。
      assert.deepEqual(await bridge.ping(), { atspiVersion: [2, 44, 0], pid: 4242 })
    } finally {
      await bridge.shutdown()
    }
  })

  it('onLog：stderr 行 + 非 JSON stdout 行转发，管线不中断', async () => {
    const logs: string[] = []
    const { bridge } = makeBridge('ok', { onLog: (line) => logs.push(line) })
    try {
      assert.deepEqual(await bridge.getExtents('r1:1'), { x: 10, y: 20, w: 100, h: 30 })
      assert.ok(logs.includes('garbage-stdout-line'), `非 JSON stdout 行应转 onLog：${JSON.stringify(logs)}`)
      await bridge.doAction('r1:1')
      assert.ok(logs.includes('fake-stderr-cmd'), `stderr 行应转 onLog：${JSON.stringify(logs)}`)
    } finally {
      await bridge.shutdown()
    }
  })
})

describe('AtspiBridge：超时（§2.2/§7.1）', () => {
  it('命令超时 → AtspiBridgeError TIMEOUT（message 含命令名与预算）', async () => {
    const { bridge } = makeBridge('timeout-on:ping', { requestTimeoutMs: 150 })
    try {
      await assert.rejects(
        bridge.ping(),
        (error: unknown) => {
          assert.equal(codeOf(error), 'TIMEOUT')
          assert.match(String((error as Error).message), /ping timed out after 150ms/)
          return true
        },
      )
    } finally {
      await bridge.shutdown()
    }
  })

  it('readTree 用独立预算 readTreeTimeoutMs（普通命令预算不影响）', async () => {
    const { bridge } = makeBridge('timeout-on:readTree', {
      requestTimeoutMs: 5_000,
      readTreeTimeoutMs: 150,
    })
    try {
      await assert.rejects(
        bridge.readTree({ app: 'zenity', frame: 0, maxNodes: 10, maxDepth: 5, details: false, includeMenus: false }),
        (error: unknown) => {
          assert.equal(codeOf(error), 'TIMEOUT')
          assert.match(String((error as Error).message), /readTree timed out after 150ms/)
          return true
        },
      )
      // 同桥普通命令仍正常（预算独立、管线存活）。
      assert.deepEqual(await bridge.ping(), { atspiVersion: [2, 44, 0], pid: 4242 })
    } finally {
      await bridge.shutdown()
    }
  })

  it('连续 2 次超时 → kill+重启；下次请求经新进程成功', async () => {
    const dir = makeTempDir('atspi-client-streak-')
    const { bridge, harness } = makeBridge('timeout-first-then-ok', {
      requestTimeoutMs: 150,
      extraEnv: { FAKE_STATE: path.join(dir, 'state') },
    })
    try {
      await assert.rejects(bridge.ping(), (error: unknown) => codeOf(error) === 'TIMEOUT')
      await assert.rejects(bridge.ping(), (error: unknown) => codeOf(error) === 'TIMEOUT')
      // 第 3 次：旧进程已被 SIGKILL，ensureReady 重新 spawn（假桥状态文件已置位 → 应答）。
      assert.deepEqual(await bridge.ping(), { atspiVersion: [2, 44, 0], pid: 4242 })
      assert.equal(harness.spawnCount(), 2, '两次超时后应恰好重启一次')
    } finally {
      await bridge.shutdown()
    }
  })
})

describe('AtspiBridge：进程退出与重启（§2.5/§7.1）', () => {
  it('请求中进程退出 → pending 全 reject（BRIDGE_INTERNAL exited）；下次请求重启成功', async () => {
    const { bridge, harness } = makeBridge('exit-on:readTree')
    try {
      await bridge.ping() // 建立连接。
      const spawnsBefore = harness.spawnCount()
      await assert.rejects(
        bridge.readTree({ app: 'zenity', frame: 0, maxNodes: 10, maxDepth: 5, details: false, includeMenus: false }),
        (error: unknown) => {
          assert.equal(codeOf(error), 'BRIDGE_INTERNAL')
          assert.match(String((error as Error).message), /process exited \(code=3, signal=null\)/)
          return true
        },
      )
      // 退出后下次请求触发重启（lazy，立即 spawn，不等 250ms backoff 定时器）。
      assert.deepEqual(await bridge.ping(), { atspiVersion: [2, 44, 0], pid: 4242 })
      assert.equal(harness.spawnCount(), spawnsBefore + 1)
    } finally {
      await bridge.shutdown()
    }
  })

  it('退出后重启定时器（backoff[0]=250ms）自动拉起，无需新请求', async () => {
    const { bridge, harness } = makeBridge('exit-on:ping')
    try {
      await assert.rejects(bridge.ping())
      assert.equal(harness.spawnCount(), 1)
      // 等 250ms backoff + spawn/握手时间。
      await new Promise((resolve) => setTimeout(resolve, 600))
      assert.equal(harness.spawnCount(), 2, 'backoff 定时器应自动重启桥')
      assert.equal(bridge.available, true)
    } finally {
      await bridge.shutdown()
    }
  })

  it('4 连败启动失败 → available=false + 30s 冷却（错误信息含 cooldown）', async () => {
    const { bridge, harness } = makeBridge('die-before-ready')
    try {
      for (let i = 0; i < 4; i++) {
        await assert.rejects(
          bridge.ping(),
          (error: unknown) => {
            assert.equal(codeOf(error), 'BRIDGE_INTERNAL')
            assert.match(String((error as Error).message), /exited before ready \(code=1, signal=null\)/)
            return true
          },
        )
      }
      assert.equal(harness.spawnCount(), 4)
      assert.equal(bridge.available, false, '4 连败后进入冷却')
      await assert.rejects(
        bridge.ping(),
        (error: unknown) => {
          assert.equal(codeOf(error), 'BRIDGE_INTERNAL')
          assert.match(String((error as Error).message), /cooldown after 4 consecutive start failures/)
          return true
        },
      )
      assert.equal(harness.spawnCount(), 4, '冷却中不再 spawn')
    } finally {
      await bridge.shutdown()
    }
  })
})

describe('AtspiBridge：shutdown（§2.5/§7.1）', () => {
  it('shutdown 帧 → 进程退出；available=false；后续请求 reject shutting down', async () => {
    const { bridge } = makeBridge('ok')
    await bridge.ping()
    await bridge.shutdown()
    assert.equal(bridge.available, false)
    await assert.rejects(
      bridge.ping(),
      (error: unknown) => {
        assert.equal(codeOf(error), 'BRIDGE_INTERNAL')
        assert.match(String((error as Error).message), /shutting down/)
        return true
      },
    )
    // 幂等：重复 shutdown 不抛。
    await bridge.shutdown()
  })

  it('shutdown 时 pending 请求被 reject（bridge is shutting down）', async () => {
    const { bridge } = makeBridge('timeout-on:readTree')
    const pending = bridge.readTree({
      app: 'zenity',
      frame: 0,
      maxNodes: 10,
      maxDepth: 5,
      details: false,
      includeMenus: false,
    })
    // 等请求帧送达假桥（假桥对该命令永不响应）。
    await new Promise((resolve) => setTimeout(resolve, 80))
    const rejection = assert.rejects(
      pending,
      (error: unknown) => {
        assert.equal(codeOf(error), 'BRIDGE_INTERNAL')
        assert.match(String((error as Error).message), /bridge is shutting down/)
        return true
      },
    )
    await bridge.shutdown()
    await rejection
  })

  it('未 spawn 时 shutdown 直接返回（no-op）', async () => {
    const { bridge, harness } = makeBridge('ok')
    await bridge.shutdown()
    assert.equal(harness.spawnCount(), 0)
    assert.equal(bridge.available, false)
  })
})

describe('AtspiBridge：空桥（DISABLE/fixture，§2.5/§7.1）', () => {
  it('createDisabledBridge：available=false，全方法 reject BRIDGE_INTERNAL，shutdown 正常', async () => {
    const bridge = createDisabledBridge('unit-test reason')
    assert.equal(bridge.available, false)
    for (const call of [
      () => bridge.ping(),
      () => bridge.listApps(),
      () => bridge.listFrames('x'),
      () => bridge.readTree({ app: 'x', frame: 0, maxNodes: 1, maxDepth: 1, details: false, includeMenus: false }),
      () => bridge.getExtents('r1:1'),
      () => bridge.listActions('r1:1'),
      () => bridge.doAction('r1:1'),
      () => bridge.setValue('r1:1', 'v'),
      () => bridge.selectText('r1:1', { text: 't' }),
      () => bridge.releaseRead('r1'),
    ]) {
      await assert.rejects(
        call(),
        (error: unknown) => {
          assert.equal(codeOf(error), 'BRIDGE_INTERNAL')
          assert.match(String((error as Error).message), /disabled: unit-test reason/)
          return true
        },
      )
    }
    await bridge.shutdown() // resolve，不抛。
  })

  it('createAtspiBridge：DSH_HYPR_CUA_ATSPI_DISABLE=1 → 空桥', () => {
    const saved = process.env.DSH_HYPR_CUA_ATSPI_DISABLE
    process.env.DSH_HYPR_CUA_ATSPI_DISABLE = '1'
    try {
      const bridge = createAtspiBridge()
      assert.equal(bridge.available, false)
    } finally {
      if (saved === undefined) delete process.env.DSH_HYPR_CUA_ATSPI_DISABLE
      else process.env.DSH_HYPR_CUA_ATSPI_DISABLE = saved
    }
  })

  it('createAtspiBridge：DSH_HYPR_CUA_FIXTURE_DIR 非空 → 空桥（fixture 模式不 spawn）', () => {
    const saved = process.env.DSH_HYPR_CUA_FIXTURE_DIR
    process.env.DSH_HYPR_CUA_FIXTURE_DIR = '/tmp/fixture'
    try {
      const bridge = createAtspiBridge()
      assert.equal(bridge.available, false)
    } finally {
      if (saved === undefined) delete process.env.DSH_HYPR_CUA_FIXTURE_DIR
      else process.env.DSH_HYPR_CUA_FIXTURE_DIR = saved
    }
  })
})
