// 应答构建：state → protocol 形状（listWindows 行 / getState 合成树 / capabilities / permissionStatus）。
// 依赖面刻意最小：只 import core（protocol 的 zod schema 是运行时值、非类型导出，
// 此处用本地结构类型镜像 Host 校验形状；Host 侧校验见 lib/index.js systemPermissions）。
import { execFile } from 'node:child_process'
import { probeDependencies, type DependencyRunner } from './core/capabilities.ts'
import { computeTruncated } from './core/snapshot.ts'
import { toProtocolBounds } from './core/geometry.ts'
import type { DesktopState, Monitor, WindowInfo } from './core/types.ts'
import type { HyprlandQuery } from './sources/hyprland/client.ts'

/** listWindows 单行（镜像 Host WindowsResult，protocol.d.ts:786-798）。 */
export interface WindowsRow {
  windowId: string
  appName: string
  title: string
  bounds: { x: number; y: number; width: number; height: number }
  isOnScreen: boolean
  onCurrentSpace: boolean | null
  /** 非目标应用的窗口——Host 登记几何帧但从响应剔除（native-observation.ts:23-26）。 */
  cacheOnly?: true
}

/** permissionStatus 应答（镜像 Host systemPermissions windows 分支，lib/index.js:2390-2396）。 */
export interface PermissionStatusWindowsResult {
  platform: 'windows'
  sessionLocked: boolean | null
  captureAvailable: boolean
  elevated: boolean
  helper: { path?: string; name?: string }
}

/**
 * listWindows 行映射。Host 校验形状 = WindowsResult（protocol.d.ts:377-383）：
 * {windowId,appName,title,bounds:{x,y,width,height},isOnScreen,onCurrentSpace}。
 * - windowId = address（无应用注册表）；
 * - isOnScreen = mapped && !hidden；
 * - onCurrentSpace：workspaceId === focusedMonitor.activeWorkspaceId；
 *   focusedMonitor 为 null（无 focused 显示器）→ null（"未知"，不是 false）。
 * 全部窗口都列出（含 hidden/unmapped——Host 过滤不在 helper 做）。
 */
export function toWindowsList(state: DesktopState): WindowsRow[] {
  const focused = state.monitors.find((m) => m.name === state.focusedMonitor) ?? null
  return state.windows.map((w) => ({
    windowId: w.address,
    appName: w.appId,
    title: w.title,
    bounds: toProtocolBounds(w.bounds),
    isOnScreen: w.mapped && !w.hidden,
    onCurrentSpace: focused === null ? null : w.workspaceId === focused.activeWorkspaceId,
  }))
}

/**
 * 按 appHandle 过滤。目标应用窗口原样返回；其它应用的窗口标
 * cacheOnly:true（Host 登记几何帧但从模型可见响应剔除）。
 * targetAppIds 由 dispatch 经 AppRegistry.classSetFor 解析（appHandle=desktop id 时
 * 一个 id 可对应多个 class）。
 */
export function toWindowsListForApp(
  state: DesktopState,
  targetAppIds: ReadonlySet<string>,
): WindowsRow[] {
  return toWindowsList(state).map((row) =>
    targetAppIds.has(row.appName) ? row : { ...row, cacheOnly: true as const },
  )
}

/**
 * WindowInfo.monitor 可能是数字索引字符串（reduce.ts:parseMonitorName 不做名字映射，
 * 真机已核验 clients JSON 里 monitor 是数字）：先按名字匹配，
 * 否则按索引取 state.monitors[i]。返回 null → 树里标 'unresolved-monitor'。
 */
function monitorOf(state: DesktopState, w: WindowInfo): Monitor | null {
  const byName = state.monitors.find((m) => m.name === w.monitor)
  if (byName) return byName
  const idx = Number(w.monitor)
  return Number.isInteger(idx) && idx >= 0 && idx < state.monitors.length
    ? (state.monitors[idx] ?? null)
    : null
}

/** 窗口详情行文本（无缩进）。detail=true 追加 hidden/mapped/focused。 */
function windowLineText(w: WindowInfo, detail: boolean): string {
  const geom = `${w.bounds.w}x${w.bounds.h} at ${w.bounds.x},${w.bounds.y}`
  return (
    `window ${w.address} "${w.title}" app=${w.appId} ${geom}` +
    (detail
      ? ` floating=${w.floating} fullscreen=${w.fullscreen} hidden=${w.hidden} mapped=${w.mapped} focused=${w.focused}`
      : ` floating=${w.floating} fullscreen=${w.fullscreen}`)
  )
}

/** monitor 行文本（无缩进）。 */
function monitorLineText(m: Monitor): string {
  return (
    `monitor ${m.name}${m.focused ? ' focused' : ''} activeWorkspace=${m.activeWorkspaceId} ` +
    `${m.width}x${m.height} @${m.scale} at ${m.x},${m.y}`
  )
}

/** workspace 行文本（无缩进）。 */
function workspaceLineText(state: DesktopState, m: Monitor): string {
  const ws = state.workspaces.find((x) => x.id === m.activeWorkspaceId)
  return ws ? `workspace ${ws.id} "${ws.name}"` : `workspace ${m.activeWorkspaceId} "?"`
}

/** buildStateTree 参数：windowId 决定树形（app 级 = 桌面总览；窗口级 = 祖先路径 + 详情行）。 */
export interface StateTreeParams {
  windowId: string | null
  /** 窗口级读取的目标窗口；app 级（windowId=null）省略。 */
  target?: WindowInfo | null
  maxElements: number
  maxDepth: number
}

/**
 * 窗口级头部行：desktop → monitor → workspace → window 详情 → activeWindow。
 * 绝对缩进（每级 2 空格）、无预算计数。AT-SPI 命中路径（dispatch getState 窗口级）
 * 用它生成头部、下接 AT-SPI 子树（atspi/tree.ts renderAtspiTree）；buildStateTree 窗口
 * 分支同样复用它（逐行过 emit 保 visits 计数）。
 */
export function buildWindowStateLines(state: DesktopState, params: StateTreeParams): string[] {
  const lines: string[] = []
  const push = (indent: number, text: string): void => {
    lines.push(`${'  '.repeat(indent)}${text}`)
  }
  push(0, `desktop generation=${state.generation}`)
  const m = params.target ? monitorOf(state, params.target) : null
  if (params.target && m) {
    push(1, monitorLineText(m))
    if (params.maxDepth >= 2) push(2, workspaceLineText(state, m))
    if (params.maxDepth >= 3) push(3, windowLineText(params.target, true))
  } else if (params.target) {
    // monitor 解析失败：仍给窗口详情，标 unresolved-monitor。
    push(1, 'monitor unresolved-monitor')
    if (params.maxDepth >= 2) push(2, 'workspace ?')
    if (params.maxDepth >= 3) push(3, windowLineText(params.target, true))
  } else {
    push(1, `window ${params.windowId ?? ''} not-in-current-list`)
  }
  push(0, `activeWindow=${state.activeWindow ?? 'null'}`)
  return lines
}

/**
 * 截断注记行：truncated flag 被 Host facade 丢弃（api.ts:125），模型看不到
 * flag——截断说明以注记行嵌进树文本。合成路径（buildStateTree）与 AT-SPI 路径
 * （dispatch.tryAtspiWindowState）共用，防两处文案漂移；N 为各自路径的有效元素预算。
 * 仅元素预算截断才加；深度截断不算，不编造。
 */
export function buildTruncationNote(maxElements: number): string {
  return `\n(tree truncated at ${maxElements} elements; read a narrower target or raise maxElements to see more)`
}

/**
 * 合成桌面树（纯字符串；无元素 ID，只读）。确定性顺序：
 * monitor 按 state.monitors 顺序，workspace 按 id 升序，window 按 address 升序。
 * 逐行计数 visits；visits > maxElements 时停止展开（不再追加行），
 * truncated 由 computeTruncated(visits, maxElements) 在收尾统一判定。
 */
export function buildStateTree(
  state: DesktopState,
  params: StateTreeParams,
): { tree: string; visits: number; truncated: boolean } {
  const lines: string[] = []
  let visits = 0
  let over = false
  const emit = (indent: number, text: string): void => {
    if (over) return
    visits += 1
    if (visits > params.maxElements) {
      over = true
      return
    }
    lines.push(`${'  '.repeat(indent)}${text}`)
  }
  const windowLine = (w: WindowInfo, indent: number, detail: boolean): void => {
    emit(indent, windowLineText(w, detail))
  }
  const workspaceOf = (m: Monitor): string => workspaceLineText(state, m)
  const ownerOf = (w: WindowInfo): Monitor | null => monitorOf(state, w)

  if (params.windowId === null) {
    // app 级：desktop → monitor → workspace → window（总览，detail=false）
    emit(0, `desktop generation=${state.generation}`)
    for (const m of state.monitors) {
      emit(1, monitorLineText(m))
      if (params.maxDepth >= 2) {
        emit(2, workspaceOf(m))
        if (params.maxDepth >= 3) {
          const wins = state.windows
            .filter((w) => ownerOf(w) === m)
            .sort((a, b) => a.address.localeCompare(b.address))
          for (const w of wins) windowLine(w, 3, false)
        }
      }
    }
    emit(0, `activeWindow=${state.activeWindow ?? 'null'}`)
    // 未归属到任何 monitor 的窗口（monitor 名字/索引都解析不出）兜底挂在 desktop 下。
    const claimed = new Set(
      state.windows.filter((w) => ownerOf(w) !== null).map((w) => w.address),
    )
    if (params.maxDepth >= 3) {
      const orphans = state.windows
        .filter((w) => !claimed.has(w.address))
        .sort((a, b) => a.address.localeCompare(b.address))
      for (const w of orphans) windowLine(w, 2, false)
    }
  } else {
    // 窗口级：头部行（buildWindowStateLines；AT-SPI 子树由 dispatch 在其下拼接）。
    for (const line of buildWindowStateLines(state, params)) emit(0, line)
  }
  const truncated = computeTruncated(visits, params.maxElements)
  // truncated flag 被 Host facade 丢弃（api.ts:125），模型看不到 flag——
  // 截断说明以文本行嵌进树末尾（仅元素预算；maxDepth 门控不算截断，不编造）。
  const note = truncated ? buildTruncationNote(params.maxElements) : ''
  return { tree: `${lines.join('\n')}${note}`, visits, truncated }
}

/**
 * DependencyRunner：execFile 包装（capabilities.ts 契约：{code:number|null,stdout}）。
 * spawn 失败（ENOENT 等）→ code=1, stdout=''（probeDependencies 判非 0 → false）。
 * 注意：与真 runner（spawn 带 timeoutMs/killSignal）语义一致即可，探测命令都是瞬时命令。
 */
export const dependencyRunner: DependencyRunner = (command, args) =>
  new Promise((resolve) => {
    execFile(command, args, (error, stdout) => {
      resolve({
        code: error == null ? 0 : typeof error.code === 'number' ? error.code : 1,
        stdout: stdout ?? '',
      })
    })
  })

/**
 * getCapabilities 应答（Host 校验 CapabilitiesResult，protocol.d.ts:190-200）。
 * permissions 映射：accessibility ← AT-SPI 可用性（桥可达）、screenRecording ← grim 存在；
 * sessionLocked 直接取 probeDependencies(runner, locked) 的 locked 入参结果。
 * 静态字段（platform/methods/appLevelAccessibility/keyboard/systemInput/browser/
 * coordinateSpace）由 Host 用 backend.capabilities 覆写（cua/src/index.ts:477-488），
 * 此处只填运行时字段；zod 默认值兜底缺省。
 */
export async function buildCapabilitiesRuntime(
  query: HyprlandQuery,
  runner: DependencyRunner = dependencyRunner,
  /** AT-SPI 可用性来源（bridge.available）。省略时退化为 probe.atspi（桥进程在
   *  即视为可用；main.ts 生产路径显式传入 bridge.available）。 */
  atspi?: { available: boolean },
): Promise<Record<string, unknown>> {
  const locked = await query.locked()
  const probe = await probeDependencies(runner, locked)
  return {
    // D11：accessibility = AT-SPI 可用性（probe.atspi && 桥可用），不再用 hyprctl 存在性冒充。
    permissions: {
      accessibility: probe.atspi && (atspi?.available ?? true),
      screenRecording: probe.grim,
    },
    sessionLocked: probe.sessionLocked,
  }
}

/**
 * permissionStatus 应答（Host 校验 PermissionStatusResult，protocol.d.ts:147-153）。
 * 形状取 Windows 分支（access.ts:47-54，无 Linux 分支）：platform 'windows' +
 * sessionLocked/captureAvailable/elevated/helper{path,name}。
 * 偏离注记：spec 签名 (query) 无 runner；这里加可选 runner 形参供测试注入
 * （真 runner 仍是默认值，生产行为不变）。
 */
export async function buildPermissionStatusResult(
  query: HyprlandQuery,
  runner: DependencyRunner = dependencyRunner,
): Promise<PermissionStatusWindowsResult> {
  const locked = await query.locked()
  const probe = await probeDependencies(runner, locked)
  return {
    platform: 'windows',
    sessionLocked: probe.sessionLocked,
    captureAvailable: probe.grim,
    elevated: false,
    helper: { path: process.execPath, name: 'dsh-hypr-cua-helper' },
  }
}
