// M5 live 测试（真机 Hyprland 会话 · 截图链路 + 核心 E2E）：
// 1. 只读 grim 探测：focused monitor 区域 captureScreenshot（`grim -g ... -s 1 -t png -`），
//    锁屏中也执行（只读，不改桌面；记录锁屏下 grim 行为——m5-spec §8.4「锁屏（记录 grim 行为）」）。
// 2. 核心 E2E（m5-spec §8.4 / roadmap.md:101-109 出口）：自建 zenity 窗口上
//    getState → screenshot → absolute click → typeText → screenshot 往返核对。
//    写操作（click/typeText）只对自建 zenity 窗口；跑后 best-effort 还原焦点/工作区。
//
// 门控（照 m4-live.test.ts:34-36,190-198）：HAS_SESSION + DSH_HYPR_CUA_M5_LIVE=1 opt-in。
// 锁屏门控：E2E 在会话锁定（hyprctl locked=true）时跳过（注入类行为锁屏下未验证，
// 委派约束禁止解锁）；只读 grim 探测不跳过。
//
// 未跑项说明：m5-spec §8.4 的完整 E2E 矩阵（GTK 读写/浏览器语义/Electron/Qt/无 a11y/
// HiDPI fractional scale/裁剪遮挡/special workspace/剪贴板/键盘/大窗口）本轮会话锁屏
// 且无 DSH 起停批准，未执行——记录于 docs/verification/M5.md 与 roadmap.md。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { describe, it } from 'node:test'
import type { TestContext } from 'node:test'

import { HyprctlQuery } from '../../src/helper/sources/hyprland/client.ts'
import { DesktopStateStore } from '../../src/helper/core/state.ts'
import { HyprctlLua, focusWindowExpr, focusWorkspaceExpr } from '../../src/helper/sources/hyprland/lua.ts'
import { VirtualPointer } from '../../src/helper/sources/hyprland/virtual-pointer.ts'
import { Clipboard } from '../../src/helper/input/clipboard.ts'
import { HeldRegistry } from '../../src/helper/input/held.ts'
import { InputController } from '../../src/helper/input/input.ts'
import { SnapshotLedger } from '../../src/helper/core/snapshot.ts'
import { AppRegistry } from '../../src/helper/sources/desktop.ts'
import { captureScreenshot, parsePngSize } from '../../src/helper/sources/grim.ts'
import { dispatch } from '../../src/helper/dispatch.ts'
import type { HelperContext, WireReply } from '../../src/helper/dispatch.ts'
import { createAtspiBridge } from '../../src/helper/atspi/client.ts'
import type { WindowInfo } from '../../src/helper/core/types.ts'

const HAS_SESSION =
  process.env.HYPRLAND_INSTANCE_SIGNATURE !== undefined && process.env.WAYLAND_DISPLAY !== undefined
const OPT_IN = process.env.DSH_HYPR_CUA_M5_LIVE === '1'

const APP_HANDLE = 'dsh-hypr-cua-m5-live'

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

let seq = 0
function call(context: HelperContext, method: string, params: Record<string, unknown>): Promise<WireReply> {
  return dispatch({ id: `m5-live-${++seq}`, method, params }, context)
}
function okResult(reply: WireReply): Record<string, unknown> {
  assert.ok('result' in reply, `expected result, got error: ${JSON.stringify('error' in reply ? reply.error : reply)}`)
  return (reply as { result: Record<string, unknown> }).result
}

function buildContext(): {
  context: HelperContext
  pointer: VirtualPointer
  lua: HyprctlLua
  store: DesktopStateStore
  query: HyprctlQuery
} {
  const query = new HyprctlQuery({})
  const store = new DesktopStateStore(query)
  const lua = new HyprctlLua({})
  const clipboard = new Clipboard({})
  const pointer = new VirtualPointer({})
  const held = new HeldRegistry()
  const context: HelperContext = {
    query,
    store,
    ledger: new SnapshotLedger(),
    input: new InputController({ query, store, lua, clipboard, pointer, held, wtypeEnabled: false }),
    atspi: createAtspiBridge({}),
    occlusionMode: 'report',
    apps: new AppRegistry(query),
    lua,
    // 真 grim（生产同路径；R1 回退在 grim.ts 内）。
    screenshot: async (bounds) => captureScreenshot(bounds),
  }
  return { context, pointer, lua, store, query }
}

async function launchZenity(
  store: DesktopStateStore,
  title: string,
): Promise<{ win: WindowInfo; proc: ReturnType<typeof spawn> }> {
  const proc = spawn(
    'zenity',
    ['--entry', `--title=${title}`, '--text=M5 screenshot/E2E live test (safe to close)', '--width=640', '--height=240'],
    { detached: true, stdio: 'ignore' },
  )
  const spawnError: { value: Error | null } = { value: null }
  proc.on('error', (err) => {
    spawnError.value = err
  })
  proc.unref()
  try {
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      if (spawnError.value !== null) throw new Error(`zenity 启动失败: ${spawnError.value.message}`)
      const state = await store.refresh()
      const win = state.windows.find((w) => w.title === title)
      if (win !== undefined) return { win, proc }
      await sleep(300)
    }
    throw new Error('zenity 窗口 15s 内未出现')
  } catch (err) {
    try {
      proc.kill('SIGKILL')
    } catch {
      /* 已退出 */
    }
    throw err
  }
}

async function cleanupZenity(
  store: DesktopStateStore,
  lua: HyprctlLua,
  title: string,
  proc: ReturnType<typeof spawn>,
  origActive: string | null,
  origWsId: number | null,
): Promise<void> {
  try {
    proc.kill('SIGTERM')
  } catch {
    /* 已退出 */
  }
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    if (!(await store.refresh()).windows.some((w) => w.title === title)) break
    await sleep(300)
  }
  if ((await store.refresh()).windows.some((w) => w.title === title)) {
    try {
      proc.kill('SIGKILL')
    } catch {
      /* 已退出 */
    }
  }
  try {
    if (origActive !== null && origActive !== '') {
      await lua.dispatchLua(focusWindowExpr(origActive))
    } else if (origWsId !== null) {
      await lua.dispatchLua(focusWorkspaceExpr(String(origWsId)))
    }
  } catch {
    /* best-effort */
  }
}

describe(
  'M5 live（真机会话 · 截图 + 核心 E2E）',
  {
    skip: !HAS_SESSION
      ? 'HYPRLAND_INSTANCE_SIGNATURE / WAYLAND_DISPLAY 未设置（非 Hyprland 会话）'
      : !OPT_IN
        ? 'M5 截图/E2E live 验证需显式允许：DSH_HYPR_CUA_M5_LIVE=1'
        : false,
  },
  () => {
    it(
      '只读 grim 探测：focused monitor 区域出可解码 PNG（锁屏中也跑，记录行为）',
      { timeout: 60_000 },
      async (t: TestContext) => {
        const { query, store } = buildContext()
        const locked = await query.locked()
        t.diagnostic(`hyprctl locked=${String(locked)}`)
        const state = await store.refresh()
        const monitor = state.monitors.find((m) => m.focused) ?? state.monitors[0]
        assert.ok(monitor !== undefined, '状态无 monitor')
        const capture = await captureScreenshot({ x: monitor.x, y: monitor.y, w: monitor.width, h: monitor.height })
        const size = parsePngSize(capture.png)
        assert.ok(size !== null, 'grim 产出非可解码 PNG')
        assert.equal(size.width, capture.width)
        assert.equal(size.height, capture.height)
        // `-s 1` 输出逻辑像素：应与 monitor 逻辑尺寸一致（scale 不参与）。
        assert.equal(capture.width, monitor.width, `IHDR 宽 ${capture.width} ≠ monitor 逻辑宽 ${monitor.width}`)
        assert.equal(capture.height, monitor.height)
        t.diagnostic(`grim 探测 OK：${capture.width}x${capture.height}（locked=${String(locked)}，${capture.png.length} bytes）`)
      },
    )

    it(
      '核心 E2E：getState → screenshot → absolute click → typeText → screenshot 往返（自建 zenity）',
      { timeout: 180_000 },
      async (t: TestContext) => {
        const title = 'dsh-hypr-cua M5 Live E2E'
        const { context, pointer, lua, store, query } = buildContext()
        try {
          const locked = await query.locked()
          if (locked === true) {
            t.skip('会话锁屏中（hyprctl locked=true）：click/typeText 注入类行为锁屏下未验证；解锁后以 DSH_HYPR_CUA_M5_LIVE=1 重跑')
            return
          }
          const baseline = await store.refresh()
          const origActive = baseline.activeWindow
          const origActiveWin = origActive !== null ? (baseline.windows.find((w) => w.address === origActive) ?? null) : null
          const origWsId =
            origActiveWin !== null ? origActiveWin.workspaceId : (baseline.monitors.find((m) => m.focused)?.activeWorkspaceId ?? null)

          const { win, proc } = await launchZenity(store, title)
          const windowId = win.address
          t.diagnostic(`zenity window: address=${windowId} bounds=${JSON.stringify(win.bounds)}`)
          try {
            // ---- 1. getState ----
            const state1 = okResult(await call(context, 'getState', { appHandle: APP_HANDLE, windowId }))
            const tree = state1.tree as string
            assert.ok(typeof tree === 'string' && tree.length > 0, 'getState tree 应非空')
            t.diagnostic(`getState snapshotId=${String(state1.snapshotId)} tree 行数=${tree.split('\n').length}`)

            // ---- 2. screenshot（窗口区域）----
            const shot1 = okResult(await call(context, 'screenshot', { appHandle: APP_HANDLE, windowId }))
            assert.equal(shot1.mimeType, 'image/png')
            assert.equal(shot1.coordinateSpace, 'window-points')
            const data1 = shot1.data as string
            assert.equal(Buffer.from(data1, 'base64').toString('base64'), data1, 'base64 应规范')
            const png1 = Buffer.from(data1, 'base64')
            const size1 = parsePngSize(png1)
            assert.ok(size1 !== null, 'screenshot 产出非可解码 PNG')
            assert.equal(size1.width, shot1.pixelWidth, 'IHDR 宽应与 pixelWidth 一致（Host index.ts:436-442 核对）')
            assert.equal(size1.height, shot1.pixelHeight)
            const bounds1 = shot1.bounds as { x: number; y: number; width: number; height: number }
            assert.equal(bounds1.width, win.bounds.w)
            assert.equal(bounds1.height, win.bounds.h)
            t.diagnostic(`screenshot#1 ${String(shot1.pixelWidth)}x${String(shot1.pixelHeight)} bounds=${JSON.stringify(bounds1)}`)

            // ---- 3. absolute click（窗口中心；-s 1 → 截图像素=逻辑像素，直接坐标点击）----
            const cx = bounds1.x + Math.floor(bounds1.width / 2)
            const cy = bounds1.y + Math.floor(bounds1.height / 2)
            const clickResult = okResult(await call(context, 'click', { appHandle: APP_HANDLE, windowId, x: cx, y: cy }))
            assert.equal(clickResult.dispatched, true, `click 应 dispatched，实际 ${JSON.stringify(clickResult)}`)
            t.diagnostic(`click(${cx},${cy}) → ${JSON.stringify(clickResult)}`)

            // ---- 4. typeText ----
            const textResult = okResult(await call(context, 'typeText', { appHandle: APP_HANDLE, windowId, text: 'M5-LIVE-OK' }))
            assert.equal(textResult.dispatched, true, `typeText 应 dispatched，实际 ${JSON.stringify(textResult)}`)
            t.diagnostic(`typeText(M5-LIVE-OK) → ${JSON.stringify(textResult)}`)

            // ---- 5. screenshot 往返核对（再取一图，合法 PNG；窗口内容可能已变）----
            const shot2 = okResult(await call(context, 'screenshot', { appHandle: APP_HANDLE, windowId }))
            const png2 = Buffer.from(shot2.data as string, 'base64')
            const size2 = parsePngSize(png2)
            assert.ok(size2 !== null, '往返 screenshot 产出非可解码 PNG')
            assert.equal(size2.width, shot2.pixelWidth)
            assert.equal(size2.height, shot2.pixelHeight)
            t.diagnostic(`screenshot#2 ${String(shot2.pixelWidth)}x${String(shot2.pixelHeight)} OK（往返命中）`)
          } finally {
            await cleanupZenity(store, lua, title, proc, origActive, origWsId)
            pointer.close()
            await context.atspi.shutdown()
          }
        } catch (err) {
          pointer.close()
          await context.atspi.shutdown()
          throw err
        }
      },
    )
  },
)