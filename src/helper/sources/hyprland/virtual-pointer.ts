// wlr-virtual-pointer-unstable-v1 注入（移植自 dsh-hyprland lib/wayland/virtual-pointer.js，
// GPL-3.0-only）。Hyprland 实现 zwlr_virtual_pointer_manager_v1（绑定 v2），注入事件与真实
// 指针走同一输入管线。绝对坐标归一化到所有显示器逻辑盒的并集（同 CPointerManager::warpAbsolute）。
// 协议无 swipe/pinch/hold 请求，触摸板手势不可注入。
// opcodes：0 motion(relative)、1 motion_absolute、2 button、3 axis、4 frame、
// 5 axis_source、6 axis_stop、7 axis_discrete。
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { providerError } from '../../core/errors.ts'
import { VIRTUAL_POINTER_EXTENT } from '../../core/geometry.ts'
import { WaylandConnection, fixed, wlString } from './wire.ts'

export const MANAGER_INTERFACE = 'zwlr_virtual_pointer_manager_v1'
const EXTENT = VIRTUAL_POINTER_EXTENT

/** Linux input event button codes（evdev）。 */
export const BUTTONS = Object.freeze({
  left: 0x110,
  right: 0x111,
  middle: 0x112,
  side: 0x113,
  extra: 0x114,
  forward: 0x115,
  back: 0x116,
  task: 0x117,
  left2: 0x11a,
})

/** wl_pointer.axis 值。 */
export const AXIS = Object.freeze({ vertical: 0, horizontal: 1 })

/** wl_pointer.axis_source 值：wheel=0、finger=1、continuous=2、wheel_tilt=3。 */
export const AXIS_SOURCE = Object.freeze({ wheel: 0, finger: 1, continuous: 2, wheel_tilt: 3 })

/** 一个滚轮 notch 的 libinput 坐标值。 */
export const NOTCH = 15

export interface PointerBox {
  x: number
  y: number
  w: number
  h: number
}

export interface Point {
  x: number
  y: number
}

export type ButtonName = keyof typeof BUTTONS

/** 解析按键名 / 0x110 形式 / 十进制码。 */
export function resolveButton(button: string | number): number {
  if (typeof button === 'number' && Number.isFinite(button)) return Math.trunc(button)
  const text = String(button ?? 'left').trim().toLowerCase()
  if (/^[0-9]+$/.test(text)) return Number(text)
  if (/^0x[0-9a-f]+$/.test(text)) return parseInt(text, 16)
  const code = (BUTTONS as Record<string, number | undefined>)[text]
  if (code === undefined) {
    throw providerError(
      'INVALID_ARGUMENT',
      'Unknown mouse button "' +
        text +
        '". Use ' +
        Object.keys(BUTTONS).join(', ') +
        ' or an evdev code such as 272 or 0x110.',
    )
  }
  return code
}

function nowMs(): number {
  return Date.now() & 0xffffffff
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('The operation was aborted.'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('The operation was aborted.'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** 解析 Wayland 显示 socket 路径（$XDG_RUNTIME_DIR/wayland-N；移植自旧项目 instance.js）。 */
export async function resolveWaylandSocket(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const root = env.XDG_RUNTIME_DIR
  if (!root) {
    throw providerError(
      'INPUT_UNAVAILABLE',
      'Cannot find the Wayland display socket: XDG_RUNTIME_DIR is not set. Start the helper inside a Hyprland session.',
    )
  }
  const explicit = env.WAYLAND_DISPLAY ?? ''
  if (explicit !== '') {
    const path = explicit.startsWith('/') ? explicit : join(root, explicit)
    if (await socketExists(path)) return path
  }
  let names: string[] = []
  try {
    names = await readdir(root)
  } catch {
    names = []
  }
  const candidates = names
    .filter((name) => /^wayland-[0-9]+$/.test(name))
    .sort((a, b) => Number(a.slice(8)) - Number(b.slice(8)))
  for (const name of candidates) {
    const path = join(root, name)
    if (await socketExists(path)) return path
  }
  throw providerError(
    'INPUT_UNAVAILABLE',
    'Cannot find the Wayland display socket (looked for wayland-N under ' +
      root +
      '). Start the helper inside a Hyprland session.',
  )
}

async function socketExists(path: string): Promise<boolean> {
  try {
    const info = await stat(path)
    return info.isSocket()
  } catch {
    return false
  }
}

export interface DragOptions {
  button?: string
  durationMs?: number
  steps?: number
}

export interface ScrollOptions {
  dx?: number
  dy?: number
  source?: string
  steps?: number
  intervalMs?: number
}

/** 输入层消费的指针通道形状（真 VirtualPointer 与 fixture 假件共同实现）。 */
export interface PointerChannel {
  /** 建立连接并创建 virtual pointer（懒连接；失败抛 INPUT_UNAVAILABLE）。 */
  ensure(): Promise<void>
  moveTo(x: number, y: number, box: PointerBox): Point
  /** warp 后 +1/−1 相对 move 三连，让合成器重算 surface 焦点。 */
  nudgeFocus(): void
  buttonDown(button: string | number): void
  buttonUp(button: string | number): void
  drag(from: Point, to: Point, box: PointerBox, options?: DragOptions): Promise<void>
  scroll(options: ScrollOptions): Promise<void>
  close(): void
}

/** 一个 wlr-virtual-pointer 客户端：进程内单连接，懒连接。 */
export class VirtualPointer implements PointerChannel {
  private socketPath: string | null
  private connection: WaylandConnection | null = null
  private managerId = 0
  private pointerId = 0
  private globals = new Map<string, { name: number; version: number }>()

  constructor(options?: { socketPath?: string }) {
    this.socketPath = options?.socketPath ?? null
  }

  /** 最近一次 Wayland 协议错误（诊断）。 */
  get connectionError(): Error | null {
    return this.connection?.connectionError ?? null
  }

  /** 指针是否已在活连接上创建。 */
  get ready(): boolean {
    return (
      this.connection !== null && this.pointerId !== 0 && !this.connection.isClosed
    )
  }

  /** 需要时建立连接并创建指针（懒连接；断线后重连）。 */
  async ensure(): Promise<void> {
    if (this.ready) return
    this.close()
    const socketPath = this.socketPath ?? (await resolveWaylandSocket())
    const connection = await WaylandConnection.open(socketPath)
    this.connection = connection
    try {
      const registryId = connection.allocate()
      connection.on(registryId, (opcode, payload) => {
        // wl_registry.global = opcode 0：name(4) interface_len(4) interface… version(4)
        if (opcode !== 0) return
        const name = payload.readUInt32LE(0)
        const length = payload.readUInt32LE(4)
        const iface = payload.subarray(8, 8 + Math.max(0, length - 1)).toString('utf8')
        const versionOffset = 8 + length + ((4 - (length % 4)) % 4)
        this.globals.set(iface, { name, version: payload.readUInt32LE(versionOffset) })
      })
      // wl_registry.bind：registry(id 1)、opcode 1、name、interface、version、id。
      connection.send(1, 1, registryId)
      await connection.roundtrip()
      const manager = this.globals.get(MANAGER_INTERFACE)
      if (!manager) {
        throw providerError(
          'INPUT_UNAVAILABLE',
          'This compositor does not advertise ' +
            MANAGER_INTERFACE +
            ', so synthetic mouse input is unavailable. Window, workspace, layout, config, keyboard and screenshot tools still work.',
        )
      }
      this.managerId = connection.allocate()
      // zwlr_virtual_pointer_manager_v1.get_virtual_pointer：opcode 0、seat(nullable=0)、id。
      connection.send(
        registryId,
        0,
        manager.name,
        wlString(MANAGER_INTERFACE),
        Math.min(manager.version, 2),
        this.managerId,
      )
      this.pointerId = connection.allocate()
      connection.send(this.managerId, 0, 0, this.pointerId)
      await connection.roundtrip()
    } catch (error) {
      this.close()
      throw error
    }
  }

  #assertReady(): void {
    if (this.connection?.connectionError) throw this.connection.connectionError
    if (!this.ready) {
      throw providerError('INPUT_UNAVAILABLE', 'The virtual pointer is not connected.')
    }
  }

  /**
   * 移动指针到逻辑布局坐标。坐标两次量化：此处归一化到 1/65535，合成器再 floor 回像素。
   * 瞄准像素中心（+0.5）消除往返量化偏差（否则 x>~200 时落到 x-1）。
   */
  moveTo(x: number, y: number, box?: PointerBox | null): Point {
    this.#assertReady()
    const width = box && box.w > 0 ? box.w : 1
    const height = box && box.h > 0 ? box.h : 1
    const boxX = box?.x ?? 0
    const boxY = box?.y ?? 0
    const nx = Math.min(1, Math.max(0, (Number(x) + 0.5 - boxX) / width))
    const ny = Math.min(1, Math.max(0, (Number(y) + 0.5 - boxY) / height))
    // zwlr_virtual_pointer_v1.motion_absolute：opcode 1、time、x、y、width、height。
    this.connection?.send(
      this.pointerId,
      1,
      nowMs(),
      Math.round(nx * EXTENT),
      Math.round(ny * EXTENT),
      EXTENT,
      EXTENT,
    )
    return { x: Number(x), y: Number(y) }
  }

  /**
   * warp 后 nudge：warpAbsolute 更新指针位置，但焦点/事件派发跟随 motion 事件——
   * +1x、−1x 两次相对 move + frame，让合成器重算 surface 焦点。
   */
  nudgeFocus(): void {
    this.#assertReady()
    // wl_pointer.motion：opcode 0、time、dx(wl_fixed)、dy(wl_fixed)。
    this.connection?.send(this.pointerId, 0, nowMs(), fixed(1), fixed(0))
    this.connection?.send(this.pointerId, 0, nowMs(), fixed(-1), fixed(0))
    // wl_pointer.frame：opcode 4。
    this.connection?.send(this.pointerId, 4)
  }

  /** 按下一个鼠标按键。wl_pointer.button：opcode 2、time、button、state。 */
  buttonDown(button: string | number): void {
    this.#assertReady()
    this.connection?.send(this.pointerId, 2, nowMs(), resolveButton(button), 1)
    this.connection?.send(this.pointerId, 4)
  }

  /** 释放一个鼠标按键。 */
  buttonUp(button: string | number): void {
    this.#assertReady()
    this.connection?.send(this.pointerId, 2, nowMs(), resolveButton(button), 0)
    this.connection?.send(this.pointerId, 4)
  }

  /** 按下 → 插值移动 → 释放（释放前静止，窗口拖动才能跟上指针）。 */
  async drag(from: Point, to: Point, box: PointerBox, options?: DragOptions): Promise<void> {
    this.#assertReady()
    const button = options?.button ?? 'left'
    const durationMs = options?.durationMs ?? 0
    this.moveTo(from.x, from.y, box)
    await sleep(16)
    this.buttonDown(button)
    await sleep(16)
    if (durationMs > 0) {
      const count = Math.max(2, Math.min(240, Math.trunc(options?.steps ?? durationMs / 8)))
      for (let step = 1; step <= count; step += 1) {
        const t = step / count
        const eased = 1 - (1 - t) ** 3
        this.moveTo(from.x + (to.x - from.x) * eased, from.y + (to.y - from.y) * eased, box)
        if (step < count) await sleep(Math.max(4, durationMs / count))
      }
    } else {
      this.moveTo(to.x, to.y, box)
      await sleep(16)
    }
    // 窗口拖动带自身缓动：指针到达即释放会让窗口掉队（200px 拖动只动 35px）。
    // 释放前静止 140ms，像人类松手前那样让窗口追上。
    await sleep(durationMs > 0 ? 140 : 16)
    this.buttonUp(button)
  }

  /**
   * 在当前指针位置滚动。滚轮 = 每 notch 一个离散事件（axis + axis_source + axis_discrete），
   * 与真实鼠标一致（wheel binds / emulate_discrete_scroll / 平滑滚动应用都期望这个）。
   * axis_source 必须紧跟 axis 请求（合成器把 source 存到已排队的 axis 事件上）。
   */
  async scroll(options?: ScrollOptions): Promise<void> {
    this.#assertReady()
    const connection = this.connection
    if (!connection) return
    const kind = AXIS_SOURCE.wheel
    const notches = Math.max(1, Math.min(50, Math.trunc(options?.steps ?? 1) || 1))
    const vertical = Number(options?.dy ?? 0) || 0
    const horizontal = Number(options?.dx ?? 0) || 0
    if (vertical === 0 && horizontal === 0) {
      throw providerError('INVALID_ARGUMENT', 'scroll needs dx or dy.')
    }
    const gap = Math.max(0, Math.min(2000, Number(options?.intervalMs ?? 0) || 0))
    const emit = (): void => {
      if (vertical !== 0) {
        // wl_pointer.axis：opcode 3、time、axis、value(wl_fixed)。
        connection.send(this.pointerId, 3, nowMs(), AXIS.vertical, fixed(vertical))
        // wl_pointer.axis_source：opcode 5、source。
        connection.send(this.pointerId, 5, kind)
        // wl_pointer.axis_discrete：opcode 7、time、axis、value、discrete。
        // 每 notch 必须带 axis_discrete=round(v/15)。
        const discrete = Math.round(vertical / NOTCH) || (vertical > 0 ? 1 : -1)
        connection.send(this.pointerId, 7, nowMs(), AXIS.vertical, fixed(vertical), discrete)
      }
      if (horizontal !== 0) {
        connection.send(this.pointerId, 3, nowMs(), AXIS.horizontal, fixed(horizontal))
        connection.send(this.pointerId, 5, kind)
        const discrete = Math.round(horizontal / NOTCH) || (horizontal > 0 ? 1 : -1)
        connection.send(this.pointerId, 7, nowMs(), AXIS.horizontal, fixed(horizontal), discrete)
      }
      connection.send(this.pointerId, 4)
    }
    for (let index = 0; index < notches; index += 1) {
      emit()
      // binds:scroll_event_delay（默认 300ms）：两次滚动太近会丢 bind，notch 间留间隔。
      if (index < notches - 1) await sleep(gap)
    }
  }

  /** 关闭连接（合成器销毁指针）。 */
  close(): void {
    this.pointerId = 0
    this.managerId = 0
    this.globals.clear()
    try {
      this.connection?.close()
    } catch {
      /* 已关闭 */
    }
    this.connection = null
  }
}
