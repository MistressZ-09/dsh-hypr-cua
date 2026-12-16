import { execFile } from 'node:child_process'
import { CuaProviderError, providerError } from '../../core/errors.ts'
import type {
  DesktopState,
  Point,
  RawClient,
  RawLayersByMonitor,
  RawLocked,
  RawMonitor,
  RawWorkspace,
} from '../../core/types.ts'
import { parseCursorpos, reduceDesktopState } from './reduce.ts'

/** 查询接口（面向它编程；测试注入假实现）。 */
export interface HyprlandQuery {
  clients(): Promise<RawClient[]>
  monitors(): Promise<RawMonitor[]>
  workspaces(): Promise<RawWorkspace[]>
  /** hyprctl activewindow -j；无焦点窗口 → null。形状由 reduce 容错。 */
  activewindow(): Promise<RawClient | null>
  /** hyprctl cursorpos：'x, y' 文本（真机已核验格式）。 */
  cursorpos(): Promise<Point>
  /** hyprctl locked -j；失败 → null。 */
  locked(): Promise<boolean | null>
  /** hyprctl layers -j；失败/不可用 → {}。 */
  layers(): Promise<RawLayersByMonitor>
  /**
   * 全量重查总装：并发发出上述查询 → reduce → DesktopState。
   * generation 由调用方 DesktopStateStore 管（此处返回占位 0，store refresh 时盖戳）。
   */
  fullState(): Promise<DesktopState>
}

export interface HyprctlQueryOptions {
  /** 单命令超时预算，默认 2000ms。≤0 → INVALID_CONFIG。 */
  timeoutMs?: number
  /** 并发上限，默认 4。≤0 → INVALID_CONFIG。 */
  maxConcurrency?: number
  /** 命令执行器注入点（单测用假 runner；默认 spawnHyprctl）。 */
  runner?: CommandRunner
}

/**
 * 每请求一独立连接：一次 hyprctl 子进程调用 = 一个请求。
 * 依据：Hyprland IPC wiki——.socket.sock「evaluates connections completely synchronously…
 * unclosed connections will cause Hyprland to freeze until the five-second timeout… always
 * open the socket immediately before writing requests and close it afterward」，
 * 故绝不复用长连接、绝不并发写同一连接。
 */
export type CommandRunner = (
  args: string[],
  opts: { timeoutMs: number; signal?: AbortSignal },
) => Promise<string>

export const DEFAULT_QUERY_TIMEOUT_MS = 2000
export const DEFAULT_MAX_CONCURRENCY = 4

export type HyprlandQueryName =
  | 'clients'
  | 'monitors'
  | 'workspaces'
  | 'activewindow'
  | 'locked'
  | 'layers'
  | 'cursorpos'

/**
 * 命令参数表（测试断言用）：clients/monitors/workspaces/activewindow/locked 用 [cmd,'-j']；
 * layers 用 ['layers','-j']；cursorpos 用 ['cursorpos']（无 -j，真机核验的是文本形态）。
 */
export const HYPRLAND_QUERY_ARGS: Record<HyprlandQueryName, string[]> = {
  clients: ['clients', '-j'],
  monitors: ['monitors', '-j'],
  workspaces: ['workspaces', '-j'],
  activewindow: ['activewindow', '-j'],
  locked: ['locked', '-j'],
  layers: ['layers', '-j'],
  cursorpos: ['cursorpos'],
}

/** runner 错误 → provider 错误码映射（CuaProviderError 原样通过）。导出供 HyprctlLua 复用。 */
export function mapRunnerError(err: unknown): CuaProviderError {
  if (err instanceof CuaProviderError) return err
  const e = err as { code?: unknown; message?: unknown; stderr?: unknown } | null
  if (e !== null && typeof e === 'object') {
    if (e.code === 'ENOENT') return providerError('HYPRCTL_UNAVAILABLE', 'hyprctl not found')
    if (typeof e.code === 'number') {
      const stderr = typeof e.stderr === 'string' ? e.stderr : ''
      return providerError('HYPRCTL_UNAVAILABLE', `exit ${e.code}: ${stderr}`)
    }
    if (typeof e.message === 'string') return providerError('HYPRCTL_UNAVAILABLE', e.message)
  }
  return providerError('HYPRCTL_UNAVAILABLE', String(err))
}

/**
 * S1 查询层：并发上限（默认 4，手写计数器 + FIFO 等待队列，无依赖无轮询）、
 * 每命令超时（AbortSignal + race 双保险）、每请求一独立 hyprctl 子进程。
 */
export class HyprctlQuery implements HyprlandQuery {
  #timeoutMs: number
  #maxConcurrency: number
  #runner: CommandRunner
  #inFlight = 0
  #queue: Array<() => void> = []

  constructor(options?: HyprctlQueryOptions) {
    const timeoutMs = options?.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS
    const maxConcurrency = options?.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw providerError('INVALID_CONFIG', `timeoutMs must be > 0 (got ${timeoutMs})`)
    }
    if (!Number.isFinite(maxConcurrency) || maxConcurrency <= 0) {
      throw providerError('INVALID_CONFIG', `maxConcurrency must be > 0 (got ${maxConcurrency})`)
    }
    this.#timeoutMs = timeoutMs
    this.#maxConcurrency = maxConcurrency
    this.#runner = options?.runner ?? spawnHyprctl
  }

  async clients(): Promise<RawClient[]> {
    const parsed = this.#parseJson(await this.#exec(HYPRLAND_QUERY_ARGS.clients, 'clients'), 'clients')
    if (!Array.isArray(parsed)) {
      throw providerError('HYPRCTL_UNAVAILABLE', 'unparseable output for clients')
    }
    return parsed as RawClient[]
  }

  async monitors(): Promise<RawMonitor[]> {
    const parsed = this.#parseJson(await this.#exec(HYPRLAND_QUERY_ARGS.monitors, 'monitors'), 'monitors')
    if (!Array.isArray(parsed)) {
      throw providerError('HYPRCTL_UNAVAILABLE', 'unparseable output for monitors')
    }
    return parsed as RawMonitor[]
  }

  async workspaces(): Promise<RawWorkspace[]> {
    const parsed = this.#parseJson(
      await this.#exec(HYPRLAND_QUERY_ARGS.workspaces, 'workspaces'),
      'workspaces',
    )
    if (!Array.isArray(parsed)) {
      throw providerError('HYPRCTL_UNAVAILABLE', 'unparseable output for workspaces')
    }
    return parsed as RawWorkspace[]
  }

  async activewindow(): Promise<RawClient | null> {
    const parsed = this.#parseJson(
      await this.#exec(HYPRLAND_QUERY_ARGS.activewindow, 'activewindow'),
      'activewindow',
    )
    if (parsed === null || parsed === undefined) return null
    if (typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw providerError('HYPRCTL_UNAVAILABLE', 'unparseable output for activewindow')
    }
    return parsed as RawClient
  }

  async cursorpos(): Promise<Point> {
    // cursorpos 非 JSON（'1111, 543' 文本），单独走 parseCursorpos。
    return parseCursorpos(await this.#exec(HYPRLAND_QUERY_ARGS.cursorpos, 'cursorpos'))
  }

  async locked(): Promise<boolean | null> {
    // locked 失败不是错误 → null。
    try {
      const parsed = this.#parseJson(await this.#exec(HYPRLAND_QUERY_ARGS.locked, 'locked'), 'locked')
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        typeof (parsed as RawLocked).locked === 'boolean'
      ) {
        return (parsed as RawLocked).locked
      }
      return null
    } catch {
      return null
    }
  }

  async layers(): Promise<RawLayersByMonitor> {
    // layers 不可用不报错 → {}（不做遮挡判定）。
    try {
      const parsed = this.#parseJson(await this.#exec(HYPRLAND_QUERY_ARGS.layers, 'layers'), 'layers')
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as RawLayersByMonitor
      }
      return {}
    } catch {
      return {}
    }
  }

  /**
   * 全量重查总装：六路查询共享并发槽位（Promise.all + 信号量）。
   * locked 不进 DesktopState（无 locked 字段）；输入门控经 locked()/assertUnlocked
   * 独立查询，不并入 fullState（F7：原第七路查询的结果被 void 丢弃）。
   */
  async fullState(): Promise<DesktopState> {
    const [clients, monitors, workspaces, activewindow, cursor, layers] = await Promise.all([
      this.clients(),
      this.monitors(),
      this.workspaces(),
      this.activewindow(),
      this.cursorpos(),
      this.layers(),
    ])
    return reduceDesktopState({
      generation: 0,
      clients,
      monitors,
      workspaces,
      activewindow,
      cursor,
      layers,
    })
  }

  #parseJson(text: string, name: string): unknown {
    try {
      return JSON.parse(text) as unknown
    } catch {
      throw providerError('HYPRCTL_UNAVAILABLE', `unparseable output for ${name}`)
    }
  }

  /**
   * 单命令执行：先取并发槽位，槽位内才发起 runner 调用 + 超时 race
   * （AbortSignal 传 runner，race 兜底假 runner 不响应 signal 的情形）。
   * 超时预算从命令真正发起起算（排队等槽不计时）。
   */
  #exec(args: string[], name: HyprlandQueryName): Promise<string> {
    return this.#withSlot(async () => {
      const controller = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort()
          reject(
            providerError(
              'HYPRCTL_TIMEOUT',
              `hyprctl ${name} timed out after ${this.#timeoutMs}ms`,
            ),
          )
        }, this.#timeoutMs)
      })
      try {
        const runnerPromise = this.#runner(args, {
          timeoutMs: this.#timeoutMs,
          signal: controller.signal,
        })
        // 超时获胜时 runner 可能晚些 reject——预挂 no-op catch 防 unhandled rejection。
        runnerPromise.catch(() => {})
        return await Promise.race([runnerPromise, timeoutPromise])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }).catch((err: unknown) => {
      throw mapRunnerError(err)
    })
  }

  /** 并发信号量：inFlight < max 立即放行，否则 FIFO 入队；无依赖、无定时器轮询。 */
  #withSlot<T>(task: () => Promise<T>): Promise<T> {
    if (this.#inFlight < this.#maxConcurrency) return this.#launch(task)
    return new Promise<T>((resolve, reject) => {
      this.#queue.push(() => {
        this.#launch(task).then(resolve, reject)
      })
    })
  }

  #launch<T>(task: () => Promise<T>): Promise<T> {
    this.#inFlight += 1
    return task().finally(() => {
      this.#inFlight -= 1
      const next = this.#queue.shift()
      if (next !== undefined) next()
    })
  }
}

/**
 * 默认 runner 实现（导出供测试对照）：execFile('hyprctl', args) + AbortSignal 超时；
 * stdout 全量收集为 string。
 * 错误映射：ENOENT→HYPRCTL_UNAVAILABLE('hyprctl not found')；超时(signal/kill)→HYPRCTL_TIMEOUT；
 * 非零退出→HYPRCTL_UNAVAILABLE(`exit ${code}: ${stderr}`)。
 */
export function spawnHyprctl(
  args: string[],
  opts: { timeoutMs: number; signal?: AbortSignal },
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    execFile('hyprctl', args, { signal: opts.signal }, (error, stdout, stderr) => {
      if (error !== null) {
        if (opts.signal?.aborted === true) {
          reject(
            providerError(
              'HYPRCTL_TIMEOUT',
              `hyprctl ${args[0] ?? ''} timed out after ${opts.timeoutMs}ms`,
            ),
          )
          return
        }
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT') {
          reject(providerError('HYPRCTL_UNAVAILABLE', 'hyprctl not found'))
          return
        }
        reject(
          providerError('HYPRCTL_UNAVAILABLE', `exit ${String(code)}: ${stderr ?? ''}`),
        )
        return
      }
      resolve(String(stdout))
    })
  })
}
