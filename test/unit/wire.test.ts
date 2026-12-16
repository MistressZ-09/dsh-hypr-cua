// M1.5 Tier B：helper stdio JSONL 线测试（spec §6.2）——真 spawn `node src/helper/main.ts`，
// fixture 文件注入（DSH_HYPR_CUA_FIXTURE_DIR），不依赖 Hyprland/真机服务。
// 契约：请求 {id,method,params} → 每行一个 JSON 应答 {id,result}|{id,error:{code,message}}；
// cancel 帧不中断在飞请求；stdin EOF 且 drain 完 → 退出码 0；无 banner/多余帧。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import readline from 'node:readline'
import { after, describe, it } from 'node:test'

import { StateResult, WindowsResult } from '@deepseek-ai/dsh-cua/protocol'

const helperScript = fileURLToPath(new URL('../../src/helper/main.ts', import.meta.url))

interface HelperProc {
  send: (frame: unknown) => void
  sendRaw: (line: string) => void
  next: () => Promise<Record<string, unknown>>
  stderr: () => string
  exited: Promise<number | null>
  stop: () => Promise<void>
}

const tempDirs: string[] = []
const liveProcs: Array<{ kill: () => void }> = []

after(async () => {
  for (const proc of liveProcs) proc.kill()
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true })
})

/** 写全套 fixture（形状 = RawClient/RawMonitor/RawWorkspace/RawLocked；monitor 为数字索引）。 */
async function writeFixture(dir: string): Promise<void> {
  const clients = [
    {
      address: '0x500000000001',
      class: 'firefox',
      title: 'Mozilla Firefox',
      at: [100, 50],
      size: [800, 600],
      workspace: { id: 1, name: '1' },
      monitor: 0,
      floating: false,
      fullscreen: false,
      hidden: false,
      mapped: true,
      pid: 1001,
      xwayland: false,
    },
    {
      address: '0x500000000002',
      class: 'kitty',
      title: 'Terminal',
      at: [200, 100],
      size: [640, 480],
      workspace: { id: 1, name: '1' },
      monitor: 0,
      floating: true,
      fullscreen: false,
      hidden: true,
      mapped: false,
      pid: 1002,
      xwayland: false,
    },
    {
      address: '0x500000000003',
      class: 'alacritty',
      title: 'Second screen',
      at: [2000, 100],
      size: [1024, 600],
      workspace: { id: 2, name: '2' },
      monitor: 1,
      floating: false,
      fullscreen: false,
      hidden: false,
      mapped: true,
      pid: 1003,
      xwayland: false,
    },
  ]
  const monitors = [
    {
      name: 'DP-1',
      x: 0,
      y: 0,
      width: 1920,
      height: 1080,
      scale: 1,
      focused: true,
      activeWorkspace: { id: 1, name: '1' },
    },
    {
      name: 'HDMI-A-1',
      x: 1920,
      y: 0,
      width: 1280,
      height: 720,
      scale: 1,
      focused: false,
      activeWorkspace: { id: 2, name: '2' },
    },
  ]
  const workspaces = [
    { id: 1, name: '1', monitor: 'DP-1' },
    { id: 2, name: '2', monitor: 'HDMI-A-1' },
  ]
  await writeFile(join(dir, 'clients.json'), JSON.stringify(clients))
  await writeFile(join(dir, 'monitors.json'), JSON.stringify(monitors))
  await writeFile(join(dir, 'workspaces.json'), JSON.stringify(workspaces))
  await writeFile(join(dir, 'activewindow.json'), JSON.stringify(clients[0]))
  // RawLocked 形状（{"locked":true}）：client.ts:169-176 只认 boolean 字段，
  // 裸文本 'true' 会被判 null（spec §9 smoke 用 printf 'true' 是错的，此处修正）。
  await writeFile(join(dir, 'locked.json'), JSON.stringify({ locked: true }))
  await writeFile(join(dir, 'layers.json'), JSON.stringify({}))
  await writeFile(join(dir, 'cursorpos.txt'), '960, 540')
}

async function startHelper(extraEnv: Record<string, string> = {}): Promise<HelperProc> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-hypr-cua-wire-'))
  tempDirs.push(dir)
  await writeFixture(dir)
  return startHelperIn(dir, extraEnv)
}

async function startHelperIn(dir: string, extraEnv: Record<string, string> = {}): Promise<HelperProc> {
  const child = spawn(process.execPath, [helperScript], {
    env: { ...process.env, DSH_HYPR_CUA_FIXTURE_DIR: dir, ...extraEnv },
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
    sendRaw: (line) => {
      child.stdin.write(`${line}\n`)
    },
    next,
    stderr: () => stderrText,
    exited,
    stop: async () => {
      child.stdin.end()
      const timer = setTimeout(() => child.kill('SIGKILL'), 2000)
      timer.unref()
      await exited
      clearTimeout(timer)
    },
  }
}

describe('helper wire（spec §6.2）', () => {
  it('getCapabilities：sessionLocked=true（RawLocked fixture）+ permissions 布尔', async () => {
    const proc = await startHelper()
    try {
      proc.send({ id: '1', method: 'getCapabilities', params: {} })
      const reply = await proc.next()
      assert.equal(reply.id, '1')
      const result = reply.result as Record<string, unknown>
      assert.equal(result.sessionLocked, true)
      const permissions = result.permissions as Record<string, unknown>
      assert.equal(typeof permissions.accessibility, 'boolean')
      assert.equal(typeof permissions.screenRecording, 'boolean')
    } finally {
      await proc.stop()
    }
  })

  it('listWindows：3 行过 WindowsResult.parse；数字索引 monitor 不影响行形状', async () => {
    const proc = await startHelper()
    try {
      proc.send({ id: '2', method: 'listWindows', params: { appHandle: 'class:firefox' } })
      const reply = await proc.next()
      assert.equal(reply.id, '2')
      const rows = WindowsResult.parse(reply.result)
      assert.equal(rows.length, 3)
      assert.equal(rows[0]?.windowId, '0x500000000001')
      assert.equal(rows[1]?.isOnScreen, false)
    } finally {
      await proc.stop()
    }
  })

  it('getState app 级两次：app:hyprland:1 → :2，均过 StateResult.parse', async () => {
    const proc = await startHelper()
    try {
      proc.send({ id: '3', method: 'getState', params: { appHandle: 'hyprland' } })
      const first = await proc.next()
      proc.send({ id: '4', method: 'getState', params: { appHandle: 'hyprland' } })
      const second = await proc.next()
      const r1 = first.result as Record<string, unknown>
      const r2 = second.result as Record<string, unknown>
      assert.equal(r1.snapshotId, 'app:hyprland:1')
      assert.equal(r2.snapshotId, 'app:hyprland:2')
      StateResult.parse(r1)
      StateResult.parse(r2)
    } finally {
      await proc.stop()
    }
  })

  it('getState 窗口级：windowId 精确回显 + 树含地址', async () => {
    const proc = await startHelper()
    try {
      proc.send({
        id: '5',
        method: 'getState',
        params: { appHandle: 'hyprland', windowId: '0x500000000001' },
      })
      const reply = await proc.next()
      const result = reply.result as Record<string, unknown>
      assert.equal(result.appHandle, 'hyprland')
      assert.equal(result.windowId, '0x500000000001')
      assert.ok(String(result.tree).includes('0x500000000001'))
      StateResult.parse(result)
    } finally {
      await proc.stop()
    }
  })

  it('getState 未知 windowId → WINDOW_UNRESOLVED；helper 仍存活', async () => {
    const proc = await startHelper()
    try {
      proc.send({
        id: '6',
        method: 'getState',
        params: { appHandle: 'hyprland', windowId: '0xdeadbeef' },
      })
      const reply = await proc.next()
      const error = reply.error as { code: string; message: string }
      assert.equal(error.code, 'WINDOW_UNRESOLVED')
      // 错误后账本未推进（begin 在校验之后）且进程存活：后续请求正常应答。
      proc.send({ id: '7', method: 'listWindows', params: { appHandle: 'class:firefox' } })
      const alive = await proc.next()
      assert.equal(alive.id, '7')
      assert.equal(WindowsResult.parse(alive.result).length, 3)
    } finally {
      await proc.stop()
    }
  })

  it('未实现方法 → NATIVE_METHOD_NOT_FOUND；helper 仍存活', async () => {
    const proc = await startHelper()
    try {
      // M5：25 method 全实现（requestPermission/openPermissionSettings 为 no-op 实现，
      // getHeldInputs/releaseHeldInputs 供 Host native-only 通道调用）——用协议外的
      // 未知 method 名作代表。
      proc.send({ id: '8', method: 'unknownMethod', params: {} })
      const reply = await proc.next()
      assert.equal((reply.error as { code: string }).code, 'NATIVE_METHOD_NOT_FOUND')
      proc.send({ id: '9', method: 'getCapabilities', params: {} })
      const alive = await proc.next()
      assert.equal(alive.id, '9')
    } finally {
      await proc.stop()
    }
  })

  it('不可解析行被忽略；后续请求正常应答', async () => {
    const proc = await startHelper()
    try {
      proc.send({ id: '10', method: 'listWindows', params: { appHandle: 'class:firefox' } })
      const first = await proc.next()
      assert.equal(first.id, '10')
      proc.sendRaw('not json at all')
      proc.send({ id: '11', method: 'listWindows', params: { appHandle: 'class:firefox' } })
      const second = await proc.next()
      assert.equal(second.id, '11')
    } finally {
      await proc.stop()
    }
  })

  it('cancel 帧不中断在飞请求：应答照常送达（<3s，graceMs 内）', async () => {
    // 每命令 500ms 延迟（7 命令 / 4 并发 ≈ 2 波 ≈ 1s）；Host 视角 graceMs=3000。
    const proc = await startHelper({ DSH_HYPR_CUA_FIXTURE_DELAY_MS: '500' })
    try {
      const started = Date.now()
      proc.send({ id: '12', method: 'listWindows', params: { appHandle: 'class:firefox' } })
      proc.send({ type: 'cancel', id: '12' })
      const reply = await proc.next()
      assert.equal(reply.id, '12')
      assert.equal(WindowsResult.parse(reply.result).length, 3)
      assert.ok(Date.now() - started < 3000, 'reply must arrive within host graceMs')
    } finally {
      await proc.stop()
    }
  })

  it('stdin EOF 且 drain 完 → 退出码 0', async () => {
    const proc = await startHelper()
    proc.send({ id: '13', method: 'listWindows', params: { appHandle: 'class:firefox' } })
    await proc.next()
    await proc.stop()
    assert.equal(await proc.exited, 0)
  })

  it('pointer 输入后 stdin EOF → 退出码 0 且指针通道已关闭（C1）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-hypr-cua-pointer-'))
    tempDirs.push(dir)
    await writeFixture(dir)
    await writeFile(join(dir, 'locked.json'), JSON.stringify({ locked: false })) // writeFixture 默认 locked:true，不覆写会 SESSION_LOCKED
    const proc = await startHelperIn(dir)
    proc.send({ id: '17', method: 'mouseMove', params: { appHandle: 'hyprland', windowId: '0x500000000001', x: 10, y: 10 } })
    await proc.next()
    await proc.stop()
    assert.equal(await proc.exited, 0)
    const raw = (await readFile(join(dir, 'pointer-log.jsonl'), 'utf8')).trim()
    const calls = raw.split('\n').filter((l) => l !== '').map((l) => (JSON.parse(l) as { call: string }).call)
    assert.ok(calls.includes('ensure'), 'mouseMove 应经指针通道')
    assert.equal(calls.at(-1), 'close', '退出路径必须关闭指针通道')
  })

  it('帧纪律：一次应答后队列保持空（无 banner/多余帧）200ms', async () => {
    const proc = await startHelper()
    try {
      proc.send({ id: '14', method: 'listWindows', params: { appHandle: 'class:firefox' } })
      await proc.next()
      await new Promise((resolve) => setTimeout(resolve, 200))
      proc.send({ id: '15', method: 'listWindows', params: { appHandle: 'class:firefox' } })
      const reply = await proc.next()
      assert.equal(reply.id, '15')
    } finally {
      await proc.stop()
    }
  })

  it('fixture 缺失 → HYPRCTL_UNAVAILABLE 错误帧（不崩溃）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-hypr-cua-empty-'))
    tempDirs.push(dir)
    const proc = await startHelperIn(dir)
    try {
      proc.send({ id: '16', method: 'getState', params: { appHandle: 'hyprland' } })
      const reply = await proc.next()
      assert.equal((reply.error as { code: string }).code, 'HYPRCTL_UNAVAILABLE')
    } finally {
      await proc.stop()
    }
  })
})

describe('helper 启动失败路径', () => {
  it('入口脚本不存在 → 非零退出码 + stderr 诊断', async () => {
    const child = spawn(process.execPath, [join(tmpdir(), 'definitely-missing-helper-main.ts')], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    liveProcs.push(child)
    let stderrText = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderrText += chunk
    })
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve))
    assert.notEqual(code, 0)
    assert.ok(stderrText.length > 0)
  })
})
