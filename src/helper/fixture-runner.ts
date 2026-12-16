import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CommandRunner } from './sources/hyprland/client.ts'
import { providerError } from './core/errors.ts'
import type { Rect } from './core/types.ts'
import { parsePngSize, type ScreenshotCapture } from './sources/grim.ts'

/**
 * 测试 seam：env DSH_HYPR_CUA_FIXTURE_DIR 设置时，用文件读取替代真 hyprctl runner
 * （wire 测试不依赖 Hyprland）。生产 profile 不设置 → undefined → 真 runner。
 *
 * 文件约定：clients/monitors/workspaces/activewindow/locked/layers 为 .json
 * （形状 = RawClient/RawMonitor/RawWorkspace/RawLocked，满足 reduce 容错）；
 * cursorpos 为 .txt（'x, y' 文本，真机已核验格式）。
 * 文件缺失 → readFileSync ENOENT → mapRunnerError（client.ts:82-94）→ HYPRCTL_UNAVAILABLE。
 *
 * `hyprctl dispatch <expr>` 不读文件——Lua 表达式追加到 <dir>/dispatch-log.jsonl
 * （每行 { expr }）并返回 'ok'（wire 测试断言派发序列用）。
 *
 * DSH_HYPR_CUA_FIXTURE_DELAY_MS：每命令额外延迟（cancel 时序测试用；channel.ts 已放行透传）。
 */
export function fixtureRunnerIfSet(): CommandRunner | undefined {
  const dir = process.env.DSH_HYPR_CUA_FIXTURE_DIR
  if (dir === undefined || dir === '') return undefined
  const delayMs = Number(process.env.DSH_HYPR_CUA_FIXTURE_DELAY_MS ?? '0')
  return async (args) => {
    if (Number.isFinite(delayMs) && delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs))
    }
    const name = args[0] ?? ''
    if (name === 'dispatch') {
      appendFileSync(
        join(dir, 'dispatch-log.jsonl'),
        JSON.stringify({ expr: args[1] ?? '' }) + '\n',
        'utf8',
      )
      return 'ok'
    }
    const file = name === 'cursorpos' ? join(dir, 'cursorpos.txt') : join(dir, `${name}.json`)
    return readFileSync(file, 'utf8')
  }
}

/** 1x1 透明 PNG（fixture 目录无 screenshot.png 时的固定回退；base64 常量避免运行时编码）。 */
const FIXTURE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

/**
 * screenshot seam：env DSH_HYPR_CUA_FIXTURE_DIR 设置时，
 * screenshot 不依赖真 grim——读 <dir>/screenshot.png；缺失 → 固定 1x1 PNG。
 * 产出不可解码 PNG → SCREENSHOT_UNAVAILABLE（wire 测试断言错误帧用）。
 */
export function fixtureScreenshotIfSet(): ((bounds: Rect) => Promise<ScreenshotCapture>) | undefined {
  const dir = process.env.DSH_HYPR_CUA_FIXTURE_DIR
  if (dir === undefined || dir === '') return undefined
  return async () => {
    let png: Buffer
    try {
      png = readFileSync(join(dir, 'screenshot.png'))
    } catch {
      png = FIXTURE_PNG
    }
    const size = parsePngSize(png)
    if (size === null) {
      throw providerError('SCREENSHOT_UNAVAILABLE', 'fixture screenshot.png is not a decodable PNG')
    }
    return { png, width: size.width, height: size.height }
  }
}
