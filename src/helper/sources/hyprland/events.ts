// S2 事件流订阅器：连 .socket2.sock，按行解析 'name>>data'，
// 事件只作失效信号（调用方 onEvent → store.invalidate，不做增量补丁）。
// 断流/连接失败 → 指数退避重连（250ms 起，上限 5000ms，architecture.md §4:119）；
// 重连成功 → onReconnect（main 接 store.refresh，generation+1）。
// 连接工厂与 sleep 均为注入 seam（对齐 client.ts:39-40 的 runner seam 模式），
// 退避时序与重连行为可单测（mock S2 server）。
import net from 'node:net'
import { StringDecoder } from 'node:string_decoder'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/** S2 事件：name 无 '>>' 前缀，data 为 '>>' 后原文（可含逗号/空）。 */
export interface S2Event {
  name: string
  data: string
}

/**
 * 单行解析：'name>>data' → S2Event；无 '>>' / 空行 → null（调用方跳过）。
 * 只按第一个 '>>' 切分（payload 可含 '>>'，如窗口 title）。
 */
export function parseS2Line(line: string): S2Event | null {
  if (typeof line !== 'string') return null
  const trimmed = line.replace(/\r$/, '')
  if (trimmed === '') return null
  const sep = trimmed.indexOf('>>')
  if (sep < 0) return null
  return { name: trimmed.slice(0, sep), data: trimmed.slice(sep + 2) }
}

/**
 * socket 路径解析：
 * 1) XDG_RUNTIME_DIR 与 HYPRLAND_INSTANCE_SIGNATURE 都在 →
 *    `${XDG_RUNTIME_DIR}/hypr/${HYPRLAND_INSTANCE_SIGNATURE}/.socket2.sock`；
 * 2) signature 缺失 → readdir `${XDG_RUNTIME_DIR}/hypr/`，找唯一含 .socket2.sock 的子目录；
 *    0 个或多个 → null。
 * XDG_RUNTIME_DIR 缺失 → null。null = S2 不可用（调用方按断流处理，TTL 兜底）。
 */
export function resolveSocketPath(env: NodeJS.ProcessEnv): string | null {
  const xdg = env.XDG_RUNTIME_DIR
  if (typeof xdg !== 'string' || xdg === '') return null
  const hyprDir = join(xdg, 'hypr')
  const sig = env.HYPRLAND_INSTANCE_SIGNATURE
  if (typeof sig === 'string' && sig !== '') {
    return join(hyprDir, sig, '.socket2.sock')
  }
  let entries: string[]
  try {
    entries = readdirSync(hyprDir)
  } catch {
    return null
  }
  const candidates: string[] = []
  for (const entry of entries) {
    const candidate = join(hyprDir, entry, '.socket2.sock')
    if (existsSync(candidate)) candidates.push(candidate)
  }
  if (candidates.length !== 1) return null
  return candidates[0] as string
}

/** 重连退避常量（architecture.md §4:119：250→5000ms 指数）。 */
export const RECONNECT_BACKOFF_BASE_MS = 250
export const RECONNECT_BACKOFF_MAX_MS = 5000

/**
 * 连接返回的流的结构类型（避免直接依赖 net.Socket 具体类型，便于 seam）。
 * net.Socket 天然满足；测试假 socket 只需实现这些方法与事件。
 */
export interface NodeSocket {
  on(ev: 'data', cb: (chunk: Buffer) => void): unknown
  on(ev: 'connect', cb: () => void): unknown
  on(ev: 'end' | 'close' | 'error', cb: () => void): unknown
  destroy(): void
}

export interface HyprlandEventStreamOptions {
  /** 缺省 = resolveSocketPath(process.env)。 */
  socketPath?: string
  /** 每个解析成功的事件回调一次（含未知事件名；架构 §2.2「未知事件一律 → 全量重查」）。 */
  onEvent: (ev: S2Event) => void
  /** 连接建立后回调（首连与重连都触发；main 接 store.refresh）。 */
  onReconnect: () => void
  /** 连接状态变化回调（建立/断开时触发；main 接 store.setStreamConnected）。 */
  onStateChange?: (connected: boolean) => void
  /** 测试 seam：默认 net.connect({ path })。 */
  connect?: () => NodeSocket
  /** 测试 seam：默认 setTimeout 包装。 */
  sleep?: (ms: number) => Promise<void>
  /** 默认 process.stderr.write。 */
  log?: (msg: string) => void
}

/**
 * S2 订阅器。行为规格：
 * - 连接成功 → connected=true、退避 attempt 归零、onReconnect()（首连与重连都触发）；
 * - 数据按 \n 切行（末段不满一行留缓冲），每行 parseS2Line，null 跳过；
 * - 断开（end/close/error）或连接失败 → connected=false、退避重连
 *   delay = min(BASE * 2^attempt, MAX)，attempt 从 0：250, 500, 1000, 2000, 4000, 5000, 5000…；
 * - stop() 后不再重连、destroy 当前 socket（否则事件循环常驻，main.ts EOF 路径会挂）；
 * - socketPath 解析为 null → 不连接，按退避循环重试解析+连接（会话签名可能后到）。
 * 不抛错：一切失败走退避 + log。
 */
export class HyprlandEventStream {
  #options: HyprlandEventStreamOptions
  #socket: NodeSocket | null = null
  #connected = false
  #stopped = false
  #attempt = 0
  #buffer = ''
  // A2：StringDecoder 保留跨 chunk 的多字节半字符（chunk.toString 会产生 U+FFFD）。
  #decoder = new StringDecoder('utf8')
  #sleep: (ms: number) => Promise<void>
  #log: (msg: string) => void
  #waitTimer: ReturnType<typeof setTimeout> | undefined

  constructor(options: HyprlandEventStreamOptions) {
    this.#options = options
    // 默认 sleep：登记 timer 句柄，stop() 可清除（否则 EOF 后退避定时器常驻事件循环）。
    this.#sleep =
      options.sleep ??
      ((ms: number) =>
        new Promise<void>((resolve) => {
          this.#waitTimer = setTimeout(() => {
            this.#waitTimer = undefined
            resolve()
          }, ms)
        }))
    this.#log =
      options.log ??
      ((msg: string) => {
        process.stderr.write(`dsh-hypr-cua helper: ${msg}\n`)
      })
  }

  get connected(): boolean {
    return this.#connected
  }

  /** 立即尝试连接；失败/断开 → 指数退避重连（不抛）。 */
  start(): void {
    if (this.#stopped) return
    this.#tryConnect()
  }

  /** 关 socket、清退避定时器；重复调用安全。之后不再重连。 */
  async stop(): Promise<void> {
    this.#stopped = true
    if (this.#waitTimer !== undefined) {
      clearTimeout(this.#waitTimer)
      this.#waitTimer = undefined
    }
    const socket = this.#socket
    this.#socket = null
    if (socket !== null) {
      // #socket 已置 null：destroy 触发的 close 回调因 socket 身份检查直接返回。
      socket.destroy()
    }
    if (this.#connected) {
      this.#connected = false
      this.#options.onStateChange?.(false)
    }
  }

  #tryConnect(): void {
    if (this.#stopped) return
    const socketPath = this.#options.socketPath ?? resolveSocketPath(process.env)
    if (socketPath === null) {
      this.#log('S2 socket path unresolved; retrying with backoff')
      this.#scheduleReconnect()
      return
    }
    const connect = this.#options.connect ?? (() => net.connect({ path: socketPath }))
    let socket: NodeSocket
    try {
      socket = connect()
    } catch (error) {
      this.#log(`S2 connect failed: ${String(error)}`)
      this.#scheduleReconnect()
      return
    }
    this.#socket = socket
    this.#buffer = ''
    this.#decoder = new StringDecoder('utf8')
    socket.on('connect', () => {
      if (this.#stopped || this.#socket !== socket) return
      this.#connected = true
      this.#attempt = 0
      this.#options.onReconnect()
      this.#options.onStateChange?.(true)
    })
    socket.on('data', (chunk: Buffer) => {
      if (this.#stopped || this.#socket !== socket) return
      this.#consume(chunk)
    })
    const onDown = (): void => {
      if (this.#stopped || this.#socket !== socket) return
      this.#socket = null
      socket.destroy()
      const wasConnected = this.#connected
      this.#connected = false
      if (wasConnected) this.#options.onStateChange?.(false)
      this.#scheduleReconnect()
    }
    socket.on('end', onDown)
    socket.on('close', onDown)
    socket.on('error', onDown)
  }

  /** 累积 chunk，按 \n 切行；末段不满一行留缓冲。null 行跳过（log）。 */
  #consume(chunk: Buffer): void {
    this.#buffer += this.#decoder.write(chunk)
    let newlineIndex = this.#buffer.indexOf('\n')
    while (newlineIndex >= 0) {
      const line = this.#buffer.slice(0, newlineIndex)
      this.#buffer = this.#buffer.slice(newlineIndex + 1)
      const event = parseS2Line(line)
      if (event !== null) {
        this.#options.onEvent(event)
      } else if (line !== '') {
        this.#log(`skipped unparsable S2 line: ${line}`)
      }
      newlineIndex = this.#buffer.indexOf('\n')
    }
  }

  /** delay = min(BASE * 2^attempt, MAX)，attempt 递增后安排下一次 #tryConnect。 */
  #scheduleReconnect(): void {
    if (this.#stopped) return
    const delay = Math.min(
      RECONNECT_BACKOFF_BASE_MS * 2 ** this.#attempt,
      RECONNECT_BACKOFF_MAX_MS,
    )
    this.#attempt += 1
    this.#log(`S2 disconnected; reconnecting in ${delay}ms`)
    void this.#sleep(delay).then(() => {
      if (this.#stopped) return
      this.#tryConnect()
    })
  }
}
