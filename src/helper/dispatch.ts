import { CuaProviderError, providerError } from './core/errors.ts'
import type { DesktopStateStore } from './core/state.ts'
import type { LedgerElement, SnapshotLedger, SnapshotRecord } from './core/snapshot.ts'
import { findOccludingLayers } from './core/occlusion.ts'
import { diffTrees } from './core/diff.ts'
import { intersectionArea } from './core/geometry.ts'
import type { DesktopState, Rect, WindowInfo } from './core/types.ts'
import type { HyprlandQuery } from './sources/hyprland/client.ts'
import type { InputController } from './input/input.ts'
import { resolveInputTarget } from './input/input.ts'
import { AtspiBridgeError } from './atspi/client.ts'
import type { AtspiBridge, AtspiFrame, AtspiRect } from './atspi/client.ts'
import { matchWindows, normEq } from './atspi/match.ts'
import { renderAtspiTree } from './atspi/tree.ts'
import {
  buildCapabilitiesRuntime,
  buildPermissionStatusResult,
  buildStateTree,
  buildTruncationNote,
  buildWindowStateLines,
  toWindowsListForApp,
} from './responses.ts'
import { readFile, stat } from 'node:fs/promises'
import {
  A11Y_LAUNCH_ENV,
  CHROMIUM_A11Y_FLAG,
  execArguments,
  execExecutable,
  isChromiumLikeExecutable,
  spawnDetached,
  stripExecFieldCodes,
  type AppRegistry,
} from './sources/desktop.ts'
import { parsePngSize, type ScreenshotCapture } from './sources/grim.ts'
import {
  execCmdExpr,
  focusWindowExpr,
  focusWorkspaceExpr,
  toggleSpecialExpr,
  type LuaDispatch,
} from './sources/hyprland/lua.ts'

/** main.ts 注入的组合根：查询层 + 状态账本 + 快照账本 + 输入编排 + AT-SPI 桥。 */
export interface HelperContext {
  query: HyprlandQuery
  store: DesktopStateStore
  ledger: SnapshotLedger
  input: InputController
  /** AT-SPI 桥。fixture/DISABLE → 空桥（available=false，方法 reject）。 */
  atspi: AtspiBridge
  /** elementId 点击遮挡门控模式。main.ts 的 occlusionMode 注入
   *  （dispatch 不 import main——main 依赖 dispatch，避免循环）。 */
  occlusionMode: 'report' | 'allow'
  /** 应用注册表（listApps/findApps/getApp/launchApp/activate/show
   *  + listWindows/getState 的 appHandle 过滤）。 */
  apps: AppRegistry
  /** Lua 派发（activate/show 聚焦、launchApp Lua 备路径）。 */
  lua: LuaDispatch
  /** 截图捕获（grim；main.ts 注入 fixture seam 或 captureScreenshot）。 */
  screenshot: (bounds: Rect) => Promise<ScreenshotCapture>
  /** launchApp 的 detached spawn 注入点（缺省 spawnDetached；单测注入假件）。 */
  spawnApp?: (executable: string, args: string[], env: NodeJS.ProcessEnv) => Promise<void>
}

/** 请求帧（native-client.ts:185-197 线格式；prepare:true 由 helper 忽略）。 */
export interface WireRequest {
  id: string
  method: string
  params: Record<string, unknown>
}

/** 应答帧：严格对齐 native-client.ts:11-14 的 Reply union（.strict() 拒绝多余字段）。 */
export type WireReply =
  | { id: string; result: unknown }
  | { id: string; error: { code: string; message: string } }

/** id:string、method:string、params 为非数组对象。 */
export function isRequestFrame(value: unknown): value is WireRequest {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  return (
    typeof v.id === 'string' &&
    typeof v.method === 'string' &&
    v.params !== null &&
    typeof v.params === 'object' &&
    !Array.isArray(v.params)
  )
}

/** cancel 帧（native-client.ts:207）：{type:'cancel', id}。 */
export function isCancelFrame(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  return v.type === 'cancel' && typeof v.id === 'string'
}

/** maxElements/maxDepth 兜底缺省：与 Host config 默认一致（cua/src/config.ts:70-71）。 */
const DEFAULT_MAX_ELEMENTS = 2000
const DEFAULT_MAX_DEPTH = 25

/** AT-SPI 节点预算硬上限（readTree maxNodes = min(maxElements, 800)）。 */
const ATSPI_NODE_LIMIT = 800

/** launchApp spawn 后重查 activewindow 的等待（~300ms）。 */
const LAUNCH_SETTLE_MS = 300
/** activate/show 聚焦后重查 activewindow 的等待（~150ms）。 */
const ACTIVATE_SETTLE_MS = 150

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 输入参数手写校验（风格同 getState :74-77；校验失败抛 INVALID_ARGUMENT，
 * dispatch catch 映射为错误帧）。Host 侧已有 zod 校验，这里是防御层 + 语义校验
 * （mouseMove 拒 pointer、clickCount ∈ {1,2}、deltaLines ∈ [-10,10] 等）。
 */
function needString(method: string, params: Record<string, unknown>, name: string): string {
  const value = params[name]
  if (typeof value !== 'string' || value === '') {
    throw providerError('INVALID_ARGUMENT', `${method} requires a non-empty string ${name}`)
  }
  return value
}

function optionalString(params: Record<string, unknown>, name: string): string | undefined {
  const value = params[name]
  return typeof value === 'string' && value !== '' ? value : undefined
}

function needFiniteNumber(method: string, params: Record<string, unknown>, name: string): number {
  const value = params[name]
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw providerError('INVALID_ARGUMENT', `${method} requires a finite number ${name}`)
  }
  return value
}

function optionalFiniteNumber(
  params: Record<string, unknown>,
  name: string,
): number | undefined {
  const value = params[name]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function needDirection(method: string, params: Record<string, unknown>): 'down' | 'up' {
  const value = params.direction
  if (value !== 'down' && value !== 'up') {
    throw providerError('INVALID_ARGUMENT', `${method} requires direction 'down' or 'up'`)
  }
  return value
}

/** 顶层 mouseButton（Host 协议 click/drag/toggle 均 ...pointer 展开进 params）。 */
function optionalMouseButton(params: Record<string, unknown>): string | undefined {
  return typeof params.mouseButton === 'string' ? params.mouseButton : undefined
}

/** 顶层 modifiers（Host 协议 ...pointer 展开）。 */
function optionalModifiers(params: Record<string, unknown>): string[] | undefined {
  return params.modifiers !== undefined ? optionalStringArray(params, 'modifiers') : undefined
}

/**
 * snapshot 目标未实现信号（elementId 目标，无 x/y）→ 无障碍路径。
 * NATIVE_METHOD_NOT_FOUND 属 Host transport 生成族（errors.ts:42-44 注释），helper 不把它
 * 加进 PROVIDER_ERROR_CODES；用内部信号类在 catch 里映射成同样的 wire 帧。
 *
 * 只有 elementId 构成 snapshot 目标。坐标协议允许坐标调用携带可选 snapshotId
 * （protocol.ts:28 coordinate、:49-51 dragTargets；Host coordinateParams 在 app 有
 * 观察记录时附上，api.ts:86-90）——那是协议元数据而非目标选择器，接受并忽略
 * （官方 cua-macos/cua-windows 同样忽略）。否则 getState 观察之后所有坐标输入
 * （mouseMove/click/drag/scroll）都会被误拒为 NATIVE_METHOD_NOT_FOUND。
 * mouseMove/click 的 elementId 分支已在前面的 if 处理并 return，这里的 elementId
 * 检查对它们是冗余防御；drag/scroll 无 elementId 分支，保留最小防御。
 */
class SnapshotTargetNotImplemented extends Error {}

function rejectSnapshotTarget(method: string, params: Record<string, unknown>): void {
  if (params.elementId !== undefined) {
    throw new SnapshotTargetNotImplemented(
      `${method} snapshot-target input requires accessibility`,
    )
  }
}

// ---- AT-SPI 语义路径 ----

/**
 * 公共前置：elementId/snapshotId 校验 → requireCurrent（STALE_SNAPSHOT）
 * → resolveElement（ELEMENT_UNRESOLVED/坏格式）→ 跨快照判定（elementId 前缀 ≠
 * params.snapshotId → ELEMENT_UNRESOLVED）。六语义方法与 elementId 指针分支共用。
 */
function resolveSnapshotElement(
  method: string,
  context: HelperContext,
  params: Record<string, unknown>,
): { record: SnapshotRecord; element: LedgerElement } {
  const elementId = params.elementId
  if (typeof elementId !== 'string' || elementId === '') {
    throw providerError('INVALID_ARGUMENT', `${method} requires a non-empty string elementId`)
  }
  const snapshotId = params.snapshotId
  if (typeof snapshotId !== 'string' || snapshotId === '') {
    throw providerError('INVALID_ARGUMENT', `${method} requires a non-empty string snapshotId`)
  }
  // snapshotId 非当前快照 → STALE_SNAPSHOT（ledger 内建错误帧）。
  context.ledger.requireCurrent(snapshotId)
  // elementId 解析（自带前缀）；坏格式/不存在 → ELEMENT_UNRESOLVED。
  const resolved = context.ledger.resolveElement(elementId)
  if (resolved.record.snapshotId !== snapshotId) {
    throw providerError('ELEMENT_UNRESOLVED', 'elementId does not belong to snapshotId')
  }
  return resolved
}

/**
 * 桥错误 → provider 错误映射：NOT_FOUND/ELEMENT_GONE→ELEMENT_UNRESOLVED；
 * ACTION_NOT_FOUND/INVALID_ARGUMENT→INVALID_ARGUMENT；TIMEOUT→ACCESSIBILITY_TIMEOUT；
 * BRIDGE_INTERNAL（含空桥 DISABLE）→ACCESSIBILITY_UNAVAILABLE。
 * UNSUPPORTED_INTERFACE 由调用点特判（getExtents→ELEMENT_UNRESOLVED、
 * selectText→INVALID_ARGUMENT 无键盘回退文案），不走本函数。
 */
function mapBridgeError(error: unknown): CuaProviderError {
  if (error instanceof AtspiBridgeError) {
    switch (error.code) {
      case 'NOT_FOUND':
      case 'ELEMENT_GONE':
        return providerError('ELEMENT_UNRESOLVED', error.message)
      case 'ACTION_NOT_FOUND':
      case 'INVALID_ARGUMENT':
        return providerError('INVALID_ARGUMENT', error.message)
      case 'TIMEOUT':
        return providerError('ACCESSIBILITY_TIMEOUT', error.message)
      default:
        return providerError('ACCESSIBILITY_UNAVAILABLE', error.message)
    }
  }
  // 非桥错误（如 ledger 的 CuaProviderError）原样上抛，dispatch catch 透传。
  throw error
}

/**
 * elementId → 桥现查 extents（WINDOW 坐标，窗口相对矩形）→
 * 中心+0.5px → 窗口相对坐标。Wayland 下 AT-SPI 给不了全局屏幕坐标
 * （CoordType.SCREEN 实测不可用），全局原点由 InputController 注入时加。
 */
async function resolveElementPointerTarget(
  method: string,
  context: HelperContext,
  params: Record<string, unknown>,
): Promise<{ windowId: string; x: number; y: number }> {
  const { record, element } = resolveSnapshotElement(method, context, params)
  let extents: AtspiRect
  try {
    // 操作时现查（不缓存快照期坐标；桥 NOT_FOUND/ELEMENT_GONE → ELEMENT_UNRESOLVED）。
    extents = await context.atspi.getExtents(element.bridgeId)
  } catch (error) {
    if (error instanceof AtspiBridgeError && error.code === 'UNSUPPORTED_INTERFACE') {
      throw providerError('ELEMENT_UNRESOLVED', `${element.bridgeId}: no accessible component extents`)
    }
    throw mapBridgeError(error)
  }
  if (extents.w <= 0 || extents.h <= 0) {
    throw providerError('ELEMENT_UNRESOLVED', 'element has no on-screen extents')
  }
  // 注入点 = 矩形中心 +0.5px。extents 为窗口相对矩形
  // （桥用 CoordType.WINDOW），这里算出的也是窗口相对坐标——不再减窗口
  // bounds；InputController 注入时刻自加当前窗口全局原点。
  const x = extents.x + extents.w / 2 + 0.5
  const y = extents.y + extents.h / 2 + 0.5
  // 步骤 4：快照期 windowId 解析到当前窗口（消失 → WINDOW_UNRESOLVED）。
  const target = await resolveInputTarget(context.store, record.windowId)
  if (target.window === null) {
    throw providerError(
      'WINDOW_UNRESOLVED',
      `window ${target.windowId} has no bounds in the current state`,
    )
  }
  return {
    windowId: target.windowId,
    x,
    y,
  }
}

/**
 * 窗口级 AT-SPI 尝试：listApps → 候选 app listFrames（Map 去重）→ matchWindows
 * → readTree → renderAtspiTree → 头部行（buildWindowStateLines）拼接 → 账本落地。
 * 返回 null = 无命中/桥异常 → 调用方走合成回退；非桥错误上抛。
 */
async function tryAtspiWindowState(
  state: DesktopState,
  context: HelperContext,
  opts: {
    windowId: string
    target: WindowInfo
    record: SnapshotRecord
    maxElements: number
    maxDepth: number
    details: boolean
    includeMenus: boolean
  },
): Promise<{ tree: string; truncated: boolean; hasUnreadableElements: boolean } | null> {
  const { windowId, target, record } = opts
  try {
    const apps = await context.atspi.listApps()
    // 候选集 = match.ts 各 tier（pid/class/title）的并集超集——宁可多查一个 app 的
    // frames，也不让 matchWindows 因候选缺失漏判（tier 判定在 match.ts 内做）。
    const candidates = apps.filter(
      (app) =>
        (typeof target.pid === 'number' && app.pid > 0 && app.pid === target.pid) ||
        normEq(app.name, target.appId) ||
        normEq(app.name, target.title),
    )
    if (candidates.length === 0) return null
    // framesByApp：一次 getState 内每 app 只 listFrames 一次。
    const framesByApp = new Map<string, AtspiFrame[]>()
    for (const app of candidates) {
      framesByApp.set(app.name, await context.atspi.listFrames(app.name))
    }
    const matches = matchWindows(
      [{ address: target.address, title: target.title, appId: target.appId, pid: target.pid }],
      candidates,
      framesByApp,
    )
    const match = matches.get(target.address) ?? null
    if (match === null) return null
    const read = await context.atspi.readTree({
      app: match.app,
      frame: match.frame,
      maxNodes: Math.min(opts.maxElements, ATSPI_NODE_LIMIT),
      maxDepth: opts.maxDepth,
      details: opts.details,
      includeMenus: opts.includeMenus,
    })
    const rendered = renderAtspiTree(record.snapshotId, read.nodes, {
      details: opts.details,
      readId: read.readId,
      truncated: read.truncated,
    })
    const header = buildWindowStateLines(state, {
      windowId,
      target,
      maxElements: opts.maxElements,
      maxDepth: opts.maxDepth,
    })
    let tree = [...header, ...rendered.lines].join('\n')
    // P6（D 批）：truncated flag 被 Host facade 丢弃（api.ts:125），模型看不到 flag——
    // 元素预算实际丢弃元素（rendered.truncated）时向树末尾追加与合成路径同文案的注记行；
    // 仅深度截断（depthTruncated）不加，不编造。N 取有效元素预算（硬帽 ATSPI_NODE_LIMIT）。
    if (rendered.truncated) {
      tree += buildTruncationNote(Math.min(opts.maxElements, ATSPI_NODE_LIMIT))
    }
    // truncated = 节点预算 || 深度截断；元素表 + 计数落地。
    context.ledger.registerSnapshotElements(record.snapshotId, rendered.elements)
    context.ledger.registerElements(record.snapshotId, rendered.elements.length, rendered.truncated || read.depthTruncated)
    context.ledger.setTree(record.snapshotId, tree)
    return {
      tree,
      truncated: rendered.truncated || read.depthTruncated,
      hasUnreadableElements: read.unreadable > 0,
    }
  } catch (error) {
    // 桥异常（AtspiBridgeError，含空桥/超时/进程退出）→ 合成回退，
    // 不使 getState 失败；其余错误（非桥）上抛。
    if (error instanceof AtspiBridgeError) return null
    throw error
  }
}

function optionalStringArray(params: Record<string, unknown>, name: string): string[] | undefined {
  const value = params[name]
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw providerError('INVALID_ARGUMENT', `${name} must be an array of strings`)
  }
  return value as string[]
}

/**
 * activewindow 采样（A5 统一语义）：undefined = 查询失败（无法判定）；null = 无活动窗口（可判定）。
 * foregroundChanged 由调用方按两次采样判定：均可判定 → new !== old；否则 → null。
 */
async function sampleActiveAddress(query: HyprlandQuery): Promise<string | null | undefined> {
  try {
    const active = await query.activewindow()
    return active?.address ?? null
  } catch {
    return undefined
  }
}

/**
 * 共用聚焦逻辑（activate/show/launchApp 已运行分支）：
 * 1. windowsFor 空（或 windowId 不在列表）→ null（调用方报 WINDOW_UNRESOLVED）。
 * 2. 目标窗口：该应用的 focused 窗口 > 最近 mapped > 第一个。（WindowInfo 无时间戳，
 *    「最近 mapped」退化为第一个 mapped 窗口。）
 * 3. 目标 workspaceId ≠ 当前 focused workspace → 先 focusWorkspaceExpr。
 * 4. hidden（special workspace）→ 尽力 toggle_special(name)，失败不阻断。
 * 5. focusWindowExpr(address)。
 * 6. 等 ~150ms 重查 activewindow，foregroundChanged = newAddress !== oldAddress。
 */
async function focusAppWindows(
  context: HelperContext,
  appHandle: string,
  windowId: string | undefined,
): Promise<{ windowId: string; foregroundChanged: boolean | null } | null> {
  const state = await context.store.current()
  let wins = await context.apps.windowsFor(appHandle, state)
  if (windowId !== undefined) {
    const target = wins.find((w) => w.address === windowId)
    if (target === undefined) return null // windowId 不在该应用窗口列表 → 调用方报 WINDOW_UNRESOLVED
    wins = [target]
  }
  if (wins.length === 0) return null
  const target = wins.find((w) => w.focused) ?? wins.find((w) => w.mapped) ?? wins[0]!
  const oldAddress = await sampleActiveAddress(context.query)
  const focusedMonitor = state.monitors.find((m) => m.focused)
  if (focusedMonitor !== undefined && target.workspaceId !== focusedMonitor.activeWorkspaceId) {
    await context.lua.dispatchLua(focusWorkspaceExpr(String(target.workspaceId)))
  }
  if (target.hidden) {
    const ws = state.workspaces.find((w) => w.id === target.workspaceId)
    if (ws !== undefined) {
      await context.lua.dispatchLua(toggleSpecialExpr(ws.name)).catch(() => {})
    }
  }
  await context.lua.dispatchLua(focusWindowExpr(target.address))
  await sleep(ACTIVATE_SETTLE_MS)
  const newAddress = await sampleActiveAddress(context.query)
  const foregroundChanged =
    oldAddress === undefined || newAddress === undefined ? null : newAddress !== oldAddress
  return { windowId: target.address, foregroundChanged }
}

/**
 * 纯 async 方法表（无进程 IO，可单测）。契约：永不 reject——全部错误映射为错误帧：
 * CuaProviderError 原样透传 code/message（message 不带 code 前缀，errors.ts:56）；
 * 其余包成 HELPER_INTERNAL_ERROR（自定码 consumer 容忍，native-client.ts:47-51）。
 */
export async function dispatch(frame: WireRequest, context: HelperContext): Promise<WireReply> {
  const { id } = frame
  const method = frame.method
  try {
    switch (method) {
      case 'getCapabilities':
        // accessibility 以 AT-SPI 可用性为准（probe.atspi && 桥 available），不再用 hyprctl 存在性。
        return {
          id,
          result: await buildCapabilitiesRuntime(context.query, undefined, {
            available: context.atspi.available,
          }),
        }
      case 'listWindows': {
        // 按 appHandle 过滤——目标应用窗口原样返回，其它应用窗口标 cacheOnly:true
        // （Host 登记几何帧但从模型可见响应剔除，native-observation.ts:23-26）。
        // 常驻 store 按需取（缓存 + dirty/TTL 判定 + 单飞），不再每请求全量 refresh。
        // appHandle 必填（协议要求；与 getState 缺参报错一致，不再全量兜底）。
        const appHandle = frame.params.appHandle
        if (typeof appHandle !== 'string' || appHandle === '') {
          throw providerError('INVALID_ARGUMENT', 'listWindows requires a non-empty string appHandle')
        }
        const state = await context.store.current()
        const classes = await context.apps.classSetFor(appHandle)
        return { id, result: toWindowsListForApp(state, classes) }
      }
      case 'getState': {
        const params = frame.params
        const appHandle = params.appHandle
        if (typeof appHandle !== 'string' || appHandle === '') {
          return {
            id,
            error: { code: 'INVALID_ARGUMENT', message: 'getState requires a non-empty string appHandle' },
          }
        }
        const windowId = typeof params.windowId === 'string' ? params.windowId : null
        const state = await context.store.current()
        // 窗口按 appHandle 过滤（目标应用原样，其它 cacheOnly:true）。
        const classes = await context.apps.classSetFor(appHandle)
        const windowsList = toWindowsListForApp(state, classes)
        // snapshot.ts:7 定稿约定：windowId 级 key = address 本身；app 级 key = `app:<appHandle>`。
        const key = windowId ?? `app:${appHandle}`
        const target = windowId === null ? null : (state.windows.find((w) => w.address === windowId) ?? null)
        if (windowId !== null && target === null) {
          throw providerError(
            'WINDOW_UNRESOLVED',
            `window ${windowId} is not in the current window list; re-read the window list (raw mode: method listWindows; programs: app.getWindows()) and retry`,
          )
        }
        const maxElements =
          typeof params.maxElements === 'number' ? params.maxElements : DEFAULT_MAX_ELEMENTS
        const maxDepth = typeof params.maxDepth === 'number' ? params.maxDepth : DEFAULT_MAX_DEPTH
        const details = params.details === true
        const includeMenus = params.includeMenus === true
        // showDiff → 与上一代树 diff（begin 后 previousTree(key) = 上一代；账本仍存全量）。
        const showDiff = params.showDiff === true
        const record = context.ledger.begin(key, state.generation, windowId)
        // 窗口级 + 桥 available → 先试 AT-SPI 真树；未命中/桥异常 → 合成回退。
        // app 级（windowId=null）恒合成；fixture/DISABLE 空桥 available=false 同样落合成。
        if (windowId !== null && target !== null && context.atspi.available) {
          const atspiTree = await tryAtspiWindowState(state, context, {
            windowId,
            target,
            record,
            maxElements,
            maxDepth,
            details,
            includeMenus,
          })
          if (atspiTree !== null) {
            const previous = showDiff ? context.ledger.previousTree(key) : undefined
            return {
              id,
              result: {
                // Host 校验回显（native-observation.ts:29-30）要求 appHandle/windowId 精确回显。
                appHandle,
                windowId,
                focusedWindowId: state.activeWindow ?? null,
                snapshotId: record.snapshotId,
                tree: previous !== undefined ? diffTrees(previous, atspiTree.tree) : atspiTree.tree,
                windows: windowsList,
                truncated: atspiTree.truncated,
                hasUnreadableElements: atspiTree.hasUnreadableElements,
              },
            }
          }
        }
        const built = buildStateTree(state, { windowId, target, maxElements, maxDepth })
        context.ledger.registerElements(record.snapshotId, built.visits)
        context.ledger.setTree(record.snapshotId, built.tree)
        const previous = showDiff ? context.ledger.previousTree(key) : undefined
        return {
          id,
          result: {
            // Host 校验回显（native-observation.ts:29-30）要求 appHandle/windowId 精确回显。
            appHandle,
            windowId,
            focusedWindowId: state.activeWindow ?? null,
            snapshotId: record.snapshotId,
            tree: previous !== undefined ? diffTrees(previous, built.tree) : built.tree,
            windows: windowsList,
            truncated: built.truncated,
            // 产品决策待定项：合成几何回退树没有 AT-SPI 读取环节，无法逐元素
            // 判定可读性；恒 true = 宁可对 Host 多报「有不可读元素」，不假称全可读。
            hasUnreadableElements: true,
          },
        }
      }
      case 'permissionStatus':
        return { id, result: await buildPermissionStatusResult(context.query) }
      // ---- 输入与剪贴板（全部经 InputController 单飞串行）----
      case 'mouseMove': {
        const params = frame.params
        needString(method, params, 'appHandle')
        if (params.elementId !== undefined) {
          // elementId 目标 → 桥现查 extents（窗口相对）→ 中心+0.5px →
          // 窗口相对坐标（InputController 注入时自加窗口原点）→
          // 现有 mouseMove（hoverRoute:'system-pointer' 沿用 InputController 内部行为）。
          const point = await resolveElementPointerTarget(method, context, params)
          return {
            id,
            result: await context.input.mouseMove({
              appHandle: params.appHandle as string,
              windowId: point.windowId,
              x: point.x,
              y: point.y,
            }),
          }
        }
        rejectSnapshotTarget(method, params)
        const x = needFiniteNumber(method, params, 'x')
        const y = needFiniteNumber(method, params, 'y')
        // mouseMove 不接受按键/修饰（按键走 toggleMouse）。
        // Host schema（MouseMoveTargets）本就不含 pointer 字段；这里防御性拒绝。
        if (optionalMouseButton(params) !== undefined || optionalModifiers(params) !== undefined) {
          throw providerError(
            'INVALID_ARGUMENT',
            'mouseMove does not accept pointer.mouseButton/modifiers; use toggleMouse for buttons',
          )
        }
        return {
          id,
          result: await context.input.mouseMove({
            appHandle: params.appHandle as string,
            windowId: optionalString(params, 'windowId'),
            x,
            y,
          }),
        }
      }
      case 'click': {
        const params = frame.params
        needString(method, params, 'appHandle')
        if (params.elementId !== undefined) {
          const point = await resolveElementPointerTarget(method, context, params)
          const clickCount = optionalFiniteNumber(params, 'clickCount')
          if (clickCount !== undefined && clickCount !== 1 && clickCount !== 2) {
            throw providerError('INVALID_ARGUMENT', 'clickCount must be 1 or 2')
          }
          const holdMs = optionalFiniteNumber(params, 'holdMs')
          if (holdMs !== undefined && holdMs < 0) {
            throw providerError('INVALID_ARGUMENT', 'holdMs must be >= 0')
          }
          // elementId 点击遮挡门控（坐标点击不门控）。
          // 'report' → 点击点被窗口栈之上 layer 覆盖 → WINDOW_OBSCURED；'allow' → 放行。
          if (context.occlusionMode === 'report') {
            const state = await context.store.current()
            const win = state.windows.find((w) => w.address === point.windowId) ?? null
            if (win !== null) {
              const hits = findOccludingLayers(state, win, { minAreaPx: 1 })
              const gx = win.bounds.x + point.x
              const gy = win.bounds.y + point.y
              const pointBox: Rect = { x: gx, y: gy, w: 1, h: 1 }
              const blocker = hits.find((hit) => intersectionArea(pointBox, hit.layer.geometry) >= 1)
              if (blocker !== undefined) {
                throw providerError(
                  'WINDOW_OBSCURED',
                  `click point on window ${point.windowId} is covered by layer surface ${JSON.stringify(blocker.layer.namespace)} (level ${blocker.layer.level})`,
                )
              }
            }
          }
          return {
            id,
            result: await context.input.click({
              appHandle: params.appHandle as string,
              windowId: point.windowId,
              x: point.x,
              y: point.y,
              mouseButton: optionalMouseButton(params),
              clickCount,
              holdMs,
              modifiers: optionalModifiers(params),
            }),
          }
        }
        rejectSnapshotTarget(method, params)
        const x = needFiniteNumber(method, params, 'x')
        const y = needFiniteNumber(method, params, 'y')
        const clickCount = optionalFiniteNumber(params, 'clickCount')
        if (clickCount !== undefined && clickCount !== 1 && clickCount !== 2) {
          throw providerError('INVALID_ARGUMENT', 'clickCount must be 1 or 2')
        }
        const holdMs = optionalFiniteNumber(params, 'holdMs')
        if (holdMs !== undefined && holdMs < 0) {
          throw providerError('INVALID_ARGUMENT', 'holdMs must be >= 0')
        }
        return {
          id,
          result: await context.input.click({
            appHandle: params.appHandle as string,
            windowId: optionalString(params, 'windowId'),
            x,
            y,
            mouseButton: optionalMouseButton(params),
            clickCount,
            holdMs,
            modifiers: optionalModifiers(params),
          }),
        }
      }
      case 'drag': {
        const params = frame.params
        needString(method, params, 'appHandle')
        rejectSnapshotTarget(method, params)
        const fromX = needFiniteNumber(method, params, 'fromX')
        const fromY = needFiniteNumber(method, params, 'fromY')
        const toX = needFiniteNumber(method, params, 'toX')
        const toY = needFiniteNumber(method, params, 'toY')
        return {
          id,
          result: await context.input.drag({
            appHandle: params.appHandle as string,
            windowId: optionalString(params, 'windowId'),
            fromX,
            fromY,
            toX,
            toY,
            mouseButton: optionalMouseButton(params),
            modifiers: optionalModifiers(params),
            durationMs: optionalFiniteNumber(params, 'durationMs'),
            steps: optionalFiniteNumber(params, 'steps'),
          }),
        }
      }
      case 'scroll': {
        const params = frame.params
        needString(method, params, 'appHandle')
        rejectSnapshotTarget(method, params)
        const x = needFiniteNumber(method, params, 'x')
        const y = needFiniteNumber(method, params, 'y')
        // A3：缺失/非法 → 明确 INVALID_ARGUMENT；不 ?? 0 静默假成功。
        const deltaLinesX = needFiniteNumber(method, params, 'deltaLinesX')
        const deltaLinesY = needFiniteNumber(method, params, 'deltaLinesY')
        for (const [name, value] of [
          ['deltaLinesX', deltaLinesX],
          ['deltaLinesY', deltaLinesY],
        ] as const) {
          if (!Number.isInteger(value) || value < -10 || value > 10) {
            throw providerError(
              'INVALID_ARGUMENT',
              `${name} must be an integer in [-10, 10]`,
            )
          }
        }
        return {
          id,
          result: await context.input.scroll({
            appHandle: params.appHandle as string,
            windowId: optionalString(params, 'windowId'),
            x,
            y,
            deltaLinesX,
            deltaLinesY,
          }),
        }
      }
      case 'toggleMouse': {
        const params = frame.params
        needString(method, params, 'appHandle')
        needString(method, params, 'windowId')
        const direction = needDirection(method, params)
        const mouseButton = optionalMouseButton(params)
        if (mouseButton === undefined) {
          throw providerError('INVALID_ARGUMENT', 'toggleMouse requires a non-empty string mouseButton')
        }
        return {
          id,
          result: await context.input.toggleMouse({
            appHandle: params.appHandle as string,
            windowId: params.windowId as string,
            mouseButton,
            direction,
          }),
        }
      }
      case 'typeText': {
        const params = frame.params
        needString(method, params, 'appHandle')
        const text = params.text
        if (typeof text !== 'string') {
          throw providerError('INVALID_ARGUMENT', 'typeText requires a string text')
        }
        return {
          id,
          result: await context.input.typeText({
            appHandle: params.appHandle as string,
            windowId: optionalString(params, 'windowId'),
            text,
          }),
        }
      }
      case 'paste': {
        const params = frame.params
        needString(method, params, 'appHandle')
        const text = params.text
        if (typeof text !== 'string') {
          throw providerError('INVALID_ARGUMENT', 'paste requires a string text')
        }
        const format = params.format
        if (format !== undefined && format !== 'text' && format !== 'html') {
          throw providerError('INVALID_ARGUMENT', "paste format must be 'text' or 'html'")
        }
        return {
          id,
          result: await context.input.paste({
            appHandle: params.appHandle as string,
            windowId: optionalString(params, 'windowId'),
            text,
            format,
            maxClipboardBytes: optionalFiniteNumber(params, 'maxClipboardBytes'),
            pasteReadTimeoutMs: optionalFiniteNumber(params, 'pasteReadTimeoutMs'),
          }),
        }
      }
      case 'pressKey': {
        const params = frame.params
        needString(method, params, 'appHandle')
        needString(method, params, 'key')
        return {
          id,
          result: await context.input.pressKey({
            appHandle: params.appHandle as string,
            windowId: optionalString(params, 'windowId'),
            key: params.key as string,
            modifiers: optionalStringArray(params, 'modifiers'),
          }),
        }
      }
      case 'sendKeyEvent': {
        const params = frame.params
        needString(method, params, 'appHandle')
        needString(method, params, 'key')
        const direction = needDirection(method, params)
        return {
          id,
          result: await context.input.sendKeyEvent({
            appHandle: params.appHandle as string,
            windowId: optionalString(params, 'windowId'),
            key: params.key as string,
            direction,
          }),
        }
      }
      case 'getHeldInputs':
        return { id, result: context.input.getHeldInputs() }
      case 'releaseHeldInputs':
        return { id, result: await context.input.releaseHeldInputs() }
      // ---- AT-SPI 语义（全部经 resolveSnapshotElement 公共前置 + 桥调用）----
      case 'listActions': {
        const params = frame.params
        needString(method, params, 'appHandle')
        const { element } = resolveSnapshotElement(method, context, params)
        try {
          // 无 Action 接口 → 桥返回 []（不是错误帧）。
          return { id, result: await context.atspi.listActions(element.bridgeId) }
        } catch (error) {
          throw mapBridgeError(error)
        }
      }
      case 'getActionSchema': {
        const params = frame.params
        // 静态 schema 不经桥（协议无 snapshot 基，只校验 action 非空）。
        needString(method, params, 'action')
        return {
          id,
          result: { type: 'object', properties: { argument: {} }, required: [], additionalProperties: false },
        }
      }
      case 'performAction': {
        const params = frame.params
        needString(method, params, 'appHandle')
        const action = needString(method, params, 'action')
        const { element } = resolveSnapshotElement(method, context, params)
        try {
          // argument 可选（undefined/null → 纯 do_action；number→Value.set_current_value；
          // string→EditableText.set_text_contents；回退链在桥侧 _apply_argument）。
          // ACTION_NOT_FOUND → INVALID_ARGUMENT（mapBridgeError）。
          return { id, result: await context.atspi.doAction(element.bridgeId, action, params.argument) }
        } catch (error) {
          throw mapBridgeError(error)
        }
      }
      case 'invoke': {
        const params = frame.params
        needString(method, params, 'appHandle')
        const { element } = resolveSnapshotElement(method, context, params)
        try {
          // action 省略 → 桥取 index 0（默认动作）；无 Action/无动作 → {dispatched:false}。
          return { id, result: await context.atspi.doAction(element.bridgeId) }
        } catch (error) {
          throw mapBridgeError(error)
        }
      }
      case 'setValue': {
        const params = frame.params
        needString(method, params, 'appHandle')
        // AT-SPI EditableText 只接受 string；非 string → INVALID_ARGUMENT。
        const value = params.value
        if (typeof value !== 'string') {
          throw providerError('INVALID_ARGUMENT', 'setValue requires a string value on AT-SPI')
        }
        const { element } = resolveSnapshotElement(method, context, params)
        try {
          // 无 EditableText 接口 → 桥返回 {dispatched:false}（不是错误帧）。
          return { id, result: await context.atspi.setValue(element.bridgeId, value) }
        } catch (error) {
          throw mapBridgeError(error)
        }
      }
      case 'selectText': {
        const params = frame.params
        needString(method, params, 'appHandle')
        const text = needString(method, params, 'text')
        const prefix = optionalString(params, 'prefix')
        const suffix = optionalString(params, 'suffix')
        const selectionType = params.selectionType
        if (
          selectionType !== undefined &&
          selectionType !== 'text' &&
          selectionType !== 'cursor_before' &&
          selectionType !== 'cursor_after'
        ) {
          throw providerError(
            'INVALID_ARGUMENT',
            "selectionType must be 'text', 'cursor_before' or 'cursor_after'",
          )
        }
        const { element } = resolveSnapshotElement(method, context, params)
        try {
          // 无 Text 接口 → UNSUPPORTED_INTERFACE → INVALID_ARGUMENT（无键盘回退，设计使然）。
          return {
            id,
            result: await context.atspi.selectText(element.bridgeId, { text, prefix, suffix, selectionType }),
          }
        } catch (error) {
          if (error instanceof AtspiBridgeError && error.code === 'UNSUPPORTED_INTERFACE') {
            throw providerError(
              'INVALID_ARGUMENT',
              'element does not support text selection; keyboard fallback is disabled by design',
            )
          }
          throw mapBridgeError(error)
        }
      }
      // ---- 应用面 + 截图（AppRegistry + Lua 聚焦 + grim）----
      case 'listApps': {
        // AppRegistry.listApps()——AppRow 同时过 NativeAppsResult 与 AppsResult。
        return { id, result: await context.apps.listApps() }
      }
      case 'findApps': {
        // Host 注入 maxAppMatches（protocol.ts:119；index.ts:403-404）；
        // query null/空 → 等同 listApps；纯空白 → 空数组（不抛错）。
        const params = frame.params
        const query = typeof params.query === 'string' ? params.query : null
        const maxAppMatches =
          typeof params.maxAppMatches === 'number' && Number.isFinite(params.maxAppMatches)
            ? params.maxAppMatches
            : 1000
        return { id, result: await context.apps.findApps(query, maxAppMatches) }
      }
      case 'getApp': {
        // selector → resolve；null → INVALID_ARGUMENT。applicationIcon 省略。
        const params = frame.params
        const selector = needString(method, params, 'selector')
        const row = await context.apps.resolve(selector)
        if (row === null) {
          throw providerError(
            'INVALID_ARGUMENT',
            `no application matches selector ${JSON.stringify(selector)}`,
          )
        }
        return {
          id,
          result: {
            appHandle: row.id,
            name: row.name,
            running: row.isRunning,
            authorization: {
              // D3：确定性 sha256 hex（consent store 键，application-access.ts:19/227）。
              id: context.apps.authorizationId(row.id),
              name: row.name,
            },
          },
        }
      }
      case 'launchApp': {
        // 超集返回（ActionResult 与 AppResult 两条 parse 路径都过）。
        const params = frame.params
        const appHandle = needString(method, params, 'appHandle')
        const row = await context.apps.resolve(appHandle)
        if (row === null) {
          throw providerError(
            'INVALID_ARGUMENT',
            `no application matches appHandle ${JSON.stringify(appHandle)}`,
          )
        }
        // §4.4-2：已运行 → 聚焦既有实例，不重复 spawn（architecture.md:187）。
        if (row.isRunning) {
          const focused = await focusAppWindows(context, row.id, undefined)
          return {
            id,
            result: {
              appHandle: row.id,
              name: row.name,
              running: true,
              dispatched: true,
              foregroundChanged: focused?.foregroundChanged ?? null,
            },
          }
        }
        // 主路径 detached spawn（a11y env 注入；Chromium 系追加 --force-renderer-accessibility）。
        const spawnFn = context.spawnApp ?? spawnDetached
        const oldAddress = await sampleActiveAddress(context.query)
        let launched = false
        const app = await context.apps.desktopAppFor(row.id)
        if (app !== null) {
          const executable = execExecutable(app.exec)
          if (executable !== null) {
            const args = execArguments(app.exec)
            if (isChromiumLikeExecutable(executable)) args.push(CHROMIUM_A11Y_FLAG)
            try {
              await spawnFn(executable, args, { ...context.apps.env, ...A11Y_LAUNCH_ENV })
              launched = true
            } catch {
              // spawn 失败（ENOENT/EACCES 等）→ Lua 备路径。
            }
          }
        }
        // 备路径 Lua hl.dsp.exec_cmd（Exec 剥字段码；class:<x> 孤儿行无命令 → 报错）。
        if (!launched) {
          const command = app !== null ? stripExecFieldCodes(app.exec).trim() : ''
          if (command.length === 0) {
            throw providerError(
              'INPUT_UNAVAILABLE',
              'launchApp failed: no Exec to spawn and no fallback command',
            )
          }
          try {
            await context.lua.dispatchLua(execCmdExpr(command))
          } catch (error) {
            throw providerError('INPUT_UNAVAILABLE', `launchApp failed: ${String(error)}`)
          }
        }
        // foregroundChanged：spawn 后等 ~300ms 重查 activewindow（A5 统一语义：
        // 两次采样均可判定 → 变化 true；任一次不可判定 → null，不编造）。
        await sleep(LAUNCH_SETTLE_MS)
        const newAddress = await sampleActiveAddress(context.query)
        const foregroundChanged =
          oldAddress === undefined || newAddress === undefined ? null : newAddress !== oldAddress
        return {
          id,
          result: {
            appHandle: row.id,
            name: row.name,
            running: true,
            dispatched: true,
            foregroundChanged,
          },
        }
      }
      case 'activate': {
        // 聚焦该应用最优窗口（focused > 最近 mapped > 第一个；跨 workspace/special 先切）。
        const params = frame.params
        const appHandle = needString(method, params, 'appHandle')
        const focused = await focusAppWindows(context, appHandle, undefined)
        if (focused === null) {
          throw providerError(
            'WINDOW_UNRESOLVED',
            'application has no window to activate; select the application first (raw mode: method getApp or launchApp; programs: cua.getApp then app.launch())',
          )
        }
        return {
          id,
          result: { dispatched: true, foregroundChanged: focused.foregroundChanged, windowId: focused.windowId },
        }
      }
      case 'show': {
        // 同 activate 但 windowId 可给定（不在该应用窗口列表 → WINDOW_UNRESOLVED）；
        // ShowResult 三字段必填 nullable（protocol.ts:209）。
        const params = frame.params
        const appHandle = needString(method, params, 'appHandle')
        const windowId = optionalString(params, 'windowId')
        const focused = await focusAppWindows(context, appHandle, windowId)
        if (focused === null) {
          throw providerError(
            'WINDOW_UNRESOLVED',
            windowId !== undefined
              ? `window ${windowId} is not in the application's window list; re-read the window list (raw mode: method listWindows; programs: app.getWindows()) and retry`
              : 'application has no window to show; select the application first (raw mode: method getApp or launchApp; programs: cua.getApp then app.launch())',
          )
        }
        return {
          id,
          result: { dispatched: true, windowId: focused.windowId, foregroundChanged: focused.foregroundChanged },
        }
      }
      case 'screenshot': {
        // windowId 必填 → store 取 WindowInfo → context.screenshot(bounds) → base64 带内。
        // D5：不做锁屏门控（读类方法）。pixelWidth/Height 以 PNG IHDR 实际解码尺寸为准。
        const params = frame.params
        needString(method, params, 'appHandle')
        const windowId = needString(method, params, 'windowId')
        const state = await context.store.current()
        const win = state.windows.find((w) => w.address === windowId)
        if (win === undefined) {
          throw providerError(
            'WINDOW_UNRESOLVED',
            `window ${windowId} is not in the current window list; re-read the window list (raw mode: method listWindows; programs: app.getWindows()) and retry`,
          )
        }
        if (win.bounds.w <= 0 || win.bounds.h <= 0) {
          // A4：描述窗口现状（入参是合法查询目标，不指责调用方）。
          throw providerError(
            'INVALID_ARGUMENT',
            `window ${windowId} currently has non-positive bounds (${win.bounds.w}×${win.bounds.h}); nothing to capture`,
          )
        }
        const capture = await context.screenshot(win.bounds)
        return {
          id,
          result: {
            mimeType: 'image/png',
            // D4：规范 base64 带内返回、不落临时文件（protocol.ts:39-41；architecture.md:96-97）。
            data: capture.png.toString('base64'),
            pixelWidth: capture.width,
            pixelHeight: capture.height,
            windowId, // 回显入参（Host 校验 index.ts:423）。
            bounds: { x: win.bounds.x, y: win.bounds.y, width: win.bounds.w, height: win.bounds.h },
            // 绝不能是 'screenshot-pixels'。
            coordinateSpace: 'window-points',
          },
        }
      }
      case 'applicationIcons': {
        // paths → PNG 文件 data URI（≤65536 字符，native-only）；
        // 不存在/非 PNG/超长 → 省略该 key，不抛错（z.record 不要求全 key 在场）。
        const params = frame.params
        const paths = params.paths
        if (!Array.isArray(paths) || paths.some((p) => typeof p !== 'string')) {
          throw providerError('INVALID_ARGUMENT', 'applicationIcons requires a paths array of strings')
        }
        const icons: Record<string, string> = {}
        for (const path of paths as string[]) {
          try {
            const fileStat = await stat(path)
            if (!fileStat.isFile()) continue
            const bytes = await readFile(path)
            if (parsePngSize(bytes) === null) continue // 非 PNG → 省略（v1 仅 PNG 文件）
            const dataUri = `data:image/png;base64,${bytes.toString('base64')}`
            if (dataUri.length <= 65536) icons[path] = dataUri
          } catch {
            continue // 不存在/不可读 → 省略
          }
        }
        return { id, result: icons }
      }
      case 'requestPermission': {
        // no-op：Wayland 无逐应用截屏同意框；AT-SPI 靠目标应用自启 a11y。
        // 返回复用 permissionStatus 的 windows 分支形状（Host systemPermissions.parse，access.ts:47-54）。
        return { id, result: await buildPermissionStatusResult(context.query) }
      }
      case 'openPermissionSettings': {
        // no-op：Linux 无权限设置页可开。
        // Host 强制 z.object({opened: z.literal(true)})（access.ts:282-286）。
        return { id, result: { opened: true } }
      }
      default:
        return {
          id,
          error: {
            code: 'NATIVE_METHOD_NOT_FOUND',
            message: `method ${method} is not implemented by dsh-hypr-cua`,
          },
        }
    }
  } catch (error) {
    if (error instanceof CuaProviderError) {
      return { id, error: { code: error.code, message: error.message } }
    }
    if (error instanceof SnapshotTargetNotImplemented) {
      return { id, error: { code: 'NATIVE_METHOD_NOT_FOUND', message: error.message } }
    }
    return { id, error: { code: 'HELPER_INTERNAL_ERROR', message: String(error) } }
  }
}
