// C1 回归（真进程，非 fixture 路径）：真 VirtualPointer 连上假 Wayland socket。
// 发 scroll 帧断言 dispatched（证明 ensure() 成功连上 socket 并完成指针操作），随后
// stdin EOF → helper 必须在 5s 内以退出码 0 退出。
//
// C1 缺陷：Wayland socket 是常驻 handle，不做 pointer.close() 则用过 pointer 后 helper
// 不退出（Host waitForClose 无超时）。修复在 exitIfDrained（main.ts）drain 后调用
// pointer.close()，让事件循环自然排空、按 exitCode=0 退出。本测试用真进程钉死该路径
// ——fixture 路径（wayland-wire.test.ts 的 close 真断 socket）只验 VirtualPointer 单元
// 行为，不经过 main.ts 的 EOF→exitIfDrained→pointer.close() 组合。
//
// 假依赖（全部进程内/临时目录，不碰真机服务）：
// - 假 Wayland 服务器（test/fixtures/fake-wayland-server.ts）通告
//   zwlr_virtual_pointer_manager_v1，autoSync 应答 wl_display.sync → VirtualPointer.ensure()
//   的握手与 scroll 的帧发送均可完成。
// - 假 hyprctl：临时目录里的 sh 脚本放 PATH 前段，匹配 client.ts spawnHyprctl 的
//   execFile('hyprctl', args) 形状，提供 clients/monitors/workspaces/activewindow/
//   cursorpos/locked/layers 七路查询的最小合法 JSON。
// - 空 XDG_RUNTIME_DIR → events.resolveSocketPath 返回 null，S2 事件流永不连接
//   （退避定时器在 EOF 时由 events.stop() 清除，events.ts）。
// - DSH_HYPR_CUA_ATSPI_DISABLE=1 → 空 AT-SPI 桥（scroll 不走 AT-SPI；避免 python3 依赖）。
// - 不设 DSH_HYPR_CUA_FIXTURE_DIR → runner=null → 真 HyprctlQuery / 真 VirtualPointer。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import readline from 'node:readline'
import { after, describe, it } from 'node:test'

import { startFakeServer } from '../fixtures/fake-wayland-server.ts'
import { MANAGER_INTERFACE } from '../../src/helper/sources/hyprland/virtual-pointer.ts'

const helperScript = fileURLToPath(new URL('../../src/helper/main.ts', import.meta.url))

const tempDirs: string[] = []
const liveProcs: Array<{ kill: () => void }> = []

after(async () => {
  for (const proc of liveProcs) proc.kill()
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true })
})

/**
 * 假 hyprctl：与 client.ts spawnHyprctl 的 execFile('hyprctl', args) 形状一致
 * （HYPRLAND_QUERY_ARGS：clients/monitors/workspaces/activewindow/locked/layers 带 -j，
 * cursorpos 不带）。数据形状对齐 reduce.ts 最小合法输入；JSON.parse 容忍尾换行，
 * parseCursorpos 自行 trim。exit 0、只写 stdout。
 */
const FAKE_HYPRLCTL = `#!/bin/sh
case "$1" in
  clients) printf '%s\\n' '[{"address":"0x500000000001","class":"firefox","initialClass":"firefox","title":"Test","at":[100,50],"size":[800,600],"workspace":{"id":1,"name":"1"},"pid":1001,"monitor":"DP-1","mapped":true,"floating":false,"fullscreen":false,"hidden":false,"xwayland":false}]' ;;
  monitors) printf '%s\\n' '[{"name":"DP-1","x":0,"y":0,"width":1920,"height":1080,"scale":1,"focused":true,"activeWorkspace":{"id":1,"name":"1"}}]' ;;
  workspaces) printf '%s\\n' '[{"id":1,"name":"1","monitor":"DP-1"}]' ;;
  activewindow) printf '%s\\n' '{"address":"0x500000000001","class":"firefox","initialClass":"firefox","title":"Test","at":[100,50],"size":[800,600],"workspace":{"id":1,"name":"1"},"pid":1001,"monitor":"DP-1","mapped":true,"floating":false,"fullscreen":false,"hidden":false,"xwayland":false}' ;;
  cursorpos) printf '%s\\n' '960, 540' ;;
  locked) printf '%s\\n' '{"locked": false}' ;;
  layers) printf '%s\\n' '{}' ;;
  *) printf '%s\\n' '{}' ;;
esac
`

interface RealProc {
  send: (frame: unknown) => void
  next: () => Promise<Record<string, unknown>>
  stderrText: () => string
  exited: Promise<number | null>
  endStdin: () => void
  kill: () => void
}

/** 真 spawn `node src/helper/main.ts`（非 fixture），readline 逐行读应答。 */
async function startRealHelper(env: Record<string, string>): Promise<RealProc> {
  const child = spawn(process.execPath, [helperScript], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  liveProcs.push(child)
  const lines: string[] = []
  const waiters: Array<() => void> = []
  let stderrText = ''
  let closed = false
  child.stdout.setEncoding('utf8')
  const rl = readline.createInterface({ input: child.stdout })
  rl.on('line', (line) => {
    lines.push(line)
    const waiter = waiters.shift()
    if (waiter !== undefined) waiter()
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    stderrText += chunk
  })
  const exited = new Promise<number | null>((resolve) => {
    child.on('close', (code) => {
      closed = true
      for (const waiter of waiters.splice(0)) waiter()
      resolve(code)
    })
  })
  const next = async (): Promise<Record<string, unknown>> => {
    for (;;) {
      const line = lines.shift()
      if (line !== undefined) return JSON.parse(line) as Record<string, unknown>
      if (closed) throw new Error('helper exited before producing a reply')
      await new Promise<void>((resolve) => waiters.push(resolve))
    }
  }
  return {
    send: (frame) => {
      child.stdin.write(`${JSON.stringify(frame)}\n`)
    },
    next,
    stderrText: () => stderrText,
    exited,
    endStdin: () => {
      child.stdin.end()
    },
    kill: () => {
      child.kill('SIGKILL')
    },
  }
}

describe('C1 真进程退出（exit-c1）', () => {
  it('scroll dispatched → 真 VirtualPointer 连假 socket → stdin EOF 后 5s 内退出码 0（C1）', async () => {
    // 1. 假 Wayland 服务器：通告 virtual pointer manager（ensure() 可 bind + get_virtual_pointer）。
    const server = await startFakeServer([{ iface: MANAGER_INTERFACE, name: 2, version: 2 }])
    // 2. 假 hyprctl（PATH 前段）+ 空 XDG_RUNTIME_DIR（S2 事件流不连接）。
    const binDir = await mkdtemp(join(tmpdir(), 'dsh-hypr-cua-bin-'))
    tempDirs.push(binDir)
    const hyprctlPath = join(binDir, 'hyprctl')
    await writeFile(hyprctlPath, FAKE_HYPRLCTL)
    await chmod(hyprctlPath, 0o755)
    const xdgDir = await mkdtemp(join(tmpdir(), 'dsh-hypr-cua-xdg-'))
    tempDirs.push(xdgDir)

    const proc = await startRealHelper({
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      XDG_RUNTIME_DIR: xdgDir,
      WAYLAND_DISPLAY: server.socketPath,
      DSH_HYPR_CUA_ATSPI_DISABLE: '1',
    })

    try {
      // 3. scroll 帧 → dispatched（证明真 VirtualPointer 连上假 socket 并完成 ensure + 指针操作）。
      proc.send({
        id: '1',
        method: 'scroll',
        params: {
          appHandle: 'hyprland',
          windowId: '0x500000000001',
          x: 10,
          y: 10,
          deltaLinesX: 0,
          deltaLinesY: 1,
        },
      })
      const reply = await proc.next()
      assert.equal(reply.id, '1')
      assert.ok(
        reply.result !== undefined && reply.result !== null,
        `expected a result frame, got ${JSON.stringify(reply)}; stderr: ${proc.stderrText()}`,
      )
      const result = reply.result as { dispatched?: boolean }
      assert.equal(
        result.dispatched,
        true,
        `scroll should be dispatched (real VirtualPointer connected the fake socket); stderr: ${proc.stderrText()}`,
      )
      assert.ok(server.connections() >= 1, 'real VirtualPointer should have connected the fake socket')

      // 4. stdin EOF → exitIfDrained：pointer.close() + exitCode=0 → 事件循环排空 → 5s 内退出。
      //    未修 C1 时 Wayland socket 常驻事件循环，helper 永不退出 → 此断言超时失败。
      proc.endStdin()
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 5000)
        timer.unref()
      })
      const code = await Promise.race([proc.exited, timeout])
      if (timer !== undefined) clearTimeout(timer)
      assert.equal(
        code,
        0,
        `helper should exit 0 within 5s after EOF (got ${String(code)}); stderr: ${proc.stderrText()}`,
      )
    } finally {
      // 先杀 helper（释放 socket 连接，防 server.close() 挂在活连接上），再关假服务器。
      proc.kill()
      await Promise.race([proc.exited, new Promise((resolve) => setTimeout(resolve, 250))])
      await server.stop()
    }
  })
})