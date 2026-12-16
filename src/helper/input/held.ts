// held 输入注册表（Host held-inputs.ts:9-13 形状）。
// Host getHeldInputs/releaseHeldInputs 的结果都是「条目数组」（plain array）。
// 条目：{ kind: 'key', appHandle, mode, key, windowId? } |
//       { kind: 'mouse', appHandle, mode, button, windowId }。
// mode：'window'（带 windowId）| 'application' | 'system'（只用前两种）。
// 去重：同 (appHandle, kind, key|button, windowId) 覆盖；remove 幂等；list 不删。

export interface HeldKeyInput {
  kind: 'key'
  appHandle: string
  mode: 'application' | 'window' | 'system'
  key: string
  windowId?: string
}

/** Host held-inputs.ts:12 的 button 字面量联合。 */
export type MouseButton = 'left' | 'right' | 'middle'

export interface HeldMouseInput {
  kind: 'mouse'
  appHandle: string
  mode: 'application' | 'window' | 'system'
  /** 收窄为 Host held-inputs.ts:12 的字面量联合（否则 Host heldInputs.parse 抛 NATIVE_PROTOCOL）。 */
  button: MouseButton
  windowId: string
}

export type HeldInput = HeldKeyInput | HeldMouseInput

function heldId(input: HeldInput): string {
  const target = input.kind === 'key' ? `key:${input.key}` : `mouse:${input.button}`
  return `${input.appHandle}|${target}|${input.windowId ?? ''}`
}

export class HeldRegistry {
  readonly #entries = new Map<string, HeldInput>()

  /** 登记（同 id 覆盖）。 */
  add(input: HeldInput): void {
    this.#entries.set(heldId(input), input)
  }

  /** 注销；不存在为 no-op（幂等）。 */
  remove(input: HeldInput): void {
    this.#entries.delete(heldId(input))
  }

  /** 当前登记（按插入序）。 */
  list(): HeldInput[] {
    return [...this.#entries.values()]
  }

  /** 清空。 */
  clear(): void {
    this.#entries.clear()
  }
}
