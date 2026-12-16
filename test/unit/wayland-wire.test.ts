// M3 Wayland wire / virtual-pointer 单元测试：序列化、帧解析、ensure 握手、
// motion/button/scroll/drag 帧序列（规格 §8.1「wire 序列化/帧」）。
// 假 Wayland 服务器：test/fixtures/fake-wayland-server.ts（node:net Unix socket，
// 自动应答 wl_display.sync 与 registry.bind；与 exit-c1.test.ts 共用）。
import assert from 'node:assert/strict'
import { mkdtemp, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { CuaProviderError } from '../../src/helper/core/errors.ts'
import {
  encodeFrame,
  startFakeServer,
  type FakeServer,
} from '../fixtures/fake-wayland-server.ts'
import {
  WaylandConnection,
  abortedError,
  fixed,
  i32,
  readU32,
  u32,
  wlString,
} from '../../src/helper/sources/hyprland/wire.ts'
import {
  BUTTONS,
  MANAGER_INTERFACE,
  VirtualPointer,
  resolveWaylandSocket,
} from '../../src/helper/sources/hyprland/virtual-pointer.ts'

function codeIs(code: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof CuaProviderError && error.code === code
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

describe('wire：u32 / i32 / fixed / wlString 序列化', () => {
  it('u32：小端、>>>0 归一', () => {
    assert.deepEqual(u32(0), Buffer.from([0, 0, 0, 0]))
    assert.deepEqual(u32(1), Buffer.from([1, 0, 0, 0]))
    assert.deepEqual(u32(0xffffffff), Buffer.from([0xff, 0xff, 0xff, 0xff]))
    assert.deepEqual(u32(-1), Buffer.from([0xff, 0xff, 0xff, 0xff]))
  })

  it('i32：小端、|0 截断', () => {
    assert.deepEqual(i32(1), Buffer.from([1, 0, 0, 0]))
    assert.deepEqual(i32(-1), Buffer.from([0xff, 0xff, 0xff, 0xff]))
    assert.deepEqual(i32(-256), Buffer.from([0x00, 0xff, 0xff, 0xff]))
  })

  it('fixed：24.8 定点（round(v*256)）', () => {
    assert.deepEqual(fixed(1), Buffer.from([0x00, 0x01, 0x00, 0x00]))
    assert.deepEqual(fixed(0.5), Buffer.from([0x80, 0x00, 0x00, 0x00]))
    assert.deepEqual(fixed(-1), Buffer.from([0x00, 0xff, 0xff, 0xff]))
    assert.deepEqual(fixed(15), u32(3840)) // scroll notch：15*256
    assert.deepEqual(fixed(0.4), i32(102)) // 0.4*256=102.4→102
    assert.deepEqual(fixed(0.6), i32(154)) // 0.6*256=153.6→154
  })

  it('wlString：长度含 NUL、尾部填充到 4 字节倍数', () => {
    const ab = wlString('ab') // 'ab\0' = 3 字节 + 1 填充
    assert.equal(ab.length, 8)
    assert.equal(ab.readUInt32LE(0), 3)
    assert.equal(ab.subarray(4, 7).toString('utf8'), 'ab\0')
    assert.equal(ab[7], 0)
    assert.equal(wlString('').length, 8)
    assert.equal(wlString('abc').length, 8) // 无填充
    assert.equal(wlString('abcd').length, 12) // 5 字节 + 3 填充
    const cn = wlString('中')
    assert.equal(cn.readUInt32LE(0), Buffer.byteLength('中\0', 'utf8'))
  })

  it('readU32 / abortedError', () => {
    assert.equal(readU32(Buffer.from([1, 0, 0, 0, 2, 0, 0, 0]), 4), 2)
    assert.equal(abortedError().name, 'AbortError')
  })
})

describe('wire：WaylandConnection 帧收发', () => {
  it('send：header = [objectId][size<<16|opcode]，Buffer 原样、number 按 u32', async () => {
    const server = await startFakeServer()
    try {
      const connection = await WaylandConnection.open(server.socketPath)
      connection.send(5, 3, u32(7), wlString('x'))
      await wait(50)
      const frame = server.frames[0]
      assert.ok(frame)
      assert.equal(frame.objectId, 5)
      assert.equal(frame.opcode, 3)
      // body = u32(7) + wlString('x')（8 字节）= 12 → size 20
      assert.equal(frame.raw.readUInt32LE(4), (20 << 16) | 3)
      assert.deepEqual(frame.body, Buffer.concat([u32(7), wlString('x')]))
      connection.close()
    } finally {
      await server.stop()
    }
  })

  it('事件分发：跨 chunk 的帧拼包后恰好派发一次', async () => {
    const server = await startFakeServer()
    try {
      const connection = await WaylandConnection.open(server.socketPath)
      const received: Array<{ opcode: number; payload: Buffer }> = []
      connection.on(9, (opcode, payload) => received.push({ opcode, payload }))
      await wait(30)
      const frame = encodeFrame(9, 2, u32(0x110), u32(1))
      server.write(frame.subarray(0, 5)) // 半个 header
      await wait(20)
      server.write(frame.subarray(5)) // 其余
      await wait(30)
      assert.equal(received.length, 1)
      assert.equal(received[0].opcode, 2)
      assert.deepEqual(received[0].payload, Buffer.concat([u32(0x110), u32(1)]))
      connection.close()
    } finally {
      await server.stop()
    }
  })

  it('roundtrip：sync → callback.done 后 resolve；abort → AbortError', async () => {
    // autoSync=false：服务器不应答 sync，用于测 abort 路径。
    const server = await startFakeServer([], { autoSync: false })
    try {
      const connection = await WaylandConnection.open(server.socketPath)
      const controller = new AbortController()
      const pending = connection.roundtrip(controller.signal)
      controller.abort()
      await assert.rejects(pending, (error: unknown) => {
        assert.equal((error as Error).name, 'AbortError')
        return true
      })
      connection.close()
    } finally {
      await server.stop()
    }
    // 正常路径：autoSync 服务器应答 sync。
    const server2 = await startFakeServer()
    try {
      const connection = await WaylandConnection.open(server2.socketPath)
      await connection.roundtrip()
      const sync = server2.frames.find((frame) => frame.objectId === 1 && frame.opcode === 0)
      assert.ok(sync)
      connection.close()
    } finally {
      await server2.stop()
    }
  })

  it('display error 事件：置 connectionError（INPUT_UNAVAILABLE）并拒绝挂起 roundtrip', async () => {
    const server = await startFakeServer([], { autoSync: false })
    try {
      const connection = await WaylandConnection.open(server.socketPath)
      // wl_display.error：payload = object(4) code(4) message_len(4) message…
      server.write(encodeFrame(1, 0, u32(0), u32(4), u32(6), Buffer.from('oops\0')))
      await wait(80)
      assert.ok(connection.connectionError)
      assert.match(connection.connectionError.message, /Wayland protocol error 4: oops/)
      await assert.rejects(connection.roundtrip(), (error: unknown) => {
        assert.ok(error instanceof CuaProviderError)
        assert.equal(error.code, 'INPUT_UNAVAILABLE')
        return true
      })
      connection.close()
    } finally {
      await server.stop()
    }
  })

  it('close 后 send → INPUT_UNAVAILABLE；open 失败必须 reject（移植修正）', async () => {
    const server = await startFakeServer()
    try {
      const connection = await WaylandConnection.open(server.socketPath)
      connection.close()
      assert.equal(connection.isClosed, true)
      assert.throws(() => connection.send(1, 0), codeIs('INPUT_UNAVAILABLE'))
    } finally {
      await server.stop()
    }
    await assert.rejects(
      WaylandConnection.open(join(tmpdir(), 'definitely-missing-wayland')),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        return true
      },
    )
  })
})

describe('virtual-pointer：ensure 握手', () => {
  const managerGlobal = { iface: MANAGER_INTERFACE, name: 2, version: 3 }

  it('registry bind → manager 通告 → get_virtual_pointer → ready', async () => {
    const server = await startFakeServer([managerGlobal])
    const vp = new VirtualPointer({ socketPath: server.socketPath })
    try {
      await vp.ensure()
      assert.equal(vp.ready, true)
      // manager bind 帧：registry 对象、opcode 0、[name][iface][version][manager id]
      const bind = server.frames.find(
        (frame) => frame.objectId !== 1 && frame.opcode === 0 && frame.body.length > 12,
      )
      assert.ok(bind)
      assert.equal(bind.body.readUInt32LE(0), 2) // manager.name
      const ifaceLen = bind.body.readUInt32LE(4)
      assert.equal(bind.body.subarray(8, 8 + ifaceLen - 1).toString('utf8'), MANAGER_INTERFACE)
      const versionOffset = 8 + ifaceLen + ((4 - (ifaceLen % 4)) % 4)
      assert.equal(bind.body.readUInt32LE(versionOffset), 2) // version clamp：min(3,2)
      // get_virtual_pointer：seat=0 + pointer id
      assert.ok(server.lastPointerId() !== null)
      // 两次 sync 往返（bind 后 + create pointer 后）
      const syncs = server.frames.filter((frame) => frame.objectId === 1 && frame.opcode === 0)
      assert.equal(syncs.length, 2)
    } finally {
      vp.close()
      await server.stop()
    }
  })

  it('manager 缺失 → INPUT_UNAVAILABLE（降级信息），连接关闭', async () => {
    const server = await startFakeServer([{ iface: 'wl_output', name: 2, version: 4 }])
    const vp = new VirtualPointer({ socketPath: server.socketPath })
    try {
      await assert.rejects(vp.ensure(), (error: unknown) => {
        assert.ok(error instanceof CuaProviderError)
        assert.equal(error.code, 'INPUT_UNAVAILABLE')
        assert.match(error.message, /does not advertise zwlr_virtual_pointer_manager_v1/)
        return true
      })
      assert.equal(vp.ready, false)
    } finally {
      vp.close()
      await server.stop()
    }
  })

  it('socket 缺失 → resolveWaylandSocket 报 INPUT_UNAVAILABLE', async () => {
    await assert.rejects(
      resolveWaylandSocket({}),
      (error: unknown) => {
        assert.ok(error instanceof CuaProviderError)
        assert.equal(error.code, 'INPUT_UNAVAILABLE')
        assert.match(error.message, /XDG_RUNTIME_DIR/)
        return true
      },
    )
  })

  it('resolveWaylandSocket：WAYLAND_DISPLAY 优先，回退扫描 wayland-N', async () => {
    const server = await startFakeServer()
    const dir = await mkdtemp(join(tmpdir(), 'wayland-rt-'))
    try {
      const moved = join(dir, 'wayland-7')
      await rename(server.socketPath, moved)
      // 无 WAYLAND_DISPLAY → 扫描命中 wayland-7
      assert.equal(await resolveWaylandSocket({ XDG_RUNTIME_DIR: dir }), moved)
      // 显式名字
      assert.equal(
        await resolveWaylandSocket({ XDG_RUNTIME_DIR: dir, WAYLAND_DISPLAY: 'wayland-7' }),
        moved,
      )
      // 显式绝对路径
      assert.equal(
        await resolveWaylandSocket({ XDG_RUNTIME_DIR: dir, WAYLAND_DISPLAY: moved }),
        moved,
      )
      // 显式名字不存在 → 回退扫描
      assert.equal(
        await resolveWaylandSocket({ XDG_RUNTIME_DIR: dir, WAYLAND_DISPLAY: 'wayland-99' }),
        moved,
      )
      // runtime dir 里无候选 → INPUT_UNAVAILABLE
      const empty = await mkdtemp(join(tmpdir(), 'wayland-empty-'))
      try {
        await assert.rejects(
          resolveWaylandSocket({ XDG_RUNTIME_DIR: empty }),
          codeIs('INPUT_UNAVAILABLE'),
        )
      } finally {
        await rm(empty, { recursive: true, force: true })
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
      await server.stop()
    }
  })
})

describe('virtual-pointer：motion / button / scroll / drag 帧序列', () => {
  async function connected(): Promise<{ vp: VirtualPointer; server: FakeServer }> {
    const server = await startFakeServer([
      { iface: MANAGER_INTERFACE, name: 2, version: 2 },
    ])
    const vp = new VirtualPointer({ socketPath: server.socketPath })
    await vp.ensure()
    // 清掉握手帧，帧断言从干净状态开始。
    server.frames.length = 0
    return { vp, server }
  }

  it('moveTo：+0.5 中心归一化到 65535、夹取 [0,65535]、返回原坐标', async () => {
    const { vp, server } = await connected()
    try {
      const box = { x: 0, y: 0, w: 320, h: 180 }
      vp.moveTo(100, 50, box)
      await wait(30) // 服务器侧 data 事件异步到达
      const frame = server.frames[0]
      assert.ok(frame)
      assert.equal(frame.opcode, 1) // motion_absolute
      assert.equal(frame.objectId, server.lastPointerId())
      // body 布局：[time(0)][x(4)][y(8)][w(12)][h(16)]
      const x = frame.body.readUInt32LE(4)
      const y = frame.body.readUInt32LE(8)
      assert.equal(x, Math.round(((100 + 0.5) / 320) * 65535))
      assert.equal(y, Math.round(((50 + 0.5) / 180) * 65535))
      assert.equal(frame.body.readUInt32LE(12), 65535)
      assert.equal(frame.body.readUInt32LE(16), 65535)
      // 夹取：负坐标 → 0；超界 → 65535
      vp.moveTo(-5, -5, box)
      await wait(20)
      assert.equal(server.frames[1].body.readUInt32LE(4), 0)
      assert.equal(server.frames[1].body.readUInt32LE(8), 0)
      vp.moveTo(9999, 9999, box)
      await wait(20)
      assert.equal(server.frames[2].body.readUInt32LE(4), 65535)
      assert.equal(server.frames[2].body.readUInt32LE(8), 65535)
      // 无 box → width/height 视为 1（任何正坐标都夹到 65535）
      vp.moveTo(3, 2, null)
      await wait(20)
      assert.equal(server.frames[3].body.readUInt32LE(4), 65535)
      // 返回值是原坐标
      assert.deepEqual(vp.moveTo(100, 50, box), { x: 100, y: 50 })
    } finally {
      vp.close()
      await server.stop()
    }
  })

  it('nudgeFocus：+1x、−1x 相对 move + frame（三条请求）', async () => {
    const { vp, server } = await connected()
    try {
      vp.nudgeFocus()
      await wait(30)
      assert.equal(server.frames.length, 3)
      assert.equal(server.frames[0].opcode, 0) // motion relative
      // body 布局：[time(0)][dx(4)][dy(8)]
      assert.deepEqual(server.frames[0].body.subarray(4, 8), fixed(1))
      assert.deepEqual(server.frames[0].body.subarray(8, 12), fixed(0))
      assert.equal(server.frames[1].opcode, 0)
      assert.deepEqual(server.frames[1].body.subarray(4, 8), fixed(-1))
      assert.equal(server.frames[2].opcode, 4) // frame
    } finally {
      vp.close()
      await server.stop()
    }
  })

  it('buttonDown/buttonUp：evdev 码 + state 1/0 + frame；未知键 → INVALID_ARGUMENT', async () => {
    const { vp, server } = await connected()
    try {
      vp.buttonDown('left')
      await wait(30)
      assert.equal(server.frames[0].opcode, 2)
      // body 布局：[time(0)][button(4)][state(8)]
      assert.equal(server.frames[0].body.readUInt32LE(4), BUTTONS.left) // 0x110 = 272
      assert.equal(server.frames[0].body.readUInt32LE(8), 1)
      assert.equal(server.frames[1].opcode, 4)
      vp.buttonUp('right')
      await wait(20)
      assert.equal(server.frames[2].body.readUInt32LE(4), BUTTONS.right)
      assert.equal(server.frames[2].body.readUInt32LE(8), 0)
      // 数字直通
      vp.buttonDown(330)
      await wait(20)
      assert.equal(server.frames[4].body.readUInt32LE(4), 330)
      assert.throws(() => vp.buttonDown('nope'), codeIs('INVALID_ARGUMENT'))
    } finally {
      vp.close()
      await server.stop()
    }
  })

  it('scroll：每 notch = axis + axis_source + axis_discrete(round(v/15)) + frame', async () => {
    const { vp, server } = await connected()
    try {
      await vp.scroll({ dy: 15, steps: 2, intervalMs: 0 })
      await wait(30)
      assert.equal(server.frames.length, 8) // 每 notch 4 条 × 2
      for (let notch = 0; notch < 2; notch += 1) {
        const base = notch * 4
        assert.equal(server.frames[base].opcode, 3) // axis
        // axis body：[time(0)][axis(4)][value(8)]
        assert.equal(server.frames[base].body.readUInt32LE(4), 0) // vertical
        assert.deepEqual(server.frames[base].body.subarray(8, 12), fixed(15))
        assert.equal(server.frames[base + 1].opcode, 5) // axis_source
        assert.equal(server.frames[base + 1].body.readUInt32LE(0), 0) // wheel
        assert.equal(server.frames[base + 2].opcode, 7) // axis_discrete
        // axis_discrete body：[time(0)][axis(4)][value(8)][discrete(12)]
        assert.equal(server.frames[base + 2].body.readUInt32LE(4), 0) // vertical
        assert.equal(server.frames[base + 2].body.readUInt32LE(12), 1) // round(15/15)=1
        assert.equal(server.frames[base + 3].opcode, 4) // frame
      }
      // 负方向：frames[8..11]，discrete = -1（u32 0xffffffff）在 frames[10]
      await vp.scroll({ dy: -15, steps: 1, intervalMs: 0 })
      await wait(20)
      assert.equal(server.frames[10].body.readUInt32LE(12), 0xffffffff)
      // 双轴：frames[12..18]，vertical + horizontal 各一组，共用一个 frame（7 条）
      await vp.scroll({ dx: 15, dy: 15, steps: 1, intervalMs: 0 })
      await wait(20)
      assert.equal(server.frames.length, 19)
      assert.equal(server.frames[12].body.readUInt32LE(4), 0) // vertical first
      assert.equal(server.frames[15].body.readUInt32LE(4), 1) // horizontal
      assert.equal(server.frames[18].opcode, 4)
      // 双 0 → INVALID_ARGUMENT
      await assert.rejects(vp.scroll({ dx: 0, dy: 0 }), codeIs('INVALID_ARGUMENT'))
      // steps 0 → 1 notch（frames[19..22]）
      await vp.scroll({ dy: 15, steps: 0, intervalMs: 0 })
      await wait(20)
      assert.equal(server.frames.length, 23)
    } finally {
      vp.close()
      await server.stop()
    }
  })

  it('drag：moveTo → buttonDown → 插值 moveTo → 静止 140ms → buttonUp', async () => {
    const { vp, server } = await connected()
    try {
      const box = { x: 0, y: 0, w: 320, h: 180 }
      const started = Date.now()
      await vp.drag({ x: 10, y: 10 }, { x: 200, y: 100 }, box, {
        button: 'left',
        durationMs: 100,
        steps: 2,
      })
      const elapsed = Date.now() - started
      await wait(30)
      // 16 + 16 + 步间 50 + 140 静止 ≈ 220ms 以上
      assert.ok(elapsed >= 180, `drag should settle before release, elapsed=${elapsed}`)
      const opcodes = server.frames.map((frame) => frame.opcode)
      assert.equal(opcodes.filter((opcode) => opcode === 1).length, 3) // from + 2 插值
      assert.equal(opcodes.filter((opcode) => opcode === 2).length, 2) // down + up
      const firstButton = server.frames.find((frame) => frame.opcode === 2)
      assert.ok(firstButton)
      assert.equal(firstButton.body.readUInt32LE(4), BUTTONS.left)
      assert.equal(firstButton.body.readUInt32LE(8), 1)
      const lastButton = [...server.frames].reverse().find((frame) => frame.opcode === 2)
      assert.ok(lastButton)
      assert.equal(lastButton.body.readUInt32LE(8), 0)
    } finally {
      vp.close()
      await server.stop()
    }
  })

  it('drag（durationMs=0）：moveTo → down+frame → moveTo → up+frame', async () => {
    const { vp, server } = await connected()
    try {
      await vp.drag({ x: 10, y: 10 }, { x: 200, y: 100 }, { x: 0, y: 0, w: 320, h: 180 })
      await wait(40)
      assert.deepEqual(
        server.frames.map((frame) => frame.opcode),
        [1, 2, 4, 1, 2, 4],
      )
    } finally {
      vp.close()
      await server.stop()
    }
  })

  it('close 后操作 → INPUT_UNAVAILABLE；ensure 可重连', async () => {
    const { vp, server } = await connected()
    try {
      vp.close()
      assert.equal(vp.ready, false)
      assert.throws(() => vp.moveTo(1, 1, null), codeIs('INPUT_UNAVAILABLE'))
      await vp.ensure()
      assert.equal(vp.ready, true)
      server.frames.length = 0
      vp.moveTo(1, 1, null)
      await wait(30)
      assert.equal(server.frames.length, 1)
    } finally {
      vp.close()
      await server.stop()
    }
  })

  it('close 真断 socket：ensure → scroll → close 后服务器在 2s 内观察到客户端连接关闭（C1）', async () => {
    // 既有 close 测试只验行为幂等（ready/INPUT_UNAVAILABLE/重连），不验 socket 真的断开。
    // C1 回归：helper 退出路径靠 pointer.close() 释放常驻 socket handle；若 close 不断
    // socket，Host waitForClose（无超时）会挂住。本测试钉死「close 真断 socket」。
    const { vp, server } = await connected()
    try {
      assert.equal(server.connections(), 1)
      await vp.scroll({ dy: 15, steps: 1, intervalMs: 0 })
      vp.close()
      await server.waitForClientClose(2000)
    } finally {
      vp.close()
      await server.stop()
    }
  })

  it('未 ensure 直接操作 → INPUT_UNAVAILABLE（not connected）', () => {
    const vp = new VirtualPointer({ socketPath: join(tmpdir(), 'no-such-socket') })
    assert.throws(() => vp.moveTo(1, 1, null), codeIs('INPUT_UNAVAILABLE'))
    assert.throws(() => vp.nudgeFocus(), codeIs('INPUT_UNAVAILABLE'))
  })
})
