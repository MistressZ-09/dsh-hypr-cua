import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

/**
 * AT-SPI 桥客户端：常驻 python 子进程 + JSONL stdio 行协议。
 *
 * 契约要点：
 * - 行缓冲解析 stdout；id 关联 pending；帧 {id, ok, result|error}。
 * - 每请求超时（缺省 5000ms；readTree 15000ms）→ reject AtspiBridgeError('TIMEOUT')；
 *   连续 2 次超时 → kill + 重启。
 * - 桥进程退出/意外断流 → 全部 pending reject（BRIDGE_INTERNAL）；重启 backoff
 *   [250, 500, 1000, 2000] ms；连续 4 次启动失败 → available=false 冷却 30s，
 *   冷却结束后首次请求触发 lazy 重试 spawn。
 * - cancel 语义在 helper 侧（main.ts）；本客户端不做请求中途放弃。
 * - DSH_HYPR_CUA_ATSPI_DISABLE=1 或 fixture 模式（DSH_HYPR_CUA_FIXTURE_DIR）→
 *   createAtspiBridge 返回空桥（不 spawn），全部方法 reject → helper 映射
 *   ACCESSIBILITY_UNAVAILABLE。
 */

/** 桥错误码族。'TIMEOUT' 为 BridgeErrorCode 之外的附加码。 */
export type BridgeErrorCode =
  | 'NOT_FOUND'
  | 'ELEMENT_GONE'
  | 'ACTION_NOT_FOUND'
  | 'UNSUPPORTED_INTERFACE'
  | 'INVALID_ARGUMENT'
  | 'BRIDGE_INTERNAL'
  | 'TIMEOUT'

export class AtspiBridgeError extends Error {
  readonly code: BridgeErrorCode
  constructor(code: BridgeErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'AtspiBridgeError'
    this.code = code
  }
}

/** AT-SPI 矩形（桥 getExtents / details extents）。x/y 为窗口相对坐标
 *  （CoordType.WINDOW；Wayland 下 AT-SPI 给不了全局屏幕坐标），
 *  全局原点由 InputController 注入时刻加。 */
export interface AtspiRect {
  x: number
  y: number
  w: number
  h: number
}

export interface AtspiApp {
  name: string
  /** 进程 id；取不到 → -1。 */
  pid: number
  childCount: number
}

export interface AtspiFrame {
  /** app 直接子节点中的 index（readTree 的 frame 参数）。 */
  index: number
  title: string
  role: string
  childCount: number
}

export interface AtspiNode {
  n: number
  role: string
  name: string
  depth: number
  targetable: boolean
  /** 不可目标原因（附加字段，桥侧提供；tree.ts 渲染用）。 */
  reason?: 'offscreen' | 'hidden' | 'defunct'
  description?: string
  extents?: AtspiRect
  actions?: string[]
  value?: string
  unreadable?: boolean
}

export interface ReadTreeParams {
  app: string
  frame: number
  maxNodes: number
  maxDepth: number
  details: boolean
  includeMenus: boolean
}

export interface ReadTreeResult {
  readId: string
  nodes: AtspiNode[]
  truncated: boolean
  depthTruncated: boolean
  unreadable: number
  visited: number
}

export interface SelectTextParams {
  text: string
  prefix?: string
  suffix?: string
  selectionType?: 'text' | 'cursor_before' | 'cursor_after'
}

/** 桥方法面。 */
export interface AtspiBridge {
  /** false = 禁用/冷却中（fixture、DISABLE、4 连败冷却）；调用方据此回退。 */
  readonly available: boolean
  ping(): Promise<{ atspiVersion: number[]; pid: number }>
  listApps(): Promise<AtspiApp[]>
  listFrames(app: string): Promise<AtspiFrame[]>
  readTree(params: ReadTreeParams): Promise<ReadTreeResult>
  getExtents(element: string): Promise<AtspiRect>
  listActions(element: string): Promise<string[]>
  doAction(element: string, action?: string, argument?: unknown): Promise<{ dispatched: boolean }>
  setValue(element: string, value: unknown): Promise<{ dispatched: boolean }>
  selectText(element: string, params: SelectTextParams): Promise<{ dispatched: boolean }>
  releaseRead(readId: string): Promise<void>
  shutdown(): Promise<void>
}

export interface AtspiBridgeOptions {
  /** 缺省 env DSH_HYPR_CUA_PYTHON ?? 'python3'。 */
  pythonExec?: string
  /** 缺省 <helper>/atspi/bridge.py（import.meta.dirname 解析）。 */
  scriptPath?: string
  /** spawn env 附加（缺省继承 process.env；channel 透传 DBUS_SESSION_BUS_ADDRESS）。 */
  env?: Record<string, string>
  /** 普通命令超时预算，缺省 5000ms。 */
  requestTimeoutMs?: number
  /** readTree 超时预算，缺省 15000ms。 */
  readTreeTimeoutMs?: number
  /** 非 JSON stdout 行 / stderr 转发（main.ts 加 '[atspi-bridge] ' 前缀写 stderr）。 */
  onLog?: (line: string) => void
  /** 测试 seam：替换 spawn（缺省 node:child_process spawn）。 */
  spawnImpl?: typeof spawn
}

const RESTART_BACKOFF_MS = [250, 500, 1000, 2000]
const MAX_START_FAILURES = 4
const COOLDOWN_MS = 30_000
const READY_TIMEOUT_MS = 3_000
const SHUTDOWN_GRACE_MS = 500
const SHUTDOWN_KILL_GRACE_MS = 200

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  timer: NodeJS.Timeout
}

interface FrameResponse {
  id?: unknown
  ok?: unknown
  result?: unknown
  error?: { code?: unknown; message?: unknown }
}

/** 空桥（禁用态）：全部方法 reject BRIDGE_INTERNAL（helper 映射 ACCESSIBILITY_UNAVAILABLE）。 */
export function createDisabledBridge(reason: string): AtspiBridge {
  const reject = (): Promise<never> =>
    Promise.reject(new AtspiBridgeError('BRIDGE_INTERNAL', `AT-SPI bridge is disabled: ${reason}`))
  return {
    available: false,
    ping: reject,
    listApps: reject,
    listFrames: () => reject(),
    readTree: () => reject(),
    getExtents: () => reject(),
    listActions: () => reject(),
    doAction: () => reject(),
    setValue: () => reject(),
    selectText: () => reject(),
    releaseRead: () => reject(),
    shutdown: () => Promise.resolve(),
  }
}

class LiveBridge implements AtspiBridge {
  #pythonExec: string
  #scriptPath: string
  #env: Record<string, string>
  #requestTimeoutMs: number
  #readTreeTimeoutMs: number
  #onLog: ((line: string) => void) | undefined
  #spawnImpl: typeof spawn
  #proc: ChildProcess | null = null
  #pending = new Map<string, Pending>()
  #seq = 0
  #buffer = ''
  #ready: Promise<void> | null = null
  #starting: Promise<void> | null = null
  #startFailures = 0
  #restartAttempt = 0
  #cooldownUntil = 0
  #timeoutStreak = 0
  #stopping = false
  #restartTimer: NodeJS.Timeout | null = null

  constructor(options: AtspiBridgeOptions) {
    this.#pythonExec = options.pythonExec ?? process.env.DSH_HYPR_CUA_PYTHON ?? 'python3'
    this.#scriptPath =
      options.scriptPath ??
      path.join(path.dirname(fileURLToPath(import.meta.url)), 'bridge.py')
    this.#env = options.env ?? {}
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 5_000
    this.#readTreeTimeoutMs = options.readTreeTimeoutMs ?? 15_000
    this.#onLog = options.onLog
    this.#spawnImpl = options.spawnImpl ?? spawn
  }

  /**
   * available 语义：false 仅在「重启冷却中」或 shutdown 后。
   * 不能用「#proc 非空」判定——lazy spawn 下首次请求前 #proc 为 null，
   * 若以此门控 getState 的 AT-SPI 分支则永远不触发 spawn。
   * 冷却结束后 available 恢复 true → 下一次请求经 ensureReady 触发重试 spawn。
   */
  get available(): boolean {
    if (this.#stopping) return false
    return Date.now() >= this.#cooldownUntil
  }

  // ---- 公共方法面 ----

  ping(): Promise<{ atspiVersion: number[]; pid: number }> {
    return this.#request('ping', {}, this.#requestTimeoutMs) as Promise<{
      atspiVersion: number[]
      pid: number
    }>
  }

  async listApps(): Promise<AtspiApp[]> {
    const result = (await this.#request('listApps', {}, this.#requestTimeoutMs)) as {
      apps?: unknown
    }
    return Array.isArray(result.apps) ? (result.apps as AtspiApp[]) : []
  }

  async listFrames(app: string): Promise<AtspiFrame[]> {
    const result = (await this.#request('listFrames', { app }, this.#requestTimeoutMs)) as {
      frames?: unknown
    }
    return Array.isArray(result.frames) ? (result.frames as AtspiFrame[]) : []
  }

  readTree(params: ReadTreeParams): Promise<ReadTreeResult> {
    return this.#request(
      'readTree',
      {
        app: params.app,
        frame: params.frame,
        maxNodes: params.maxNodes,
        maxDepth: params.maxDepth,
        details: params.details,
        includeMenus: params.includeMenus,
      },
      this.#readTreeTimeoutMs,
    ) as Promise<ReadTreeResult>
  }

  getExtents(element: string): Promise<AtspiRect> {
    return this.#request('getExtents', { element }, this.#requestTimeoutMs) as Promise<AtspiRect>
  }

  listActions(element: string): Promise<string[]> {
    return this.#request('listActions', { element }, this.#requestTimeoutMs).then((result) => {
      const actions = (result as { actions?: unknown }).actions
      return Array.isArray(actions) ? (actions as string[]) : []
    })
  }

  doAction(element: string, action?: string, argument?: unknown): Promise<{ dispatched: boolean }> {
    const params: Record<string, unknown> = { element }
    if (action !== undefined) params.action = action
    if (argument !== undefined) params.argument = argument
    return this.#request('doAction', params, this.#requestTimeoutMs) as Promise<{
      dispatched: boolean
    }>
  }

  setValue(element: string, value: unknown): Promise<{ dispatched: boolean }> {
    return this.#request('setValue', { element, value }, this.#requestTimeoutMs) as Promise<{
      dispatched: boolean
    }>
  }

  selectText(element: string, params: SelectTextParams): Promise<{ dispatched: boolean }> {
    return this.#request(
      'selectText',
      { element, ...params },
      this.#requestTimeoutMs,
    ) as Promise<{ dispatched: boolean }>
  }

  async releaseRead(readId: string): Promise<void> {
    await this.#request('releaseRead', { readId }, this.#requestTimeoutMs)
  }

  /** helper 退出路径：shutdown 帧 → 500ms 宽限 → SIGTERM → 200ms → SIGKILL。 */
  async shutdown(): Promise<void> {
    this.#stopping = true
    this.#clearRestartTimer()
    const proc = this.#proc
    if (proc === null) return
    this.#proc = null
    const exited = new Promise<void>((resolve) => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        resolve()
      }
      proc.once('exit', done)
      try {
        this.#send({ id: `shutdown-${Date.now()}`, command: 'shutdown', params: {} })
      } catch {
        // 管道已关：直接走信号路径。
      }
      const termTimer = setTimeout(() => {
        try {
          proc.kill('SIGTERM')
        } catch {
          done()
          return
        }
        const killTimer = setTimeout(() => {
          try {
            proc.kill('SIGKILL')
          } catch {
            /* 已退出 */
          }
          done()
        }, SHUTDOWN_KILL_GRACE_MS)
        killTimer.unref?.()
      }, SHUTDOWN_GRACE_MS)
      termTimer.unref?.()
    })
    this.#rejectAllPending(new AtspiBridgeError('BRIDGE_INTERNAL', 'bridge is shutting down'))
    await exited
  }

  // ---- 请求管线 ----

  #request(command: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    return this.#ensureReady().then(() => this.#sendRequest(command, params, timeoutMs))
  }

  /** 确保桥可用：冷却中 → 立即抛；启动中 → 复用 single-flight；否则 spawn。 */
  async #ensureReady(): Promise<void> {
    if (this.#stopping) {
      throw new AtspiBridgeError('BRIDGE_INTERNAL', 'AT-SPI bridge is shutting down')
    }
    if (this.#proc !== null && this.#ready !== null) {
      // 进程活着且握手完成（或握手中）——ready 未完成时复用同一 promise。
      await this.#ready
      return
    }
    if (Date.now() < this.#cooldownUntil) {
      throw new AtspiBridgeError(
        'BRIDGE_INTERNAL',
        `AT-SPI bridge unavailable; retrying after ${Math.ceil((this.#cooldownUntil - Date.now()) / 1000)}s (cooldown after ${MAX_START_FAILURES} consecutive start failures)`,
      )
    }
    if (this.#starting !== null) {
      await this.#starting
      return
    }
    await this.#start()
  }

  /** spawn + 握手。失败计数；连续 4 次 → available=false + 30s 冷却。 */
  async #start(): Promise<void> {
    this.#starting = this.#startOnce().finally(() => {
      this.#starting = null
    })
    await this.#starting
  }

  async #startOnce(): Promise<void> {
    const proc = this.#spawnImpl(this.#pythonExec, [this.#scriptPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...this.#env },
    })
    let handshake: Promise<void>
    const exitedBeforeReady = new Promise<never>((_, reject) => {
      proc.once('exit', (code, signal) => {
        reject(
          new AtspiBridgeError(
            'BRIDGE_INTERNAL',
            `AT-SPI bridge exited before ready (code=${String(code)}, signal=${String(signal)})`,
          ),
        )
      })
    })
    handshake = Promise.race([this.#awaitReady(proc), exitedBeforeReady])
    try {
      await handshake
    } catch (error) {
      // 启动失败：杀掉残留进程、计失败、可能进入冷却。
      try {
        proc.kill('SIGKILL')
      } catch {
        /* 已退出 */
      }
      this.#startFailures += 1
      if (this.#startFailures >= MAX_START_FAILURES) {
        this.#cooldownUntil = Date.now() + COOLDOWN_MS
        this.#startFailures = 0
        this.#log(
          `AT-SPI bridge: ${MAX_START_FAILURES} consecutive start failures; cooling down ${COOLDOWN_MS / 1000}s`,
        )
      } else {
        this.#log(`AT-SPI bridge: start failure (${String(error)})`)
      }
      throw error instanceof AtspiBridgeError
        ? error
        : new AtspiBridgeError('BRIDGE_INTERNAL', String(error))
    }
    this.#proc = proc
    this.#ready = Promise.resolve()
    this.#startFailures = 0
    this.#restartAttempt = 0
    this.#timeoutStreak = 0
    this.#attach(proc)
  }

  /** 等 ready 帧（握手超时 READY_TIMEOUT_MS）。 */
  #awaitReady(proc: ChildProcess): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup()
        reject(new AtspiBridgeError('BRIDGE_INTERNAL', 'AT-SPI bridge ready timeout (3s)'))
      }, READY_TIMEOUT_MS)
      timer.unref?.()
      const cleanup = (): void => {
        clearTimeout(timer)
        proc.stdout?.off('data', onData)
      }
      const decoder = new StringDecoder('utf8') // A2：跨 chunk 拆散的多字节字符重组。
      const onData = (chunk: Buffer | string): void => {
        this.#buffer += decoder.write(chunk)
        let newline: number
        while ((newline = this.#buffer.indexOf('\n')) >= 0) {
          const line = this.#buffer.slice(0, newline).trim()
          this.#buffer = this.#buffer.slice(newline + 1)
          if (line === '') continue
          let frame: unknown
          try {
            frame = JSON.parse(line)
          } catch {
            this.#onLog?.(line)
            continue
          }
          // ready 帧是事件帧（{"event":"ready"}，无 id），不属于 FrameResponse；
          // 这里窄化判定即可（#dispatchFrame 本就忽略无 id 帧）。
          if (
            typeof frame === 'object' &&
            frame !== null &&
            (frame as { event?: unknown }).event === 'ready'
          ) {
            cleanup()
            resolve()
            return
          }
        }
      }
      proc.stdout?.on('data', onData)
    })
  }

  /** 进程存活期：stdout 帧分派 + stderr 转发 + 退出/断流重启编排。 */
  #attach(proc: ChildProcess): void {
    this.#buffer = ''
    proc.stdout?.setEncoding('utf8')
    proc.stdout?.on('data', (chunk: string) => {
      this.#buffer += chunk
      let newline: number
      while ((newline = this.#buffer.indexOf('\n')) >= 0) {
        const line = this.#buffer.slice(0, newline).trim()
        this.#buffer = this.#buffer.slice(newline + 1)
        if (line === '') continue
        let frame: FrameResponse
        try {
          frame = JSON.parse(line) as FrameResponse
        } catch {
          this.#onLog?.(line)
          continue
        }
        this.#dispatchFrame(frame)
      }
    })
    proc.stderr?.setEncoding('utf8')
    proc.stderr?.on('data', (chunk: string) => {
      for (const line of chunk.split('\n')) {
        if (line.trim() !== '') this.#onLog?.(line)
      }
    })
    proc.once('exit', (code, signal) => {
      if (this.#proc !== proc) return // 已被 shutdown/替换。
      this.#proc = null
      this.#ready = null
      this.#buffer = ''
      this.#rejectAllPending(
        new AtspiBridgeError(
          'BRIDGE_INTERNAL',
          `AT-SPI bridge process exited (code=${String(code)}, signal=${String(signal)})`,
        ),
      )
      this.#scheduleRestart()
    })
  }

  #dispatchFrame(frame: FrameResponse): void {
    const id = typeof frame.id === 'string' ? frame.id : null
    if (id === null) return
    const pending = this.#pending.get(id)
    if (pending === undefined) return
    this.#pending.delete(id)
    clearTimeout(pending.timer)
    if (frame.ok === true) {
      this.#timeoutStreak = 0
      pending.resolve(frame.result)
      return
    }
    const error = frame.error
    const code = typeof error?.code === 'string' ? error.code : 'BRIDGE_INTERNAL'
    const message = typeof error?.message === 'string' ? error.message : 'bridge error'
    pending.reject(new AtspiBridgeError(code as BridgeErrorCode, message))
  }

  #sendRequest(command: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    this.#seq += 1
    const id = `req-${this.#seq}-${Date.now()}`
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        this.#timeoutStreak += 1
        const error = new AtspiBridgeError('TIMEOUT', `AT-SPI bridge ${command} timed out after ${timeoutMs}ms`)
        if (this.#timeoutStreak >= 2) {
          // 连续 2 次超时 → kill + 重启。
          this.#timeoutStreak = 0
          this.#killAndRestart(`two consecutive ${command} timeouts`)
        }
        reject(error)
      }, timeoutMs)
      timer.unref?.()
      this.#pending.set(id, { resolve, reject, timer })
      try {
        this.#send({ id, command, params })
      } catch (error) {
        this.#pending.delete(id)
        clearTimeout(timer)
        reject(
          error instanceof AtspiBridgeError
            ? error
            : new AtspiBridgeError('BRIDGE_INTERNAL', String(error)),
        )
      }
    })
  }

  #send(frame: { id: string; command: string; params: Record<string, unknown> }): void {
    const proc = this.#proc
    if (proc === null || proc.stdin === null || proc.stdin.destroyed) {
      throw new AtspiBridgeError('BRIDGE_INTERNAL', 'AT-SPI bridge process is not running')
    }
    proc.stdin.write(`${JSON.stringify(frame)}\n`)
  }

  #rejectAllPending(error: AtspiBridgeError): void {
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
      this.#pending.delete(id)
    }
  }

  /** 崩溃/超时重启：backoff [250,500,1000,2000] 后重试 spawn。 */
  #scheduleRestart(): void {
    if (this.#stopping) return
    this.#clearRestartTimer()
    const delay = RESTART_BACKOFF_MS[Math.min(this.#restartAttempt, RESTART_BACKOFF_MS.length - 1)]
    this.#restartAttempt += 1
    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = null
      if (this.#stopping || this.#proc !== null) return
      void this.#start().catch(() => {
        // 启动失败已计数/冷却；#ensureReady 在下次请求时抛 ACCESSIBILITY_UNAVAILABLE 映射码。
      })
    }, delay)
    this.#restartTimer.unref?.()
  }

  #killAndRestart(reason: string): void {
    const proc = this.#proc
    if (proc !== null) {
      this.#proc = null
      this.#ready = null
      this.#buffer = ''
      try {
        proc.kill('SIGKILL')
      } catch {
        /* 已退出 */
      }
    }
    this.#rejectAllPending(new AtspiBridgeError('BRIDGE_INTERNAL', `AT-SPI bridge restarted: ${reason}`))
    this.#scheduleRestart()
  }

  #clearRestartTimer(): void {
    if (this.#restartTimer !== null) {
      clearTimeout(this.#restartTimer)
      this.#restartTimer = null
    }
  }

  #log(line: string): void {
    this.#onLog?.(line)
  }
}

/**
 * 桥工厂。DISABLE=1 或 fixture 模式 → 空桥（不 spawn）；否则 LiveBridge。
 * 空桥判定放工厂内，main.ts 直接调用。
 */
export function createAtspiBridge(options?: AtspiBridgeOptions): AtspiBridge {
  if (process.env.DSH_HYPR_CUA_ATSPI_DISABLE === '1') {
    return createDisabledBridge('DSH_HYPR_CUA_ATSPI_DISABLE=1')
  }
  if (process.env.DSH_HYPR_CUA_FIXTURE_DIR !== undefined && process.env.DSH_HYPR_CUA_FIXTURE_DIR !== '') {
    return createDisabledBridge('fixture mode (DSH_HYPR_CUA_FIXTURE_DIR)')
  }
  return new LiveBridge(options ?? {})
}
