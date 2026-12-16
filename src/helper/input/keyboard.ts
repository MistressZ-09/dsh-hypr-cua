// 键盘输入：hl.dsp.send_key_state via hyprctl dispatch（Lua 语法）。
// pressKey：down → 10ms → up（两次派发）；sendKeyEvent：单次事件（无修饰）；
// typeText：分段——可解析字符逐字符 down+up（interval 0），不可解析段走
// wl-copy + Ctrl+V（不保存/不恢复现场）。
// wtype 默认禁用（omarchy#16463 fd 泄漏）；wtypeEnabled 时仅作 typeText 非 ASCII
// 剪贴板失败的最后手段。
import { spawn } from 'node:child_process'
import { providerError } from '../core/errors.ts'
import type { LuaDispatch } from '../sources/hyprland/lua.ts'
import { sendKeyStateExpr, windowSelector } from '../sources/hyprland/lua.ts'
import { characterPayload, resolveKey, resolveMods, segmentText } from './keys.ts'
import type { Clipboard } from './clipboard.ts'

/** pressKey down→up 间隔。 */
export const KEY_STATE_GAP_MS = 10

/** typeText 非 ASCII 段的 Ctrl+V 载荷。 */
const PASTE_PAYLOAD = { mods: 'CTRL', key: 'v' } as const

export interface KeyboardOptions {
  lua: LuaDispatch
  clipboard: Clipboard
  /** wtype 最后手段开关（默认 false；env DSH_HYPR_CUA_WTYPE_FALLBACK）。 */
  wtypeEnabled?: boolean
}

/** wtype 进程执行形状（测试可注入）。 */
export type WtypeExec = (text: string, timeoutMs: number) => Promise<boolean>

const WTYPE_TIMEOUT_MS = 5000

const defaultWtypeExec: WtypeExec = (text, timeoutMs) => {
  return new Promise<boolean>((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn('wtype', [], { stdio: ['pipe', 'ignore', 'pipe'] })
    } catch {
      resolve(false)
      return
    }
    let settled = false
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* 已退出 */
      }
      if (!settled) {
        settled = true
        resolve(false)
      }
    }, timeoutMs)
    child.on('error', () => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        resolve(false)
      }
    })
    child.on('close', (code) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        resolve(code === 0)
      }
    })
    child.stdin?.on('error', () => {
      /* EPIPE：close 事件处理 */
    })
    child.stdin?.end(text, 'utf8')
  })
}

export class Keyboard {
  readonly #lua: LuaDispatch
  readonly #clipboard: Clipboard
  readonly #wtypeEnabled: boolean
  readonly #wtype: WtypeExec

  constructor(options: KeyboardOptions & { wtypeExec?: WtypeExec }) {
    this.#lua = options.lua
    this.#clipboard = options.clipboard
    this.#wtypeEnabled = options.wtypeEnabled ?? false
    this.#wtype = options.wtypeExec ?? defaultWtypeExec
  }

  /** 发送一个 send_key_state 事件；windowAddress 省略 = 发给焦点窗口。 */
  async #send(
    mods: string,
    key: string,
    state: 'down' | 'up',
    windowAddress?: string | null,
  ): Promise<void> {
    const payload = {
      mods,
      key,
      state,
      ...(windowAddress !== undefined && windowAddress !== null
        ? { window: windowSelector(windowAddress) }
        : {}),
    }
    await this.#lua.dispatchLua(sendKeyStateExpr(payload))
  }

  /**
   * 原始键事件（mods/key 已是 Hyprland 名，不再解析）：click 修饰键按住、
   * paste Ctrl+V、releaseHeldInputs 释放用。
   */
  async sendRaw(
    mods: string,
    key: string,
    state: 'down' | 'up',
    windowAddress?: string | null,
  ): Promise<void> {
    await this.#send(mods, key, state, windowAddress)
  }

  /**
   * pressKey：resolveKey/resolveMods 校验（未知 → INVALID_ARGUMENT，绝不静默忽略），
   * send_key_state down → 10ms → up。
   */
  async pressKey(params: {
    key: string
    modifiers?: readonly string[]
    windowAddress?: string | null
  }): Promise<void> {
    const key = resolveKey(params.key)
    if (key === null) {
      throw providerError('INVALID_ARGUMENT', 'unknown key name ' + JSON.stringify(params.key))
    }
    const mods = resolveMods(params.modifiers)
    if (mods === null) {
      throw providerError(
        'INVALID_ARGUMENT',
        'unknown modifier ' + JSON.stringify(params.modifiers?.find((m) => resolveMods([m]) === null) ?? ''),
      )
    }
    await this.#send(mods, key, 'down', params.windowAddress)
    await new Promise((resolve) => setTimeout(resolve, KEY_STATE_GAP_MS))
    await this.#send(mods, key, 'up', params.windowAddress)
  }

  /**
   * sendKeyEvent：单事件（无修饰）。held 注册由 InputController 负责。
   */
  async sendKeyEvent(params: {
    key: string
    direction: 'down' | 'up'
    windowAddress?: string | null
  }): Promise<void> {
    const key = resolveKey(params.key)
    if (key === null) {
      throw providerError('INVALID_ARGUMENT', 'unknown key name ' + JSON.stringify(params.key))
    }
    await this.#send('', key, params.direction, params.windowAddress)
  }

  /**
   * typeText：分段派发。keys 段逐字符 down+up（interval 0）；
   * clipboard 段 wl-copy + Ctrl+V（不保存/不恢复现场）。
   * 空文本 → 零派发直接返回（调用方回 { dispatched: true }）。
   */
  async typeText(text: string, windowAddress?: string | null): Promise<void> {
    if (text === '') return
    for (const segment of segmentText(text)) {
      if (segment.kind === 'keys') {
        for (const ch of segment.text) {
          const payload = characterPayload(ch)
          if (payload === null) continue // segmentText 已保证可解析；防御
          await this.#send(payload.mods, payload.key, 'down', windowAddress)
          await this.#send(payload.mods, payload.key, 'up', windowAddress)
        }
      } else {
        await this.#typeViaClipboard(segment.text, windowAddress)
      }
    }
  }

  /** 非 ASCII 段：wl-copy + Ctrl+V；剪贴板失败且 wtypeEnabled → wtype 最后手段。 */
  async #typeViaClipboard(text: string, windowAddress?: string | null): Promise<void> {
    try {
      await this.#clipboard.writeText(text)
    } catch (err: unknown) {
      if (!this.#wtypeEnabled) throw err
      const typed = await this.#wtype(text, WTYPE_TIMEOUT_MS)
      if (!typed) {
        throw providerError(
          'INPUT_UNAVAILABLE',
          'clipboard injection failed and wtype fallback is unavailable: ' +
            (err instanceof Error ? err.message : String(err)),
        )
      }
      return
    }
    await this.#send(PASTE_PAYLOAD.mods, PASTE_PAYLOAD.key, 'down', windowAddress)
    await this.#send(PASTE_PAYLOAD.mods, PASTE_PAYLOAD.key, 'up', windowAddress)
  }
}
