import { providerError } from './errors.ts'
import type { HyprlandQuery } from '../sources/hyprland/client.ts'
import type { DesktopState } from './types.ts'

/**
 * DesktopState 拥有者：generation 账本 + refresh 编排 + 按需缓存（current/TTL/单飞）。
 *
 * generation 由本类管理（架构：HyprlandQuery.fullState 不感知 generation，
 * 其返回值里的 generation 字段是占位 0，refresh 成功后由本类盖戳）。
 *
 * 规则：generation 只在 refresh() 递增；事件只置 dirty；
 * 重连成功 → main 调 refresh() → generation+1（architecture.md §4:119）。
 */

/** 断流期间查询按 TTL（150ms）失效（architecture.md §4:119）。 */
export const STATE_TTL_MS = 150

export interface DesktopStateStoreOptions {
  /** 缺省 STATE_TTL_MS；≤0 / 非有限 → INVALID_CONFIG（对齐 client.ts:110-117 校验风格）。 */
  ttlMs?: number
}

export class DesktopStateStore {
  #query: HyprlandQuery
  #state: DesktopState | null = null
  #generation = 0
  #dirty = false
  /** invalidate 纪元——refresh 完成时只在纪元未变（await 期间无新失效）才清 dirty。 */
  #dirtyEpoch = 0
  #ttlMs: number
  #streamConnected = false
  #lastRefreshAt = 0
  #pending: Promise<DesktopState> | null = null

  constructor(query: HyprlandQuery, options?: DesktopStateStoreOptions) {
    this.#query = query
    const ttlMs = options?.ttlMs ?? STATE_TTL_MS
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw providerError('INVALID_CONFIG', `ttlMs must be > 0 (got ${ttlMs})`)
    }
    this.#ttlMs = ttlMs
  }

  /** 当前状态；未 refresh 过为 null。 */
  get state(): DesktopState | null {
    return this.#state
  }

  get generation(): number {
    return this.#generation
  }

  /** invalidate() 后置 true；refresh() 成功后置 false。只标脏不重查。 */
  get dirty(): boolean {
    return this.#dirty
  }

  /** 最近一次 refresh 成功的 epoch ms（含首次）；失败不更新。 */
  get lastRefreshAt(): number {
    return this.#lastRefreshAt
  }

  /** 事件流连接状态（main 经 HyprlandEventStream.onStateChange 接线）。只影响 current() 的 TTL 分支。 */
  setStreamConnected(connected: boolean): void {
    this.#streamConnected = connected
  }

  /**
   * 全量重查：query.fullState() → generation+1 → 替换 → lastRefreshAt 更新。
   * 失败抛 CuaProviderError（原样上抛，不吞；generation/state/lastRefreshAt 不变）。
   * 单飞：并发 refresh()/current() 共享同一在飞 Promise（至多一个 fullState 在飞）。
   */
  async refresh(): Promise<DesktopState> {
    if (this.#pending !== null) return this.#pending
    // 发起 task 前捕获失效纪元；await 期间落地的 invalidate 会使纪元前进，
    // 完成时不得吞掉该失效信号（dirty 保持 true，下次 current() 重查）。
    const dirtyAtStart = this.#dirtyEpoch
    const task = (async (): Promise<DesktopState> => {
      const partial = await this.#query.fullState()
      this.#generation += 1
      this.#state = { ...partial, generation: this.#generation }
      if (this.#dirtyEpoch === dirtyAtStart) this.#dirty = false
      this.#lastRefreshAt = Date.now()
      return this.#state
    })()
    this.#pending = task
    try {
      return await task
    } finally {
      this.#pending = null
    }
  }

  /**
   * 按需取当前状态：state==null 或 dirty → refresh()；
   * 否则若 !streamConnected 且 now - lastRefreshAt ≥ ttlMs → refresh()；
   * 否则返回缓存。并发调用单飞（共享同一在飞 fullState）。
   */
  async current(): Promise<DesktopState> {
    if (this.#state === null || this.#dirty) return this.refresh()
    if (!this.#streamConnected && Date.now() - this.#lastRefreshAt >= this.#ttlMs) {
      return this.refresh()
    }
    return this.#state
  }

  /**
   * S2/AT-SPI 失效钩子：只标脏不重查；下次 current() 路径上 refresh。
   */
  invalidate(): void {
    this.#dirty = true
    this.#dirtyEpoch += 1
  }
}
