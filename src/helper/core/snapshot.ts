import { providerError } from './errors.ts'
import type { CuaProviderError } from './errors.ts'

/**
 * 账本元素：AT-SPI 树中一个可目标节点的注册表项。
 * bridgeId = `<readId>:<n>`（桥侧元素注册表键，client.ts readTree 返回的 readId + 节点 n）。
 */
export interface LedgerElement {
  /** 桥侧 DFS 发射序号（1-based，对所有发射节点编号；id 只发给可目标节点）。 */
  n: number
  bridgeId: string
  role: string
  name: string
}

export interface SnapshotRecord {
  /** `<key>:<seq>`（架构 §4:136-137：snapshotId = <address>:<seq>；key 见 begin）。 */
  snapshotId: string
  /** windowId；app 级读取时为 `app:<appHandle>`。 */
  key: string
  /** 铸造时的 DesktopState.generation（快照新鲜度判据）。 */
  generation: number
  createdAt: number
  elementCount: number
  truncated: boolean
  /** 树文本（StateResult.tree 是 z.string()，protocol.ts:163）。由树构造器填。 */
  tree: string | null
  /** 窗口级快照的窗口 address（= windowId）；app 级为 null。mouseMove/click elementId 目标换算窗口坐标用。 */
  windowId: string | null
  /** elementId → 元素表（key = `<snapshotId>#<n>`）；仅 AT-SPI 窗口级树填充。 */
  elements: Map<string, LedgerElement>
}

export interface SnapshotLedgerOptions {
  /** 每 key 保留的快照代数上限，默认 8（架构 §4:145「窗口上限 8 代」）。 */
  maxGenerationsPerKey?: number
  /** 单快照元素上限，默认 800（架构 §4:145「每快照元素上限 800」；协议 Host 注入上限 10000，protocol.ts:13）。 */
  maxElements?: number
}

interface KeyState {
  epoch: number
  seq: number
  currentId: string | null
  /** 历史（含 current，最新在末尾）；超过 maxGenerationsPerKey 淘汰最旧。 */
  history: Array<{ record: SnapshotRecord; epoch: number }>
}

/**
 * Snapshot 账本。核心语义（出口标准）：只有 `begin`（getState 路径）推进 seq 与替换
 * current；`requireCurrent`/`isStale`/`registerElements`/`setTree`/`previousTree`/`current`
 * 一律不推进。
 *
 * STALE 判据两条：(a) snapshotId 不是该 key 的 current；(b) `invalidate(key)` 后 epoch 不匹配。
 * `generation` 记录在 record 上供断流全量重查后判定「快照比状态旧」。
 */
export class SnapshotLedger {
  #maxGenerationsPerKey: number
  #maxElements: number
  /** snapshotId → key 索引（requireCurrent/registerElements/setTree 用）。 */
  #byId = new Map<string, string>()
  #keys = new Map<string, KeyState>()

  constructor(options?: SnapshotLedgerOptions) {
    this.#maxGenerationsPerKey = options?.maxGenerationsPerKey ?? 8
    this.#maxElements = options?.maxElements ?? 800
  }

  /**
   * 唯一推进点：getState 调用。seq 按 key 递增（从 1 起）、铸造快照、替换 current、
   * 超出 maxGenerationsPerKey 淘汰最旧代、epoch 继承当前 KeyState 的 epoch。
   * windowId（可选第三参，向后兼容）：窗口级 = address；app 级省略 → null。
   */
  begin(key: string, generation: number, windowId?: string | null): SnapshotRecord {
    const st = this.#keyState(key)
    st.seq += 1
    const record: SnapshotRecord = {
      snapshotId: `${key}:${st.seq}`,
      key,
      generation,
      createdAt: Date.now(),
      elementCount: 0,
      truncated: false,
      tree: null,
      windowId: windowId ?? null,
      elements: new Map(),
    }
    st.history.push({ record, epoch: st.epoch })
    if (st.history.length > this.#maxGenerationsPerKey) st.history.shift()
    st.currentId = record.snapshotId
    this.#byId.set(record.snapshotId, key)
    return record
  }

  /** 该 key 当前快照；无则 undefined。 */
  current(key: string): SnapshotRecord | undefined {
    const st = this.#keys.get(key)
    if (!st || st.currentId === null) return undefined
    return this.#entryById(st.currentId)?.record
  }

  /** 校验并返回；不匹配/过期 → 抛 CuaProviderError('STALE_SNAPSHOT', 带当前 snapshotId)。 */
  requireCurrent(snapshotId: string): SnapshotRecord {
    const record = this.#resolveCurrent(snapshotId)
    if (record === undefined) throw this.#staleError(snapshotId)
    return record
  }

  isStale(snapshotId: string): boolean {
    return this.#resolveCurrent(snapshotId) === undefined
  }

  /**
   * 元素计数；缺省 truncated = computeTruncated(count, maxElements)（合成路径不变）。
   * AT-SPI 路径显式传 truncated（节点预算截断 || 深度截断由调用方判定）。
   */
  registerElements(snapshotId: string, count: number, truncated?: boolean): void {
    const record = this.#resolveCurrent(snapshotId)
    if (record === undefined) throw this.#staleError(snapshotId)
    record.elementCount = count
    record.truncated = truncated ?? computeTruncated(count, this.#maxElements)
  }

  /**
   * AT-SPI 窗口级树元素表落地。key = `<snapshotId>#<n>`；
   * 只收可目标节点（渲染器 tree.ts 已过滤）。stale → STALE_SNAPSHOT。
   */
  registerSnapshotElements(snapshotId: string, elements: ReadonlyArray<LedgerElement>): void {
    const record = this.#resolveCurrent(snapshotId)
    if (record === undefined) throw this.#staleError(snapshotId)
    for (const element of elements) {
      record.elements.set(`${record.snapshotId}#${element.n}`, element)
    }
  }

  /**
   * elementId = `<snapshotId>#<n>` 解析。
   * - lastIndexOf('#') 切前缀 + 数字 n；坏格式 → ELEMENT_UNRESOLVED；
   * - requireCurrent(前缀) 不匹配/过期 → STALE_SNAPSHOT（复用 #staleError）；
   * - 前缀不在 record.elements → ELEMENT_UNRESOLVED 'elementId not found in snapshot <id>; read a fresh tree'。
   * 「elementId 前缀 ≠ 调用方 snapshotId」判定在 dispatch（resolveSnapshotElement）做，
   * 本方法只认 elementId 自带的前缀。
   */
  resolveElement(elementId: string): { record: SnapshotRecord; element: LedgerElement } {
    const sep = elementId.lastIndexOf('#')
    const prefix = sep > 0 ? elementId.slice(0, sep) : ''
    const nText = sep > 0 ? elementId.slice(sep + 1) : elementId
    const n = Number(nText)
    if (prefix === '' || !Number.isInteger(n) || n <= 0) {
      throw providerError('ELEMENT_UNRESOLVED', `malformed elementId ${JSON.stringify(elementId)}`)
    }
    const record = this.#resolveCurrent(prefix)
    if (record === undefined) throw this.#staleError(prefix)
    const element = record.elements.get(elementId)
    if (element === undefined) {
      throw providerError(
        'ELEMENT_UNRESOLVED',
        `elementId not found in snapshot ${prefix}; read a fresh tree`,
      )
    }
    return { record, element }
  }

  /** 树落地（showDiff 的对比源）。 */
  setTree(snapshotId: string, tree: string): void {
    const record = this.#resolveCurrent(snapshotId)
    if (record === undefined) throw this.#staleError(snapshotId)
    record.tree = tree
  }

  /**
   * 该 key 上一代快照的树（showDiff 用；无上一代 → undefined → 调用方回退全量树）。
   * 上一代存在但从未 setTree → 同样 undefined（回退全量）。
   */
  previousTree(key: string): string | undefined {
    const st = this.#keys.get(key)
    if (!st || st.history.length < 2) return undefined
    const prev = st.history[st.history.length - 2]
    return prev.record.tree ?? undefined
  }

  /**
   * S2/AT-SPI 失效：epoch+1，使该 key 全部在途 snapshotId 失效，
   * 不铸造新快照、不淘汰历史。此后 requireCurrent 全抛 STALE；begin 后恢复可用。
   */
  invalidate(key: string): void {
    const st = this.#keys.get(key)
    if (st !== undefined) st.epoch += 1
  }

  /**
   * 所有 key epoch+1（S2 事件 data 首段不是窗口 address 时的
   * 全局兜底——事件语义不明，宁可全部标脏）。不铸造新快照、不淘汰历史。
   */
  invalidateAll(): void {
    for (const st of this.#keys.values()) st.epoch += 1
  }

  #keyState(key: string): KeyState {
    let st = this.#keys.get(key)
    if (st === undefined) {
      st = { epoch: 0, seq: 0, currentId: null, history: [] }
      this.#keys.set(key, st)
    }
    return st
  }

  #entryById(snapshotId: string): { record: SnapshotRecord; epoch: number } | undefined {
    const key = this.#byId.get(snapshotId)
    if (key === undefined) return undefined
    const st = this.#keys.get(key)
    if (st === undefined) return undefined
    return st.history.find((entry) => entry.record.snapshotId === snapshotId)
  }

  /** 通过 STALE 双判据（current 匹配 + epoch 匹配）才返回 record。 */
  #resolveCurrent(snapshotId: string): SnapshotRecord | undefined {
    const entry = this.#entryById(snapshotId)
    if (entry === undefined) return undefined
    const st = this.#keys.get(entry.record.key)
    if (st === undefined) return undefined
    if (st.currentId !== snapshotId) return undefined
    if (entry.epoch !== st.epoch) return undefined
    return entry.record
  }

  #staleError(snapshotId: string): CuaProviderError {
    // message 必须带当前 snapshotId（「helper 返回当前快照」= 错误信息指向当前快照）。
    const key = this.#byId.get(snapshotId) ?? snapshotId.slice(0, snapshotId.lastIndexOf(':'))
    const st = this.#keys.get(key)
    const currentId = st?.currentId
    // invalidate() 只增 epoch、不重置 currentId：被失效的快照可能仍是 current——
    // 此时说「current snapshot is 它自己」自相矛盾，改为指向失效原因。
    if (st !== undefined && currentId !== undefined && currentId !== null) {
      const cur = this.#entryById(currentId)
      if (cur !== undefined && cur.epoch !== st.epoch) {
        return providerError(
          'STALE_SNAPSHOT',
          `snapshot ${snapshotId} is stale; the desktop changed since it was taken — read a fresh tree`,
        )
      }
    }
    const message =
      currentId !== undefined && currentId !== null
        ? `snapshot ${snapshotId} is stale; current snapshot is ${currentId}`
        : `snapshot ${snapshotId} is stale or unknown`
    return providerError('STALE_SNAPSHOT', message)
  }
}

/** 纯函数：truncated 判定（visits 为访问计数）。maxElements ≤ 0 → true（防御）。 */
export function computeTruncated(visits: number, maxElements: number): boolean {
  if (maxElements <= 0) return true
  return visits > maxElements
}
