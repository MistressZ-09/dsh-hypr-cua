// 最小 Wayland wire 客户端（移植自 dsh-hyprland lib/wayland/wire.js，GPL-3.0-only）。
// 只实现 wlr-virtual-pointer 所需片段：对象 id、消息帧（[object id][size<<16|opcode][args]）、
// 字符串填充、registry、wl_callback sync、display error 事件。wlr-virtual-pointer 不需要
// fd 传递，纯 Node 实现即可注入指针（wlr-virtual-pointer 协议细节）。
// 移植修正：旧版 open() 在 socket 连接失败时 promise 永不 settle（'error' 只走 #fail 不 reject）；
// 本版在 'error' 时 reject，调用方（VirtualPointer.ensure）得以降级 INPUT_UNAVAILABLE。
import { connect, type Socket } from 'node:net'
import { providerError } from '../../core/errors.ts'

/** 编码一个 uint32 参数（小端）。 */
export function u32(value: number): Buffer {
  const buffer = Buffer.alloc(4)
  buffer.writeUInt32LE(value >>> 0, 0)
  return buffer
}

/** 编码一个 int32 参数（小端）。 */
export function i32(value: number): Buffer {
  const buffer = Buffer.alloc(4)
  buffer.writeInt32LE(value | 0, 0)
  return buffer
}

/** 编码一个 wl_fixed_t（24.8 定点）。 */
export function fixed(value: number): Buffer {
  return i32(Math.round(Number(value) * 256))
}

/** 编码一个 Wayland 字符串（长度含 NUL，尾部填充到 4 字节倍数）。 */
export function wlString(value: string): Buffer {
  const bytes = Buffer.from(String(value) + '\0', 'utf8')
  const header = Buffer.alloc(4)
  header.writeUInt32LE(bytes.length, 0)
  const padding = Buffer.alloc((4 - (bytes.length % 4)) % 4)
  return Buffer.concat([header, bytes, padding])
}

/** 读一个 uint32 参数。 */
export function readU32(payload: Buffer, offset: number): number {
  return payload.readUInt32LE(offset)
}

/** Abort 形状错误（与 node AbortSignal 惯例一致）。 */
export function abortedError(): Error {
  const error = new Error('The operation was aborted.')
  error.name = 'AbortError'
  return error
}

export type EventHandler = (opcode: number, payload: Buffer) => void

/** 一条 Wayland 连接：对象 id 分配 + 事件分发循环。 */
export class WaylandConnection {
  private socket: Socket | null = null
  private buffer: Buffer = Buffer.alloc(0)
  private nextId = 2
  private handlers = new Map<number, EventHandler>()
  private pending = new Set<{ finish: (error: Error | null) => void }>()
  private error: Error | null = null
  private closed = false

  /** 打开连接。 */
  static open(socketPath: string): Promise<WaylandConnection> {
    const connection = new WaylandConnection()
    return connection.#connect(socketPath)
  }

  #connect(socketPath: string): Promise<WaylandConnection> {
    return new Promise<WaylandConnection>((resolve, reject) => {
      const socket = connect(socketPath)
      this.socket = socket
      socket.on('connect', () => resolve(this))
      // 移植修正：连接失败必须 reject（旧版只 #fail，open() 的 promise 悬挂）。
      socket.on('error', (error: Error) => {
        this.#fail(error)
        reject(error)
      })
      socket.on('close', () => {
        this.closed = true
        this.#fail(new Error('The Wayland connection closed.'))
      })
      socket.on('data', (chunk: Buffer) => this.#feed(chunk))
    })
  }

  get isClosed(): boolean {
    return this.closed
  }

  /** 最近一次 Wayland 协议/连接错误（诊断用）。 */
  get connectionError(): Error | null {
    return this.error
  }

  /** 分配一个对象 id。 */
  allocate(): number {
    return this.nextId++
  }

  /** 注册一个对象 id 的事件处理器；返回注销函数。 */
  on(objectId: number, handler: EventHandler): () => void {
    this.handlers.set(objectId, handler)
    return () => this.handlers.delete(objectId)
  }

  /** 发送一个请求。Buffer 参数原样拼接；number 参数按 u32 编码。 */
  send(objectId: number, opcode: number, ...args: (Buffer | number)[]): void {
    if (this.closed) {
      throw providerError('INPUT_UNAVAILABLE', 'The Wayland connection is closed.')
    }
    const body = Buffer.concat(
      args.map((arg) => (Buffer.isBuffer(arg) ? arg : u32(arg))),
    )
    const header = Buffer.alloc(8)
    header.writeUInt32LE(objectId >>> 0, 0)
    header.writeUInt32LE(((8 + body.length) << 16) | (opcode & 0xffff), 4)
    this.socket?.write(Buffer.concat([header, body]))
  }

  /** 往返 wl_display.sync，让挂起的 globals/事件送达。 */
  async roundtrip(signal?: AbortSignal): Promise<void> {
    // 连接已失败（协议错误/关闭/handler 异常）→ 立即拒绝，不空等 3s 超时。
    if (this.error) throw this.error
    const callbackId = this.allocate()
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const entry = {
        finish: (error: Error | null): void => {
          if (settled) return
          settled = true
          this.pending.delete(entry)
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          this.handlers.delete(callbackId)
          if (error) reject(error)
          else resolve()
        },
      }
      const onAbort = (): void => entry.finish(abortedError())
      const timer = setTimeout(
        () =>
          entry.finish(
            providerError(
              'INPUT_UNAVAILABLE',
              'Timed out waiting for the Wayland server.',
            ),
          ),
        3000,
      )
      this.pending.add(entry)
      signal?.addEventListener('abort', onAbort, { once: true })
      this.on(callbackId, (opcode) => {
        // wl_callback.done = opcode 0。
        if (opcode === 0) entry.finish(null)
      })
      // wl_display.sync：display(id 1)、opcode 0、参数 callback id。
      this.send(1, 0, callbackId)
    })
  }

  /** 关闭连接（合成器随即销毁指针对象）。 */
  close(): void {
    this.closed = true
    try {
      this.socket?.destroy()
    } catch {
      /* 已关闭 */
    }
    this.#fail(new Error('The Wayland connection was closed by the client.'))
  }

  #fail(error: Error): void {
    if (this.error === null) this.error = error
    for (const entry of [...this.pending]) entry.finish(this.error)
  }

  #feed(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk])
    while (this.buffer.length >= 8) {
      const objectId = this.buffer.readUInt32LE(0)
      const sizeOpcode = this.buffer.readUInt32LE(4)
      const size = sizeOpcode >>> 16
      if (size < 8 || this.buffer.length < size) return
      const payload = this.buffer.subarray(8, size)
      const opcode = sizeOpcode & 0xffff
      this.buffer = this.buffer.subarray(size)
      // display(id 1) opcode 0 = wl_display.error（sync 应答发给 callback 对象，不走这里）。
      // payload 布局：object(4) code(4) message_len(4) message…；长度不足 12 时跳过（防御）。
      if (objectId === 1 && opcode === 0 && payload.length >= 12) {
        const code = payload.readUInt32LE(4)
        const length = payload.readUInt32LE(8)
        const message = payload.subarray(12, 12 + Math.max(0, length - 1)).toString('utf8')
        const protocolError = providerError(
          'INPUT_UNAVAILABLE',
          'Wayland protocol error ' + code + ': ' + message,
        )
        this.error = protocolError
        this.#fail(protocolError)
        continue
      }
      const handler = this.handlers.get(objectId)
      if (handler) {
        try {
          handler(opcode, payload)
        } catch (error) {
          this.#fail(error instanceof Error ? error : new Error(String(error)))
        }
      }
    }
  }
}
