// Lua 派发通道：hyprctl dispatch <expr>（键盘、焦点恢复、clear-drag 全走这里）。
// 移植自 dsh-hyprland lib/hypr/lua.js（luaQuote/luaValue）+ lib/hypr/text.js
// （pressKeys/dispatchAndReport 表达式形状），GPL-3.0-only。
// 差异：本仓库用 execFile argv（无 shell），表达式不需要 shell 引号包裹
// （单引号包裹是 shell 路径的做法；argv 直传更干净，行为等价）。
// 表达式构建器只产出本插件需要的三种形状：send_key_state / focus / workspace.toggle_special
// / cursor.move——不实现旧项目的 pcall+JSON 回包 harness（hyprctl dispatch 非零退出
// 即失败，stdout 无结构可解析，mapRunnerError 已覆盖错误路径）。
import { providerError } from '../../core/errors.ts'
import {
  mapRunnerError,
  spawnHyprctl,
  type CommandRunner,
} from './client.ts'

export interface LuaDispatchOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

/** 输入层消费的 Lua 派发形状（真 HyprctlLua 与测试假件共同实现）。 */
export interface LuaDispatch {
  dispatchLua(expr: string, opts?: LuaDispatchOptions): Promise<string>
}

export const DEFAULT_LUA_TIMEOUT_MS = 2000

/**
 * hyprctl dispatch 派发：execFile argv（不经 shell），超时 race + AbortSignal，
 * runner 错误经 mapRunnerError 映射（ENOENT→HYPRCTL_UNAVAILABLE、非零退出→
 * HYPRCTL_UNAVAILABLE `exit <code>: <stderr>`、超时→HYPRCTL_TIMEOUT）。
 */
export class HyprctlLua implements LuaDispatch {
  readonly #runner: CommandRunner
  readonly #timeoutMs: number

  constructor(options?: { runner?: CommandRunner; timeoutMs?: number }) {
    this.#runner = options?.runner ?? spawnHyprctl
    this.#timeoutMs = options?.timeoutMs ?? DEFAULT_LUA_TIMEOUT_MS
  }

  async dispatchLua(expr: string, opts?: LuaDispatchOptions): Promise<string> {
    const timeoutMs = opts?.timeoutMs ?? this.#timeoutMs
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(
          providerError('HYPRCTL_TIMEOUT', `hyprctl dispatch timed out after ${timeoutMs}ms`),
        )
      }, timeoutMs)
    })
    try {
      const runnerPromise = this.#runner(['dispatch', expr], {
        timeoutMs,
        signal: controller.signal,
      })
      // 超时获胜时 runner 可能晚些 reject——预挂 no-op catch 防 unhandled rejection。
      runnerPromise.catch(() => {})
      return await Promise.race([runnerPromise, timeoutPromise])
    } catch (err: unknown) {
      throw mapRunnerError(err)
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}

/** Lua 字符串字面量（移植旧项目 luaQuote：\\ \" \n \r \t，其余控制码 → \ddd 十进制）。 */
export function luaString(value: string): string {
  const text = String(value)
  let out = '"'
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    const code = text.charCodeAt(i)
    if (ch === '\\') out += '\\\\'
    else if (ch === '"') out += '\\"'
    else if (ch === '\n') out += '\\n'
    else if (ch === '\r') out += '\\r'
    else if (ch === '\t') out += '\\t'
    else if (code < 32) out += '\\' + String(code).padStart(3, '0')
    else out += ch
  }
  return out + '"'
}

/** Hyprland 窗口选择器（Lua 路径 window 字段；真机已核验 address: 前缀）。 */
export function windowSelector(address: string): string {
  return 'address:' + address
}

export interface KeyStatePayload {
  /** '+' 连接的 Hyprland 修饰键名（CTRL/SHIFT/ALT/SUPER），空串 = 无修饰。 */
  mods?: string
  key: string
  state: 'down' | 'up'
  /** 窗口选择器（windowSelector 形状）；省略 = 发给当前焦点窗口。 */
  window?: string
}

/** hl.dsp.send_key_state({ mods = "...", key = "...", state = "..."[, window = "..."] })。 */
export function sendKeyStateExpr(payload: KeyStatePayload): string {
  const fields: string[] = [
    'mods = ' + luaString(payload.mods ?? ''),
    'key = ' + luaString(payload.key),
    'state = ' + luaString(payload.state),
  ]
  if (payload.window !== undefined && payload.window !== '') {
    fields.push('window = ' + luaString(payload.window))
  }
  return 'hl.dsp.send_key_state({ ' + fields.join(', ') + ' })'
}

/** hl.dsp.focus({ window = "address:..." })（clear-drag 恢复焦点用）。 */
export function focusWindowExpr(address: string): string {
  return 'hl.dsp.focus({ window = ' + luaString(windowSelector(address)) + ' })'
}

/** hl.dsp.focus({ workspace = "<id>" })（clear-drag 切到空工作区用；id 为数字字符串）。 */
export function focusWorkspaceExpr(workspaceId: string): string {
  return 'hl.dsp.focus({ workspace = ' + luaString(String(workspaceId)) + ' })'
}

/** hl.dsp.workspace.toggle_special("dsh-clear-drag")（无空工作区时的临时工作区）。 */
export const TOGGLE_SPECIAL_EXPR = 'hl.dsp.workspace.toggle_special("dsh-clear-drag")'

/** 任意 special workspace 名的 toggle（activate 尽力展开 hidden 窗口所在 special ws；失败不阻断）。 */
export function toggleSpecialExpr(name: string): string {
  return 'hl.dsp.workspace.toggle_special(' + luaString(name) + ')'
}

/**
 * launchApp 备路径：hl.dsp.exec_cmd("<command>")（Hyprland 0.57.x dispatch 命名空间）。
 * command 经 luaString 转义；主路径（detached spawn）失败时才用。
 */
export function execCmdExpr(command: string): string {
  return 'hl.dsp.exec_cmd(' + luaString(command) + ')'
}

/** hl.dsp.cursor.move({ x = <n>, y = <n> })（clear-drag 还原光标；真机已核验 cursor 命名空间）。 */
export function cursorMoveExpr(x: number, y: number): string {
  return 'hl.dsp.cursor.move({ x = ' + String(Math.round(x)) + ', y = ' + String(Math.round(y)) + ' })'
}
