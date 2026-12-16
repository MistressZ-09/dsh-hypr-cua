// 假 Wayland 服务器（node:net Unix socket）：自动应答 wl_display.sync 与
// wl_registry.bind。从 wayland-wire.test.ts 机械提取（wire.test.ts 同形假件），
// 供 wayland-wire 单测与 exit-c1 真进程退出测试共用。
// 附加观测（C1 回归）：服务器侧连接计数 + 客户端连接关闭 Promise。
import { createServer, type Socket } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { u32, wlString } from '../../src/helper/sources/hyprland/wire.ts'

/** 一个已解析的客户端→服务器帧。 */
export interface Frame {
  objectId: number
  opcode: number
  /** 8 字节 header 之后的全部 body（wlString 自带填充，body 总是 4 的倍数）。 */
  body: Buffer
  raw: Buffer
}

export interface FakeServer {
  socketPath: string
  frames: Frame[]
  /** 向当前连接写任意字节（服务器→客户端方向）。 */
  write: (chunk: Buffer) => void
  /** 最近一次 get_virtual_pointer 请求里客户端分配的 pointer id。 */
  lastPointerId: () => number | null
  /** 服务器侧观察到的客户端连接总数（C1 回归：close 必须真断 socket）。 */
  connections: () => number
  /** 首个客户端连接关闭时 resolve；timeoutMs 内未观察到 → reject（C1 回归）。 */
  waitForClientClose: (timeoutMs: number) => Promise<void>
  stop: () => Promise<void>
}

/** 编码一个服务器→客户端事件帧。 */
export function encodeFrame(objectId: number, opcode: number, ...args: (Buffer | number)[]): Buffer {
  const body = Buffer.concat(args.map((arg) => (Buffer.isBuffer(arg) ? arg : u32(arg))))
  const header = Buffer.alloc(8)
  header.writeUInt32LE(objectId >>> 0, 0)
  header.writeUInt32LE(((8 + body.length) << 16) | (opcode & 0xffff), 4)
  return Buffer.concat([header, body])
}

/**
 * 启动假 Wayland 服务器。默认行为：
 * - wl_display.sync（id 1、opcode 0）→ 回 wl_callback.done（opcode 0、空 payload）；
 * - wl_registry.bind（id 1、opcode 1）→ 通告 globals。
 * @param globals 通告的 global 列表（autoSync=false 时忽略）。
 */
export async function startFakeServer(
  globals: ReadonlyArray<{ iface: string; name: number; version: number }> = [],
  options?: { autoSync?: boolean },
): Promise<FakeServer> {
  const autoSync = options?.autoSync ?? true
  const dir = await mkdtemp(join(tmpdir(), 'wayland-wire-'))
  const socketPath = join(dir, 'wayland-test')
  const frames: Frame[] = []
  let pointerId: number | null = null
  let current: Socket | null = null
  let connectionCount = 0
  let markClientClosed: (() => void) | null = null
  const clientClosed = new Promise<void>((resolve) => {
    markClientClosed = resolve
  })
  const server = createServer((socket) => {
    current = socket
    let buffer = Buffer.alloc(0)
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      while (buffer.length >= 8) {
        const objectId = buffer.readUInt32LE(0)
        const sizeOpcode = buffer.readUInt32LE(4)
        const size = sizeOpcode >>> 16
        if (size < 8 || buffer.length < size) break
        const body = buffer.subarray(8, size)
        const header = buffer.subarray(0, 8)
        buffer = buffer.subarray(size)
        frames.push({
          objectId,
          opcode: sizeOpcode & 0xffff,
          body: Buffer.from(body),
          raw: Buffer.concat([Buffer.from(header), Buffer.from(body)]),
        })
        if (autoSync && objectId === 1 && (sizeOpcode & 0xffff) === 0) {
          socket.write(encodeFrame(body.readUInt32LE(0), 0))
        }
        if (objectId === 1 && (sizeOpcode & 0xffff) === 1) {
          const registryId = body.readUInt32LE(0)
          for (const global of globals) {
            socket.write(
              encodeFrame(registryId, 0, u32(global.name), wlString(global.iface), u32(global.version)),
            )
          }
        }
        // get_virtual_pointer：opcode 0、seat=0、pointer id（body = [seat][id]）。
        if ((sizeOpcode & 0xffff) === 0 && body.length === 8 && body.readUInt32LE(0) === 0) {
          pointerId = body.readUInt32LE(4)
        }
      }
    })
    socket.on('close', () => {
      current = null
      markClientClosed?.()
    })
  })
  server.on('connection', () => {
    connectionCount += 1
  })
  await new Promise<void>((resolve) => server.listen(socketPath, resolve))
  return {
    socketPath,
    frames,
    write: (chunk: Buffer) => current?.write(chunk),
    lastPointerId: () => pointerId,
    connections: () => connectionCount,
    waitForClientClose: async (timeoutMs: number): Promise<void> => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          clientClosed,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => reject(new Error(`client close not observed within ${timeoutMs}ms`)),
              timeoutMs,
            )
          }),
        ])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    },
    stop: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(dir, { recursive: true, force: true })
    },
  }
}
