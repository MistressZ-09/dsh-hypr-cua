// M2 单测：S2 行解析 / socket 路径解析 / 退避重连时序 / stop / fixture 回放。
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import {
  HyprlandEventStream,
  RECONNECT_BACKOFF_BASE_MS,
  RECONNECT_BACKOFF_MAX_MS,
  parseS2Line,
  resolveSocketPath,
} from '../../src/helper/sources/hyprland/events.ts'
import type { NodeSocket, S2Event } from '../../src/helper/sources/hyprland/events.ts'

const tempDirs: string[] = []
after(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true })
})

describe('parseS2Line', () => {
  it('① name>>data 基本形状', () => {
    assert.deepEqual(parseS2Line('workspace>>10'), { name: 'workspace', data: '10' })
  })

  it('② payload 含逗号（activewindow>>class,title）', () => {
    assert.deepEqual(parseS2Line('activewindow>>firefox,Mozilla Firefox'), {
      name: 'activewindow',
      data: 'firefox,Mozilla Firefox',
    })
  })

  it('③ 只按第一个 >> 切分（payload 可含 >>）', () => {
    assert.deepEqual(parseS2Line('openwindow>>0x1,1,ns,a>>b'), {
      name: 'openwindow',
      data: '0x1,1,ns,a>>b',
    })
  })

  it('④ 空 payload（activespecial>>,monitor）', () => {
    assert.deepEqual(parseS2Line('activespecial>>,eDP-1'), {
      name: 'activespecial',
      data: ',eDP-1',
    })
  })

  it('⑤ 无 >> → null；空行 → null；仅 >> → name 空', () => {
    assert.equal(parseS2Line('garbage without separator'), null)
    assert.equal(parseS2Line(''), null)
    assert.deepEqual(parseS2Line('>>'), { name: '', data: '' })
  })

  it('⑥ 尾部 \\r 容忍', () => {
    assert.deepEqual(parseS2Line('workspace>>10\r'), { name: 'workspace', data: '10' })
  })
})

describe('resolveSocketPath', () => {
  it('① XDG_RUNTIME_DIR 缺失 → null', async () => {
    assert.equal(resolveSocketPath({}), null)
  })

  it('② XDG + signature 都在 → 规范路径', async () => {
    assert.equal(
      resolveSocketPath({ XDG_RUNTIME_DIR: '/run/user/1', HYPRLAND_INSTANCE_SIGNATURE: 'sig_1' }),
      '/run/user/1/hypr/sig_1/.socket2.sock',
    )
  })

  it('③ signature 缺失 + 唯一含 socket 的子目录 → 该路径', async () => {
    const dir = await mkdtemp(join(tmpdir(), 's2-resolve-'))
    tempDirs.push(dir)
    const hypr = join(dir, 'hypr')
    await mkdir(join(hypr, 'aaa_1_2'), { recursive: true })
    await writeFile(join(hypr, 'aaa_1_2', '.socket2.sock'), '')
    await mkdir(join(hypr, 'bbb_2_3'), { recursive: true }) // 无 socket → 不算候选
    assert.equal(
      resolveSocketPath({ XDG_RUNTIME_DIR: dir }),
      join(hypr, 'aaa_1_2', '.socket2.sock'),
    )
  })

  it('④ signature 缺失 + 0 个候选 → null；多个候选 → null', async () => {
    const empty = await mkdtemp(join(tmpdir(), 's2-resolve-empty-'))
    tempDirs.push(empty)
    assert.equal(resolveSocketPath({ XDG_RUNTIME_DIR: empty }), null)

    const multi = await mkdtemp(join(tmpdir(), 's2-resolve-multi-'))
    tempDirs.push(multi)
    const hypr = join(multi, 'hypr')
    await mkdir(join(hypr, 'one'), { recursive: true })
    await mkdir(join(hypr, 'two'), { recursive: true })
    await writeFile(join(hypr, 'one', '.socket2.sock'), '')
    await writeFile(join(hypr, 'two', '.socket2.sock'), '')
    assert.equal(resolveSocketPath({ XDG_RUNTIME_DIR: multi }), null)
  })

  it('⑤ hypr 目录不存在 → null（不抛）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 's2-resolve-nohypr-'))
    tempDirs.push(dir)
    assert.equal(resolveSocketPath({ XDG_RUNTIME_DIR: dir }), null)
  })
})

/** 手动驱动的假 socket：实现 NodeSocket 结构类型。 */
class FakeSocket implements NodeSocket {
  #handlers = new Map<string, Array<(...args: unknown[]) => void>>()
  destroyed = false
  on(ev: 'data', cb: (chunk: Buffer) => void): unknown
  on(ev: 'connect', cb: () => void): unknown
  on(ev: 'end' | 'close' | 'error', cb: () => void): unknown
  // 实现签名用 any[] 吸收各重载的 cb 形参差异（strictFunctionTypes 逆变检查）。
  on(ev: string, cb: (...args: any[]) => void): unknown { // eslint-disable-line @typescript-eslint/no-explicit-any
    const list = this.#handlers.get(ev) ?? []
    list.push(cb)
    this.#handlers.set(ev, list)
    return this
  }
  emit(ev: string, ...args: unknown[]): void {
    for (const cb of this.#handlers.get(ev) ?? []) cb(...args)
  }
  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.emit('close')
  }
  connect(): void {
    this.emit('connect')
  }
  data(text: string): void {
    this.emit('data', Buffer.from(text, 'utf8'))
  }
  fail(): void {
    this.emit('error')
    this.emit('close')
  }
}

/** 假 sleep：记录 delay 序列；返回可由测试手动 resolve 的 Promise。 */
function controlledSleep(): {
  sleep: (ms: number) => Promise<void>
  delays: number[]
  resolveNext: () => void
} {
  const delays: number[] = []
  const resolvers: Array<() => void> = []
  return {
    delays,
    sleep: (ms: number) => {
      delays.push(ms)
      return new Promise<void>((resolve) => {
        resolvers.push(resolve)
      })
    },
    resolveNext: () => {
      const resolve = resolvers.shift()
      if (resolve !== undefined) resolve()
    },
  }
}

/** 让微任务/宏任务链跑几轮。 */
async function flush(ticks = 8): Promise<void> {
  for (let i = 0; i < ticks; i++) await new Promise((resolve) => setImmediate(resolve))
}

function baseOptions(overrides: Partial<ConstructorParameters<typeof HyprlandEventStream>[0]>): ConstructorParameters<typeof HyprlandEventStream>[0] {
  return {
    onEvent: () => {},
    onReconnect: () => {},
    ...overrides,
  }
}

describe('HyprlandEventStream', () => {
  it('① 连接成功 → connected、onReconnect、onStateChange(true)；attempt 归零后首次失败退避 250ms', async () => {
    const sleepCtl = controlledSleep()
    const sockets: FakeSocket[] = []
    const reconnects: boolean[] = []
    const states: boolean[] = []
    const stream = new HyprlandEventStream(
      baseOptions({
        socketPath: '/fake/socket2.sock',
        onReconnect: () => {
          reconnects.push(true)
        },
        onStateChange: (connected) => {
          states.push(connected)
        },
        sleep: sleepCtl.sleep,
        connect: () => {
          const socket = new FakeSocket()
          sockets.push(socket)
          return socket
        },
        log: () => {},
      }),
    )
    stream.start()
    await flush()
    assert.equal(sockets.length, 1)
    sockets[0]?.connect()
    await flush()
    assert.equal(stream.connected, true)
    assert.deepEqual(reconnects, [true], '首连也触发 onReconnect')
    assert.deepEqual(states, [true])

    // 断开 → 退避 250ms（attempt 0）
    sockets[0]?.fail()
    await flush()
    assert.equal(stream.connected, false)
    assert.deepEqual(states, [true, false])
    assert.deepEqual(sleepCtl.delays, [RECONNECT_BACKOFF_BASE_MS])

    // 重连成功 → onReconnect 第二次；attempt 归零
    sleepCtl.resolveNext()
    await flush()
    assert.equal(sockets.length, 2)
    sockets[1]?.connect()
    await flush()
    assert.equal(reconnects.length, 2)
    sockets[1]?.fail()
    await flush()
    assert.deepEqual(sleepCtl.delays, [RECONNECT_BACKOFF_BASE_MS, RECONNECT_BACKOFF_BASE_MS], '重连成功后 attempt 归零')
    await stream.stop()
  })

  it('② 连续失败退避序列 = [250,500,1000,2000,4000,5000,5000]', async () => {
    const sleepCtl = controlledSleep()
    const stream = new HyprlandEventStream(
      baseOptions({
        socketPath: '/fake/socket2.sock',
        sleep: sleepCtl.sleep,
        connect: () => {
          const socket = new FakeSocket()
          // 连接即失败（ENOENT 形态：error + close）
          setImmediate(() => socket.fail())
          return socket
        },
        log: () => {},
      }),
    )
    stream.start()
    // 每轮：等 socket 自动失败 → 记录一个 delay → resolve 假 sleep → 下一轮。
    for (let i = 0; i < 7; i++) {
      await flush()
      assert.ok(sleepCtl.delays.length > i, `delay ${i} recorded`)
      sleepCtl.resolveNext()
      await flush()
    }
    // 第 8 次尝试的 delay 可能已排入（循环外），只断言前 7 个序列值。
    assert.deepEqual(sleepCtl.delays.slice(0, 7), [250, 500, 1000, 2000, 4000, 5000, 5000])
    assert.ok(sleepCtl.delays.length >= 7)
    assert.equal(RECONNECT_BACKOFF_MAX_MS, 5000)
    await stream.stop()
  })

  it('③ 数据缓冲：跨 chunk 切行、无 >> 行跳过、未知事件原样回调', async () => {
    const events: S2Event[] = []
    const logs: string[] = []
    const socket = new FakeSocket()
    const stream = new HyprlandEventStream(
      baseOptions({
        socketPath: '/fake/socket2.sock',
        onEvent: (ev) => {
          events.push(ev)
        },
        connect: () => socket,
        log: (msg) => {
          logs.push(msg)
        },
      }),
    )
    stream.start()
    await flush()
    socket.connect()
    // 首 chunk 半行 + 第二 chunk 补全
    socket.data('workspace>>1')
    socket.data('0\nopenwindow>>0x1,1,ns,t\n')
    await flush()
    assert.deepEqual(events, [
      { name: 'workspace', data: '10' },
      { name: 'openwindow', data: '0x1,1,ns,t' },
    ])
    // 无分隔行 → 跳过 + log
    socket.data('garbage\n')
    await flush()
    assert.equal(events.length, 2)
    assert.ok(logs.some((m) => m.includes('skipped unparsable')))
    // 未知事件名不过滤
    socket.data('focusedmon>>DP-1,2\n')
    await flush()
    assert.deepEqual(events[2], { name: 'focusedmon', data: 'DP-1,2' })
    await stream.stop()
  })

  it('④ stop() 后不再重连；重复 stop 安全', async () => {
    const sleepCtl = controlledSleep()
    let connectCount = 0
    const socket = new FakeSocket()
    const stream = new HyprlandEventStream(
      baseOptions({
        socketPath: '/fake/socket2.sock',
        sleep: sleepCtl.sleep,
        connect: () => {
          connectCount += 1
          return socket
        },
        log: () => {},
      }),
    )
    stream.start()
    await flush()
    assert.equal(connectCount, 1)
    socket.fail()
    await flush()
    assert.equal(sleepCtl.delays.length, 1, '已安排一次退避')
    await stream.stop()
    await stream.stop() // 重复调用安全
    sleepCtl.resolveNext() // 即使假 sleep 被 resolve，也不得再连
    await flush()
    assert.equal(connectCount, 1, 'stop 后无新连接')
    assert.equal(socket.destroyed, true)
  })

  it('⑤ socketPath 解析为 null → 不崩，按退避循环重试解析', async () => {
    const sleepCtl = controlledSleep()
    let connectCount = 0
    const states: boolean[] = []
    const stream = new HyprlandEventStream(
      baseOptions({
        // 不传 socketPath/connect 之外的兜底：connect 若被调用则计数。
        sleep: sleepCtl.sleep,
        onStateChange: (connected) => {
          states.push(connected)
        },
        connect: () => {
          connectCount += 1
          return new FakeSocket()
        },
        log: () => {},
      }),
    )
    // 用不存在的 XDG 目录保证 resolveSocketPath → null（覆盖 process.env 读取路径）。
    const dir = await mkdtemp(join(tmpdir(), 's2-null-path-'))
    tempDirs.push(dir)
    const savedXdg = process.env.XDG_RUNTIME_DIR
    const savedSig = process.env.HYPRLAND_INSTANCE_SIGNATURE
    process.env.XDG_RUNTIME_DIR = dir
    delete process.env.HYPRLAND_INSTANCE_SIGNATURE
    try {
      stream.start()
      await flush()
      assert.equal(connectCount, 0, '路径不可解析时不连接')
      assert.equal(sleepCtl.delays.length, 1)
      assert.equal(sleepCtl.delays[0], RECONNECT_BACKOFF_BASE_MS)
      assert.deepEqual(states, [], '未连接过 → 无 onStateChange(false)')
    } finally {
      if (savedXdg === undefined) delete process.env.XDG_RUNTIME_DIR
      else process.env.XDG_RUNTIME_DIR = savedXdg
      if (savedSig === undefined) delete process.env.HYPRLAND_INSTANCE_SIGNATURE
      else process.env.HYPRLAND_INSTANCE_SIGNATURE = savedSig
      await stream.stop()
    }
  })

  it('⑥ 多字节字符跨 chunk 拆散 → StringDecoder 重组，事件数据完整', async () => {
    const events: S2Event[] = []
    const sleepCtl = controlledSleep()
    const sockets: FakeSocket[] = []
    const stream = new HyprlandEventStream(
      baseOptions({
        socketPath: '/fake/socket2.sock',
        onEvent: (event) => {
          events.push(event)
        },
        sleep: sleepCtl.sleep,
        connect: () => {
          const socket = new FakeSocket()
          sockets.push(socket)
          return socket
        },
        log: () => {},
      }),
    )
    stream.start()
    await flush()
    sockets[0]?.connect()
    await flush()
    // 'windowopen>>0x1,窗口\n' 在 '窗'（E7 AA | 97）中间切开：旧实现 chunk.toString 会产生 U+FFFD。
    const line = Buffer.from('windowopen>>0x1,窗口\n', 'utf8')
    sockets[0]?.emit('data', line.subarray(0, 18)) // 'windowopen>>0x1,'（16 字节）+ E7 AA
    sockets[0]?.emit('data', line.subarray(18)) // 97 + 口（E5 8F A3）+ \n
    await flush()
    assert.deepEqual(events, [{ name: 'windowopen', data: '0x1,窗口' }])
    await stream.stop()
  })
})
