// 剪贴板通道：wl-copy / wl-paste（五步粘贴 + 非 ASCII typeText）。
// 进程管理移植旧项目 lib/hypr/text.js runProcess/writeClipboard/readClipboard + waylandEnv。
// 只支持文本（text/plain；paste format=html 时 text/html）；图片/文件列表 → 保存步骤
// 非零退出 → 调用方按 PASTE_NOT_CONSUMED 中止。
import { spawn } from 'node:child_process'
import { providerError } from '../core/errors.ts'

/** 剪贴板写死的超时预算（write 固定 5000ms；read 由调用方传 pasteReadTimeoutMs）。 */
export const CLIPBOARD_WRITE_TIMEOUT_MS = 5000

/** wl-copy fork 后合成器发布选区的静置（旧项目 writeClipboard 注释：立即 wl-paste 会读到旧内容）。 */
export const CLIPBOARD_PUBLISH_SETTLE_MS = 120

export interface ProcessResult {
  ok: boolean
  code: number | null
  stdout: string
  stderr: string
}

/** 可注入的进程执行形状（真 spawn / 测试假件共同实现）。 */
export type ProcessExec = (
  cmd: string,
  args: string[],
  opts: { input?: string; env?: NodeJS.ProcessEnv; timeoutMs: number; daemonize?: boolean },
) => Promise<ProcessResult>

/** wl-clipboard 子进程环境：删 HYPRLAND_INSTANCE_SIGNATURE（旧项目 waylandEnv；
 *  wl-copy 不需要 Hyprland 实例签名，留着反而可能让 wl-copy 走 Hyprland 插件路径产生差异）。 */
export function clipboardEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out = { ...env }
  delete out.HYPRLAND_INSTANCE_SIGNATURE
  return out
}

/** 真进程执行：spawn + stdin 写入 + 超时 SIGKILL。 */
export const spawnProcess: ProcessExec = (cmd, args, opts) => {
  return new Promise<ProcessResult>((resolve, reject) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(cmd, args, {
        env: opts.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (err: unknown) {
      reject(err instanceof Error ? err : new Error(String(err)))
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (result: ProcessResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* 已退出 */
      }
      finish({ ok: false, code: null, stdout, stderr: stderr || 'timeout' })
    }, opts.timeoutMs)
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', (err: Error) => {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        finish({ ok: false, code: null, stdout, stderr: `${cmd} not found` })
        return
      }
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    child.on('exit', (code) => {
      // wl-copy 会 fork 一个常驻守护进程继续持有剪贴板选区，该 daemon 继承了 stderr 管道，
      // 'close'（等待 stdio 全部关闭）可能永远不触发 → 5s 超时误报失败，且残留的管道句柄
      // 会让 helper 事件循环无法退出（live 实测 worker 挂 442s）。对 daemonize 的命令在父进程
      // exit 时立即结算，并主动 destroy 管道句柄释放 daemon 占用的写端引用。
      // wl-paste 不 fork、需要完整 stdout，仍走 'close'（daemonize 未设）。
      if (!opts.daemonize) return
      child.stdout?.destroy()
      child.stderr?.destroy()
      finish({ ok: code === 0, code, stdout, stderr })
    })
    child.on('close', (code) => {
      finish({ ok: code === 0, code, stdout, stderr })
    })
    if (opts.input !== undefined) {
      child.stdin?.on('error', () => {
        /* EPIPE：子进程提前退出，close 事件会处理 */
      })
      child.stdin?.end(opts.input, 'utf8')
    } else {
      child.stdin?.end()
    }
  })
}

/**
 * 剪贴板读写。saveText/readBack 同形（wl-paste --no-newline --type text/plain）：
 * 退出码 ≠0 → null（调用方按步骤区分：paste 保存步骤 → PASTE_NOT_CONSUMED 中止；
 * 第 5 步回读失败 → 不恢复、照常返回 dispatched）。
 * readText/readBack 可选 mime（缺省 'text/plain'）：paste format=html 注入的是
 * text/html flavor，回读必须带 --type text/html，否则读不到注入内容、恢复门永不通过。
 * writeText：wl-copy [--type mime] stdin；失败 → INPUT_UNAVAILABLE（剪贴板可能已部分写入，
 * message 注明）；成功后 CLIPBOARD_PUBLISH_SETTLE_MS 静置。
 */
export class Clipboard {
  readonly #exec: ProcessExec
  readonly #env: NodeJS.ProcessEnv

  constructor(options?: { exec?: ProcessExec; env?: NodeJS.ProcessEnv }) {
    this.#exec = options?.exec ?? spawnProcess
    this.#env = options?.env ?? clipboardEnv()
  }

  /** 读当前剪贴板内容；无该类型数据/非零退出 → null。mime 缺省 'text/plain'。 */
  async readText(timeoutMs: number, mime = 'text/plain'): Promise<string | null> {
    const result = await this.#exec('wl-paste', ['--no-newline', '--type', mime], {
      env: this.#env,
      timeoutMs,
    })
    if (!result.ok) return null
    return result.stdout
  }

  /** paste 第 1 步「保存现场」；语义同 readText。 */
  async saveText(timeoutMs: number): Promise<string | null> {
    return this.readText(timeoutMs)
  }

  /** 第 5 步「回读」；语义同 readText（mime 透传：回读注入时的 flavor）。 */
  async readBack(timeoutMs: number, mime = 'text/plain'): Promise<string | null> {
    return this.readText(timeoutMs, mime)
  }

  /** 写入文本剪贴板（stdin）；失败 → INPUT_UNAVAILABLE。 */
  async writeText(text: string, mime?: string): Promise<void> {
    const args = mime !== undefined && mime !== 'text/plain' ? ['--type', mime] : []
    const result = await this.#exec('wl-copy', args, {
      input: text,
      env: this.#env,
      timeoutMs: CLIPBOARD_WRITE_TIMEOUT_MS,
      daemonize: true,
    })
    if (!result.ok) {
      const detail = result.stderr.trim() !== '' ? result.stderr.trim() : `exit ${String(result.code)}`
      throw providerError(
        'INPUT_UNAVAILABLE',
        'wl-copy failed (clipboard may be partially written): ' + detail,
      )
    }
    // wl-copy fork 后合成器需要一点时间发布选区，否则立即 wl-paste 读到旧内容。
    await new Promise((resolve) => setTimeout(resolve, CLIPBOARD_PUBLISH_SETTLE_MS))
  }
}
