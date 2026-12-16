// grim 截图捕获：`grim -g "<x>,<y> <w>x<h>" -s 1 -t png -`。
//
// - `-s 1`：输出逻辑像素（真机实测），与坐标帧 logical 坐标一致
//   → Host 恒等映射。
// - `-`：stdout 输出，base64 带内返回、不落临时文件（architecture.md:96-97）。
// - 回退：stdout `-` 组合未实测——主路径产出不可解码 PNG / 非零退出时，改写
//   临时文件重试一次；仍失败才报错。
// - pixelWidth/Height 以 PNG IHDR 实际解码尺寸为准（Host index.ts:436-442 核对）。
// - 超时默认 5000ms（与 Host screenshotTimeoutMs 对齐，config.ts:58）；env
//   DSH_HYPR_CUA_GRIM_TIMEOUT_MS 可覆盖（测试用；注意 helper 真实环境 DSH_* 被
//   scrubbedParentEnv 剥除，测试经 opts 注入）。
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { providerError } from '../core/errors.ts'
import type { Rect } from '../core/types.ts'

/** 默认超时（与 Host screenshotTimeoutMs 默认 5000 对齐）。 */
export const DEFAULT_GRIM_TIMEOUT_MS = 5000

export interface ScreenshotCapture {
  png: Buffer
  /** PNG IHDR 实际解码宽（正整数 ≤ 2^32-1，protocol.ts:8）。 */
  width: number
  height: number
}

/** grim 子进程结果（默认 spawner 与测试假 spawner 共用）。 */
export interface GrimSpawnResult {
  stdout: Buffer
  stderr: string
  /** 退出码；被超时 kill → null。 */
  exitCode: number | null
  timedOut: boolean
}

/** 命令执行器注入点（单测用假 spawner；默认 spawnGrim）。 */
export type GrimSpawner = (
  args: string[],
  opts: { timeoutMs: number },
) => Promise<GrimSpawnResult>

export interface CaptureOptions {
  /** 超时预算（默认 env DSH_HYPR_CUA_GRIM_TIMEOUT_MS → DEFAULT_GRIM_TIMEOUT_MS）。 */
  timeoutMs?: number
  /** grim 可执行文件（默认 'grim'，经 PATH 查找——D13：PATH 存活）。 */
  executable?: string
  /** 假 spawner 注入（wire/单测）。 */
  runner?: GrimSpawner
}

/** env 覆盖（仅有限正数生效）。 */
export function grimTimeoutFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DSH_HYPR_CUA_GRIM_TIMEOUT_MS
  if (raw === undefined) return DEFAULT_GRIM_TIMEOUT_MS
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_GRIM_TIMEOUT_MS
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/**
 * 手动解析 PNG IHDR（签名 8 字节 + IHDR chunk：length(4) + 'IHDR'(4) + width(4 BE)
 * + height(4 BE)），无第三方依赖。非法 → null。
 */
export function parsePngSize(png: Buffer): { width: number; height: number } | null {
  if (png.length < 33) return null
  if (!png.subarray(0, 8).equals(PNG_SIGNATURE)) return null
  if (png.subarray(12, 16).toString('latin1') !== 'IHDR') return null
  const width = png.readUInt32BE(16)
  const height = png.readUInt32BE(20)
  if (width === 0 || height === 0) return null
  return { width, height }
}

/** 默认 spawner：spawn grim，收集 stdout/stderr，超时 SIGKILL。spawn 失败 reject（ENOENT 等）。 */
export function spawnGrim(executable = 'grim'): GrimSpawner {
  return (args, { timeoutMs }) =>
    new Promise<GrimSpawnResult>((resolve, reject) => {
      const child = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'] })
      const outChunks: Buffer[] = []
      const errChunks: Buffer[] = []
      let timedOut = false
      child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk))
      child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk))
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true
              child.kill('SIGKILL')
            }, timeoutMs)
          : null
      child.on('error', (err) => {
        if (timer !== null) clearTimeout(timer)
        reject(err) // ENOENT（grim 不存在）/ EACCES 等
      })
      child.on('close', (code) => {
        if (timer !== null) clearTimeout(timer)
        resolve({
          stdout: Buffer.concat(outChunks),
          stderr: Buffer.concat(errChunks).toString('utf8'),
          exitCode: code,
          timedOut,
        })
      })
    })
}

type Attempt =
  | { kind: 'ok'; stdout: Buffer }
  | { kind: 'nonzero'; exitCode: number; stderr: string }
  | { kind: 'timeout' }
  | { kind: 'enoent' }

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT'
}

function firstLine(stderr: string): string {
  const line = stderr.split(/\r?\n/).find((l) => l.trim().length > 0)
  return line?.trim() ?? ''
}

async function attempt(spawner: GrimSpawner, args: string[], timeoutMs: number): Promise<Attempt> {
  try {
    const result = await spawner(args, { timeoutMs })
    if (result.timedOut || result.exitCode === null) return { kind: 'timeout' }
    if (result.exitCode !== 0) return { kind: 'nonzero', exitCode: result.exitCode, stderr: result.stderr }
    return { kind: 'ok', stdout: result.stdout }
  } catch (err) {
    if (isEnoent(err)) return { kind: 'enoent' }
    throw providerError('SCREENSHOT_UNAVAILABLE', `grim capture failed: ${String(err)}`, { cause: err })
  }
}

/**
 * 捕获一个窗口区域（全局 layout/逻辑坐标，Rect{x,y,w,h}；x/y 可为负——grim 越界
 * 透明填充）。失败 → CuaProviderError('SCREENSHOT_UNAVAILABLE')。
 */
export async function captureScreenshot(bounds: Rect, opts: CaptureOptions = {}): Promise<ScreenshotCapture> {
  const timeoutMs = opts.timeoutMs ?? grimTimeoutFromEnv()
  const geometry = `${bounds.x},${bounds.y} ${bounds.w}x${bounds.h}`
  const spawner = opts.runner ?? spawnGrim(opts.executable ?? 'grim')

  // 主路径：stdout `-`（D4：带内、不落临时文件）。
  const primary = await attempt(spawner, ['-g', geometry, '-s', '1', '-t', 'png', '-'], timeoutMs)
  if (primary.kind === 'enoent') {
    throw providerError('SCREENSHOT_UNAVAILABLE', 'grim is not installed; screenshot requires grim')
  }
  if (primary.kind === 'timeout') {
    throw providerError('SCREENSHOT_UNAVAILABLE', `grim capture timed out after ${timeoutMs}ms`)
  }
  if (primary.kind === 'ok') {
    const size = parsePngSize(primary.stdout)
    if (size !== null) return { png: primary.stdout, width: size.width, height: size.height }
  }

  // 回退路径：临时文件（R1：stdout `-` 组合未实测）。
  const dir = await mkdtemp(join(tmpdir(), 'dsh-hypr-cua-grim-'))
  const file = join(dir, 'screenshot.png')
  try {
    const fb = await attempt(spawner, ['-g', geometry, '-s', '1', '-t', 'png', file], timeoutMs)
    if (fb.kind === 'ok') {
      // grim exit 0 但文件缺失/不可读 → 视同不可解码（错误契约：一律 SCREENSHOT_UNAVAILABLE）。
      let bytes: Buffer | null = null
      try {
        bytes = await readFile(file)
      } catch {
        /* 落到下方 no decodable PNG 分支 */
      }
      if (bytes !== null) {
        const size = parsePngSize(bytes)
        if (size !== null) return { png: bytes, width: size.width, height: size.height }
      }
    }
    if (fb.kind === 'enoent') {
      throw providerError('SCREENSHOT_UNAVAILABLE', 'grim is not installed; screenshot requires grim')
    }
    if (fb.kind === 'timeout') {
      throw providerError('SCREENSHOT_UNAVAILABLE', `grim capture timed out after ${timeoutMs}ms`)
    }
    if (fb.kind === 'nonzero') {
      throw providerError(
        'SCREENSHOT_UNAVAILABLE',
        `grim capture failed (exit ${fb.exitCode}): ${firstLine(fb.stderr)}`,
      )
    }
    throw providerError('SCREENSHOT_UNAVAILABLE', 'grim produced no decodable PNG')
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}
