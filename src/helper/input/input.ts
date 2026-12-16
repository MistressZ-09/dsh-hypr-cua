// 输入编排层：锁屏门控、窗口解析、坐标换算、paste 五步、
// held 注册、InputQueue 单飞串行。所有输入 method 的公共前置：
// params 手写校验（dispatch 层）→ 锁屏门控 → windowId 解析 → 坐标换算 → 注入。
// 坐标：helper 只收绝对像素（Host coordinates.ts 已把 relative 0-999 转成窗口内 native
// 像素）；窗口内坐标 + 窗口原点（注入时刻重查）→ 全局（可负）；virtual-pointer 归一化
// 到显示器并集盒（motion_absolute +0.5px 中心归一化在 virtual-pointer.ts 内）。
import { providerError } from '../core/errors.ts'
import { unionBox, windowToGlobal } from '../core/geometry.ts'
import type { DesktopState, Point, WindowInfo } from '../core/types.ts'
import type { DesktopStateStore } from '../core/state.ts'
import type { HyprlandQuery } from '../sources/hyprland/client.ts'
import type { LuaDispatch } from '../sources/hyprland/lua.ts'
import {
  TOGGLE_SPECIAL_EXPR,
  cursorMoveExpr,
  focusWindowExpr,
  focusWorkspaceExpr,
} from '../sources/hyprland/lua.ts'
import type { PointerBox, PointerChannel } from '../sources/hyprland/virtual-pointer.ts'
import type { Clipboard } from './clipboard.ts'
import type { HeldInput, HeldRegistry, MouseButton } from './held.ts'
import { Keyboard } from './keyboard.ts'
import { resolveKey, resolveMods } from './keys.ts'

/** paste 注入后 settle（300ms）。 */
export const PASTE_SETTLE_MS = 300

/** scroll notch 间隔（binds:scroll_event_delay 默认 300ms）。 */
export const SCROLL_GAP_MS = 300

/**
 * mouseButton → HeldMouseInput.button 字面量联合。Host 协议 toggleMouse 的
 * mouseButton 本就是 'left'|'right'|'middle' 字面量；helper 防御层：未知值 →
 * INVALID_ARGUMENT（风格同 resolveKey/resolveMods），缺省 'left'。
 */
export function resolveMouseButton(value: string | undefined): MouseButton {
  if (value === undefined || value === '') return 'left'
  if (value === 'left' || value === 'right' || value === 'middle') return value
  throw providerError('INVALID_ARGUMENT', `unknown mouseButton ${JSON.stringify(value)}`)
}

/** click 默认 press→release 间隔（未给 holdMs 时；旧项目 click 实现同值）。 */
export const CLICK_PRESS_HOLD_MS = 16

/** 双击两次 click 之间的间隔（旧项目 click 实现同值）。 */
export const CLICK_DOUBLE_GAP_MS = 70

/** clear-drag 焦点脱离/恢复静置（旧项目 clearDrag 同值）。 */
export const CLEAR_DRAG_SETTLE_MS = 140

export interface InputContext {
  query: HyprlandQuery
  store: DesktopStateStore
  lua: LuaDispatch
  clipboard: Clipboard
  pointer: PointerChannel
  held: HeldRegistry
  wtypeEnabled: boolean
}

/** 输入操作单飞队列：所有输入 method 串行（并发输入交叠会乱序注入）。 */
export class InputQueue {
  #tail: Promise<unknown> = Promise.resolve()

  run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(task, task)
    this.#tail = next.catch(() => {})
    return next
  }
}

/** 锁屏门控：locked() === true → SESSION_LOCKED；null（无法判定）放行。 */
export async function assertUnlocked(query: HyprlandQuery): Promise<void> {
  const locked = await query.locked()
  if (locked === true) {
    throw providerError('SESSION_LOCKED', 'session is locked; input methods are unavailable')
  }
}

export interface InputTarget {
  /** Hyprland address（Lua window 选择器用）。 */
  address: string
  /** 协议 windowId（= address；Host 侧标识）。 */
  windowId: string
  /** 窗口信息（指针方法要 bounds 换算全局坐标；解析不到为 null）。 */
  window: WindowInfo | null
}

/**
 * windowId 解析：给了 windowId → 按 address 找，找不到 → WINDOW_UNRESOLVED；
 * 省略 → state.activeWindow，无焦点窗口 → FOREGROUND_REQUIRED。
 */
export async function resolveInputTarget(
  store: DesktopStateStore,
  windowId?: string | null,
): Promise<InputTarget> {
  const state = await store.current()
  if (windowId !== undefined && windowId !== null && windowId !== '') {
    const win = state.windows.find((candidate) => candidate.address === windowId)
    if (win === undefined) {
      throw providerError(
        'WINDOW_UNRESOLVED',
        `window ${windowId} is not in the current window list (generation ${state.generation})`,
      )
    }
    return { address: win.address, windowId: win.address, window: win }
  }
  const active = state.activeWindow
  if (active === null || active === '') {
    throw providerError('FOREGROUND_REQUIRED', 'no focused window; pass a windowId')
  }
  const win = state.windows.find((candidate) => candidate.address === active) ?? null
  return { address: active, windowId: active, window: win }
}

/** 窗口内 native 像素 → 全局逻辑坐标（注入时刻的窗口原点；可负）。 */
function globalPoint(state: DesktopState, window: WindowInfo, local: Point): Point {
  return windowToGlobal(local, { x: window.bounds.x, y: window.bounds.y })
}

function unionBoxOf(state: DesktopState): PointerBox {
  // Hyprland 把 motion_absolute 的归一化坐标映射到逻辑 extent（真机 scale=2.5 实测：
  // 逻辑盒归一化光标精确落点，物理盒归一化偏 scale 倍）。窗口 bounds / globalPoint
  // 也是逻辑坐标，故 monitors -j 的物理尺寸须先除以 scale 换成逻辑盒再取并集。
  const logical = state.monitors.map((monitor) => {
    const scale = Number.isFinite(monitor.scale) && monitor.scale > 0 ? monitor.scale : 1
    return { ...monitor, width: monitor.width / scale, height: monitor.height / scale }
  })
  const box = unionBox(logical)
  return { x: box.x, y: box.y, w: box.w, h: box.h }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export interface MouseMoveParams {
  appHandle: string
  windowId?: string
  x: number
  y: number
}

export interface ClickParams {
  appHandle: string
  windowId?: string
  x: number
  y: number
  mouseButton?: string
  clickCount?: number
  holdMs?: number
  modifiers?: readonly string[]
}

export interface DragParams {
  appHandle: string
  windowId?: string
  fromX: number
  fromY: number
  toX: number
  toY: number
  mouseButton?: string
  modifiers?: readonly string[]
  durationMs?: number
  steps?: number
}

export interface ScrollParams {
  appHandle: string
  windowId?: string
  x: number
  y: number
  deltaLinesX?: number
  deltaLinesY?: number
}

export interface ToggleMouseParams {
  appHandle: string
  windowId: string
  mouseButton?: string
  direction: 'down' | 'up'
}

export interface PasteParams {
  appHandle: string
  windowId?: string
  text: string
  format?: 'text' | 'html'
  maxClipboardBytes?: number
  pasteReadTimeoutMs?: number
}

/** 输入方法统一结果形状（Host ActionResult / HoverResult）。 */
export interface DispatchedResult {
  dispatched: true
}

export interface MouseMoveResult {
  dispatched: true
  foregroundChanged: null
  hoverRoute: 'system-pointer'
  systemPointerMoved: true
}

const PASTE_MAX_BYTES_DEFAULT = 32 * 1024 * 1024
const PASTE_READ_TIMEOUT_DEFAULT = 1000
const NOTCH = 15
const MAX_NOTCHES = 50

/**
 * 输入编排：dispatch 层校验后调用。所有方法经 InputQueue 串行；
 * 指针方法先 ensure()（懒连接；manager 缺失 → INPUT_UNAVAILABLE 降级）。
 */
export class InputController {
  readonly #ctx: InputContext
  readonly #queue = new InputQueue()
  readonly keyboard: Keyboard

  constructor(ctx: InputContext) {
    this.#ctx = ctx
    this.keyboard = new Keyboard({
      lua: ctx.lua,
      clipboard: ctx.clipboard,
      wtypeEnabled: ctx.wtypeEnabled,
    })
  }

  /** mouseMove：current()（不强制刷新）→ 解析 → 全局坐标 → motion_absolute + nudge。 */
  mouseMove(params: MouseMoveParams): Promise<MouseMoveResult> {
    return this.#queue.run(async () => {
      await assertUnlocked(this.#ctx.query)
      const target = await resolveInputTarget(this.#ctx.store, params.windowId)
      const state = await this.#ctx.store.current()
      if (target.window === null) {
        throw providerError(
          'WINDOW_UNRESOLVED',
          `window ${target.windowId} has no bounds in the current state`,
        )
      }
      const global = globalPoint(state, target.window, { x: params.x, y: params.y })
      await this.#ctx.pointer.ensure()
      this.#ctx.pointer.moveTo(global.x, global.y, unionBoxOf(state))
      this.#ctx.pointer.nudgeFocus()
      return {
        dispatched: true,
        foregroundChanged: null,
        hoverRoute: 'system-pointer',
        systemPointerMoved: true,
      }
    })
  }

  /** click：强制刷新 → 解析 → moveTo → 可选修饰键按住 → 按下/释放（holdMs 或双击）。 */
  click(params: ClickParams): Promise<DispatchedResult> {
    return this.#queue.run(async () => {
      await assertUnlocked(this.#ctx.query)
      await this.#ctx.store.refresh()
      const target = await resolveInputTarget(this.#ctx.store, params.windowId)
      const state = await this.#ctx.store.current()
      if (target.window === null) {
        throw providerError(
          'WINDOW_UNRESOLVED',
          `window ${target.windowId} has no bounds in the current state`,
        )
      }
      const global = globalPoint(state, target.window, { x: params.x, y: params.y })
      const button = params.mouseButton ?? 'left'
      const holdMs = params.holdMs
      const clickCount = params.clickCount ?? 1
      await this.#ctx.pointer.ensure()
      this.#ctx.pointer.moveTo(global.x, global.y, unionBoxOf(state))
      const mods = params.modifiers !== undefined ? resolveMods(params.modifiers) : ''
      if (mods === null) {
        throw providerError('INVALID_ARGUMENT', 'unknown modifier in click modifiers')
      }
      const modList = mods === '' ? [] : mods.split('+')
      for (const mod of modList) {
        await this.keyboard.sendRaw(mod, '', 'down', target.address)
      }
      try {
        if (holdMs !== undefined && holdMs > 0) {
          this.#ctx.pointer.buttonDown(button)
          await sleep(holdMs)
          this.#ctx.pointer.buttonUp(button)
        } else if (clickCount >= 2) {
          this.#ctx.pointer.buttonDown(button)
          await sleep(CLICK_PRESS_HOLD_MS)
          this.#ctx.pointer.buttonUp(button)
          await sleep(CLICK_DOUBLE_GAP_MS)
          this.#ctx.pointer.buttonDown(button)
          await sleep(CLICK_PRESS_HOLD_MS)
          this.#ctx.pointer.buttonUp(button)
        } else {
          this.#ctx.pointer.buttonDown(button)
          await sleep(CLICK_PRESS_HOLD_MS)
          this.#ctx.pointer.buttonUp(button)
        }
      } finally {
        for (const mod of [...modList].reverse()) {
          await this.keyboard.sendRaw(mod, '', 'up', target.address).catch(() => {})
        }
      }
      return { dispatched: true }
    })
  }

  /** drag：强制刷新 → from/to 全局坐标（注入时刻原点）→ 按下插值移动 140ms 静止释放 → clear-drag 兜底。 */
  drag(params: DragParams): Promise<DispatchedResult> {
    return this.#queue.run(async () => {
      await assertUnlocked(this.#ctx.query)
      await this.#ctx.store.refresh()
      const target = await resolveInputTarget(this.#ctx.store, params.windowId)
      const state = await this.#ctx.store.current()
      if (target.window === null) {
        throw providerError(
          'WINDOW_UNRESOLVED',
          `window ${target.windowId} has no bounds in the current state`,
        )
      }
      const from = globalPoint(state, target.window, { x: params.fromX, y: params.fromY })
      const to = globalPoint(state, target.window, { x: params.toX, y: params.toY })
      const button = params.mouseButton ?? 'left'
      const mods = params.modifiers !== undefined ? resolveMods(params.modifiers) : ''
      if (mods === null) {
        throw providerError('INVALID_ARGUMENT', 'unknown modifier in drag modifiers')
      }
      const modList = mods === '' ? [] : mods.split('+')
      for (const mod of modList) {
        await this.keyboard.sendRaw(mod, '', 'down', target.address)
      }
      await this.#ctx.pointer.ensure()
      try {
        await this.#ctx.pointer.drag(from, to, unionBoxOf(state), {
          button,
          durationMs: params.durationMs,
          steps: params.steps,
        })
      } finally {
        for (const mod of [...modList].reverse()) {
          await this.keyboard.sendRaw(mod, '', 'up', target.address).catch(() => {})
        }
        // Hyprland 在 drag 活跃期丢弃合成指针按键（CSeatManager 提前返回），
        // 一次 stuck drag 会让后续 click 全部 no-op——Escape 兜底（焦点脱离到空工作区）。
        await this.clearStuckDrag().catch(() => {})
      }
      return { dispatched: true }
    })
  }

  /** scroll：强制刷新 → moveTo 目标 → 每 notch 一个离散 axis 事件（axis_discrete=round(v/15)）。 */
  scroll(params: ScrollParams): Promise<DispatchedResult> {
    return this.#queue.run(async () => {
      await assertUnlocked(this.#ctx.query)
      await this.#ctx.store.refresh()
      const target = await resolveInputTarget(this.#ctx.store, params.windowId)
      const state = await this.#ctx.store.current()
      if (target.window === null) {
        throw providerError(
          'WINDOW_UNRESOLVED',
          `window ${target.windowId} has no bounds in the current state`,
        )
      }
      const dxLines = Math.trunc(params.deltaLinesX ?? 0)
      const dyLines = Math.trunc(params.deltaLinesY ?? 0)
      if (dxLines === 0 && dyLines === 0) return { dispatched: true }
      const global = globalPoint(state, target.window, { x: params.x, y: params.y })
      await this.#ctx.pointer.ensure()
      this.#ctx.pointer.moveTo(global.x, global.y, unionBoxOf(state))
      const notches = Math.min(MAX_NOTCHES, Math.max(1, Math.max(Math.abs(dxLines), Math.abs(dyLines))))
      // Host 合同 deltaLines 正 = reveal above/left（显示上方/左侧内容）；
      // wl_pointer axis 正 = 向下/向右（libinput 语义）→ 符号取反。
      const dy = dyLines > 0 ? -NOTCH : dyLines < 0 ? NOTCH : 0
      const dx = dxLines > 0 ? -NOTCH : dxLines < 0 ? NOTCH : 0
      await this.#ctx.pointer.scroll({
        dx,
        dy,
        steps: notches,
        intervalMs: SCROLL_GAP_MS,
      })
      return { dispatched: true }
    })
  }

  /** toggleMouse：无坐标——当前光标位置按下/释放；held 登记/注销（Host 只认 down 跟踪）。 */
  toggleMouse(params: ToggleMouseParams): Promise<DispatchedResult> {
    return this.#queue.run(async () => {
      await assertUnlocked(this.#ctx.query)
      await this.#ctx.store.refresh()
      const target = await resolveInputTarget(this.#ctx.store, params.windowId)
      const button = resolveMouseButton(params.mouseButton)
      await this.#ctx.pointer.ensure()
      const held: HeldInput = {
        kind: 'mouse',
        appHandle: params.appHandle,
        mode: 'window',
        button,
        windowId: target.windowId,
      }
      if (params.direction === 'down') {
        this.#ctx.pointer.buttonDown(button)
        this.#ctx.held.add(held)
      } else {
        this.#ctx.pointer.buttonUp(button)
        this.#ctx.held.remove(held)
      }
      return { dispatched: true }
    })
  }

  /** typeText：键盘分段派发（keys 逐字符；非 ASCII wl-copy + Ctrl+V）。 */
  typeText(params: { appHandle: string; windowId?: string; text: string }): Promise<DispatchedResult> {
    return this.#queue.run(async () => {
      await assertUnlocked(this.#ctx.query)
      const target = await resolveInputTarget(this.#ctx.store, params.windowId)
      await this.keyboard.typeText(params.text, target.address)
      return { dispatched: true }
    })
  }

  /**
   * paste 五步：保存 → 注入 → Ctrl+V → 300ms settle → 回读一致才恢复。
   * 保存失败 → PASTE_NOT_CONSUMED（剪贴板未动）；注入失败 → INPUT_UNAVAILABLE；
   * 回读不一致 → 不恢复、dispatched:true；恢复失败 → dispatched:true + 不报错。
   */
  paste(params: PasteParams): Promise<DispatchedResult> {
    return this.#queue.run(async () => {
      await assertUnlocked(this.#ctx.query)
      const target = await resolveInputTarget(this.#ctx.store, params.windowId)
      const maxBytes = params.maxClipboardBytes ?? PASTE_MAX_BYTES_DEFAULT
      const readTimeout = params.pasteReadTimeoutMs ?? PASTE_READ_TIMEOUT_DEFAULT
      const byteLength = Buffer.byteLength(params.text, 'utf8')
      if (byteLength > maxBytes) {
        throw providerError(
          'INVALID_ARGUMENT',
          'text exceeds maxClipboardBytes (' + String(byteLength) + ' > ' + String(maxBytes) + ')',
        )
      }
      // 1. 保存现场。空/非文本剪贴板（wl-paste 非零退出或空串）→ 中止，剪贴板未动。
      const saved = await this.#ctx.clipboard.saveText(readTimeout)
      if (saved === null || saved === '') {
        throw providerError(
          'PASTE_NOT_CONSUMED',
          'cannot save current clipboard (empty or non-text); paste aborted without modifying it',
        )
      }
      // 2. 注入。失败 → INPUT_UNAVAILABLE（剪贴板可能已部分写入）。
      const mime = params.format === 'html' ? 'text/html' : 'text/plain'
      await this.#ctx.clipboard.writeText(params.text, mime)
      // 3. Ctrl+V（窗口目标）。
      await this.keyboard.sendRaw('CTRL', 'v', 'down', target.address)
      await this.keyboard.sendRaw('CTRL', 'v', 'up', target.address)
      // 4. settle。
      await sleep(PASTE_SETTLE_MS)
      // 5. 回读一致才恢复现场；不一致 = 粘贴可能未被消费，保持注入内容。
      // 回读必须用注入时的 mime（format=html 时剪贴板只有 text/html flavor，
      // 回读 text/plain 必然失败 → 恢复门永不通过、用户原剪贴板丢失）。
      const readBack = await this.#ctx.clipboard.readBack(readTimeout, mime)
      if (readBack !== null && readBack === params.text) {
        try {
          await this.#ctx.clipboard.writeText(saved, 'text/plain')
        } catch (err: unknown) {
          process.stderr.write(
            '[dsh-hypr-cua] paste: clipboard restore failed: ' +
              (err instanceof Error ? err.message : String(err)) +
              '\n',
          )
        }
      }
      return { dispatched: true }
    })
  }

  /** pressKey：resolveKey/resolveMods 校验 + down/10ms/up（键盘层实现）。 */
  pressKey(params: {
    appHandle: string
    windowId?: string
    key: string
    modifiers?: readonly string[]
  }): Promise<DispatchedResult> {
    return this.#queue.run(async () => {
      await assertUnlocked(this.#ctx.query)
      const target = await resolveInputTarget(this.#ctx.store, params.windowId)
      await this.keyboard.pressKey({
        key: params.key,
        modifiers: params.modifiers,
        // 显式 windowId → address 选择器（确定性目标）；省略 → 发给焦点（无 window 字段，
        // 与 sendKeyEvent 的 application 模式及 releaseHeldInputs 的释放路径对称）。
        windowAddress:
          params.windowId !== undefined && params.windowId !== '' ? target.address : null,
      })
      return { dispatched: true }
    })
  }

  /** sendKeyEvent：单事件 + held 登记（down）/注销（up，幂等）。 */
  sendKeyEvent(params: {
    appHandle: string
    windowId?: string
    key: string
    direction: 'down' | 'up'
  }): Promise<DispatchedResult> {
    return this.#queue.run(async () => {
      await assertUnlocked(this.#ctx.query)
      const target = await resolveInputTarget(this.#ctx.store, params.windowId)
      const key = resolveKey(params.key)
      if (key === null) {
        throw providerError('INVALID_ARGUMENT', 'unknown key name ' + JSON.stringify(params.key))
      }
      const held: HeldInput = {
        kind: 'key',
        appHandle: params.appHandle,
        mode: params.windowId !== undefined && params.windowId !== '' ? 'window' : 'application',
        key,
        ...(params.windowId !== undefined && params.windowId !== ''
          ? { windowId: target.windowId }
          : {}),
      }
      await this.keyboard.sendKeyEvent({
        key: params.key,
        direction: params.direction,
        windowAddress:
          params.windowId !== undefined && params.windowId !== '' ? target.address : null,
      })
      if (params.direction === 'down') this.#ctx.held.add(held)
      else this.#ctx.held.remove(held)
      return { dispatched: true }
    })
  }

  /** getHeldInputs：只读，不门控。 */
  getHeldInputs(): HeldInput[] {
    return this.#ctx.held.list()
  }

  /**
   * releaseHeldInputs：逆序释放；单个失败 → stderr、继续；始终应答（Host 要求）；清空登记。
   * 不门控（锁屏下释放是清理路径）。
   */
  async releaseHeldInputs(): Promise<HeldInput[]> {
    const entries = [...this.#ctx.held.list()].reverse()
    for (const entry of entries) {
      try {
        if (entry.kind === 'key') {
          await this.keyboard.sendRaw(
            '',
            entry.key,
            'up',
            entry.mode === 'window' ? entry.windowId : null,
          )
        } else {
          this.#ctx.pointer.buttonUp(entry.button)
        }
      } catch (err: unknown) {
        process.stderr.write(
          '[dsh-hypr-cua] releaseHeldInputs: failed to release ' +
            JSON.stringify(entry) +
            ': ' +
            (err instanceof Error ? err.message : String(err)) +
            '\n',
        )
      }
    }
    this.#ctx.held.clear()
    return entries
  }

  /**
   * clear-drag 兜底（移植旧项目 clearDrag）：焦点脱离到空工作区（无空工作区 → 临时
   * special workspace）→ Escape tap（不到达应用）→ 恢复焦点/光标。全部 best-effort。
   */
  async clearStuckDrag(): Promise<void> {
    const state = await this.#ctx.store.current()
    const previousAddress = state.activeWindow
    const occupied = new Set(state.windows.map((window) => String(window.workspaceId)))
    const empty = state.workspaces.find((workspace) => !occupied.has(String(workspace.id)))
    let usedSpecial = false
    if (empty !== undefined) {
      await this.#ctx.lua.dispatchLua(focusWorkspaceExpr(String(empty.id)))
    } else {
      usedSpecial = true
      await this.#ctx.lua.dispatchLua(TOGGLE_SPECIAL_EXPR)
    }
    await sleep(CLEAR_DRAG_SETTLE_MS)
    // Escape tap 前先验证焦点确实已脱离：全占用桌面上 toggle_special 是返回 ok 的
    // no-op（Hyprland 0.57.2 真机实测：不创建 special ws、焦点不动），焦点仍停在
    // 应用窗口上；此时无验证的 tap 会被应用收到（zenity --entry：Escape=取消 →
    // 进程退出，真机实测）。键盘路由跟随真实 activewindow（真机实测：焦点在别的
    // 窗口时 tap 不到达原应用），故仅在无焦点窗口（activewindow=null）时 tap，
    // 否则跳过——best-effort 兜底宁可不出击，不可误伤。
    const focused = await this.#ctx.query.activewindow()
    if (focused === null) {
      // Escape tap 不带 window 选择器：焦点已脱离应用，按键不到达任何窗口。
      await this.#ctx.lua.dispatchLua(
        'hl.dsp.send_key_state({ mods = "", key = "Escape", state = "down" })',
      )
      await this.#ctx.lua.dispatchLua(
        'hl.dsp.send_key_state({ mods = "", key = "Escape", state = "up" })',
      )
      await sleep(CLEAR_DRAG_SETTLE_MS)
    }
    if (usedSpecial) {
      await this.#ctx.lua.dispatchLua(TOGGLE_SPECIAL_EXPR)
    }
    if (previousAddress !== null && previousAddress !== '') {
      await this.#ctx.lua.dispatchLua(focusWindowExpr(previousAddress))
    }
    await this.#ctx.lua.dispatchLua(cursorMoveExpr(state.cursor.x, state.cursor.y))
  }
}
