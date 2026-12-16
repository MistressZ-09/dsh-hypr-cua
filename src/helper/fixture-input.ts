// 测试 seam（与 fixture-runner.ts 同机制：DSH_HYPR_CUA_FIXTURE_DIR 设置时启用）。
// FakePointerChannel：记录指针调用到 <dir>/pointer-log.jsonl（wire 测试断言用，
// 不连真 Wayland socket）；fixtureClipboardExec：wl-copy/wl-paste 的文件假件
// （<dir>/clipboard.txt 当前内容 + <dir>/clipboard-log.jsonl 调用记录）。
// 生产 profile 不设置 FIXTURE_DIR → 真 VirtualPointer / 真 wl-clipboard。
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ProcessExec, ProcessResult } from './input/clipboard.ts'
import type {
  DragOptions,
  Point,
  PointerBox,
  PointerChannel,
  ScrollOptions,
} from './sources/hyprland/virtual-pointer.ts'

const POINTER_LOG = 'pointer-log.jsonl'
const CLIPBOARD_LOG = 'clipboard-log.jsonl'
const CLIPBOARD_FILE = 'clipboard.txt'

/** 指针通道假件：全部调用落 JSONL 日志。 */
export class FakePointerChannel implements PointerChannel {
  readonly #dir: string

  constructor(dir: string) {
    this.#dir = dir
  }

  #log(entry: Record<string, unknown>): void {
    appendFileSync(join(this.#dir, POINTER_LOG), JSON.stringify(entry) + '\n', 'utf8')
  }

  async ensure(): Promise<void> {
    this.#log({ call: 'ensure' })
  }

  moveTo(x: number, y: number, box: PointerBox): Point {
    this.#log({ call: 'moveTo', x, y, box })
    return { x, y }
  }

  nudgeFocus(): void {
    this.#log({ call: 'nudgeFocus' })
  }

  buttonDown(button: string): void {
    this.#log({ call: 'buttonDown', button })
  }

  buttonUp(button: string): void {
    this.#log({ call: 'buttonUp', button })
  }

  async drag(from: Point, to: Point, box: PointerBox, options?: DragOptions): Promise<void> {
    this.#log({ call: 'drag', from, to, box, options: options ?? null })
  }

  async scroll(options?: ScrollOptions): Promise<void> {
    this.#log({ call: 'scroll', options: options ?? null })
  }

  close(): void {
    this.#log({ call: 'close' })
  }
}

/** fixture 模式下指针通道（未设置 FIXTURE_DIR → undefined → 真 VirtualPointer）。 */
export function fixturePointerIfSet(dir: string | undefined): PointerChannel | undefined {
  if (dir === undefined || dir === '') return undefined
  return new FakePointerChannel(dir)
}

/**
 * fixture 模式下剪贴板进程假件：
 * wl-copy → 写 clipboard.txt；wl-paste → 读 clipboard.txt（文件缺失 = 无文本剪贴板 →
 * 非零退出，对应真 wl-paste 无该类型数据的行为）。调用全部落 clipboard-log.jsonl。
 */
export function fixtureClipboardExecIfSet(dir: string | undefined): ProcessExec | undefined {
  if (dir === undefined || dir === '') return undefined
  const file = join(dir, CLIPBOARD_FILE)
  const log = join(dir, CLIPBOARD_LOG)
  const exec: ProcessExec = async (cmd, args, opts): Promise<ProcessResult> => {
    appendFileSync(
      log,
      JSON.stringify({ cmd, args, input: opts.input ?? null }) + '\n',
      'utf8',
    )
    if (cmd === 'wl-copy') {
      writeFileSync(file, opts.input ?? '', 'utf8')
      return { ok: true, code: 0, stdout: '', stderr: '' }
    }
    if (cmd === 'wl-paste') {
      try {
        return { ok: true, code: 0, stdout: readFileSync(file, 'utf8'), stderr: '' }
      } catch {
        return { ok: false, code: 1, stdout: '', stderr: 'no text clipboard' }
      }
    }
    return { ok: false, code: 1, stdout: '', stderr: `unexpected fixture command ${cmd}` }
  }
  return exec
}