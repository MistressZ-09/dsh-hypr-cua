// M4 live 测试（真机 Hyprland 会话 · AT-SPI 语义 E2E）：
// 经 dispatch → createAtspiBridge（真 python3 bridge.py 子进程）验证 elementId 语义链路：
//   getState 窗口级真树（含 `[<snapshotId>#<n>]` elementId）→ listActions 非空 →
//   setValue（zenity --entry 的 EditableText）+ 读回树 value 变化 →
//   performAction（AT-SPI doAction，非物理指针）点 Cancel → 窗口消失。
// 另覆盖 STALE_SNAPSHOT（账本标脏后旧 elementId）与回退用例（空桥 → hasUnreadableElements）。
//
// 双重门控（照 m3-live.test.ts:27-50）：真机会话（HIS + WAYLAND_DISPLAY）且显式
// DSH_HYPR_CUA_M4_LIVE=1 才跑。写操作（setValue/performAction）只对自建的临时 zenity 窗口；
// 读树只读。performAction 走 AT-SPI doAction（D-Bus），不移动真实光标、不注入合成输入，
// 故无需光标还原；zenity 启动/关闭可能改变焦点，跑后 best-effort 还原焦点/工作区。
//
// 锁屏门控：会话锁定时跳过（hyprctl locked=true）。AT-SPI doAction 在锁屏下对 zenity 的
// 行为未验证（委派约束禁止解锁），故锁屏 → skip 并在报告说明，不 fail。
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
import { dispatch } from '../../src/helper/dispatch.ts'
import type { HelperContext, WireReply } from '../../src/helper/dispatch.ts'
import { createAtspiBridge, createDisabledBridge } from '../../src/helper/atspi/client.ts'
import type { WindowInfo } from '../../src/helper/core/types.ts'

const HAS_SESSION =
  process.env.HYPRLAND_INSTANCE_SIGNATURE !== undefined && process.env.WAYLAND_DISPLAY !== undefined
const OPT_IN = process.env.DSH_HYPR_CUA_M4_LIVE === '1'

const APP_HANDLE = 'dsh-hypr-cua-m4-live'
const NEW_VALUE = 'M4-SETVALUE-OK-7391'

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** 解析真树中的可目标元素行 `[<snapshotId>#<n>] <role> "<name>"`（details=false 形态）。 */
interface ParsedElement {
  elementId: string
  role: string
  name: string
}
function parseTargetableElements(tree: string): ParsedElement[] {
  const out: ParsedElement[] = []
  for (const line of tree.split('\n')) {
    const m = line.match(/\[([^\]]*#\d+)\]\s+(.*)$/)
    if (m === null) continue
    const elementId = m[1] as string
    const rest = m[2] as string
    const q = rest.indexOf('"')
    if (q < 0) {
      out.push({ elementId, role: rest.trim(), name: '' })
      continue
    }
    const role = rest.slice(0, q).trim()
    let name = rest.slice(q + 1)
    if (name.endsWith('"')) name = name.slice(0, -1)
    out.push({ elementId, role, name })
  }
  return out
}

/** dispatch 调用封装：自增 id，返回 WireReply（dispatch 永不 reject，错误即错误帧）。 */
let seq = 0
function call(context: HelperContext, method: string, params: Record<string, unknown>): Promise<WireReply> {
  return dispatch({ id: `m4-live-${++seq}`, method, params }, context)
}
function okResult(reply: WireReply): Record<string, unknown> {
  assert.ok('result' in reply, `expected result, got error: ${JSON.stringify('error' in reply ? reply.error : reply)}`)
  return (reply as { result: Record<string, unknown> }).result
}
function okError(reply: WireReply): { code: string; message: string } {
  assert.ok('error' in reply, `expected error, got result: ${JSON.stringify('result' in reply ? reply.result : reply)}`)
  return (reply as { error: { code: string; message: string } }).error
}

/** 构造完整 HelperContext（atspi 由调用方注入：真桥 or 空桥）。 */
function buildContext(atspi: HelperContext['atspi']): {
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
  const ledger = new SnapshotLedger()
  const context: HelperContext = {
    query,
    store,
    ledger,
    input: new InputController({ query, store, lua, clipboard, pointer, held, wtypeEnabled: false }),
    atspi,
    occlusionMode: 'report',
    // M5：HelperContext 新增 apps/lua/screenshot。本文件只测 AT-SPI 语义链，不触达三者
    // ——空目录 registry + 真 lua 实例 + 抛错 stub 即可。
    apps: new AppRegistry(query, { dirs: [] }),
    lua,
    screenshot: async () => {
      throw new Error('screenshot is not used in this test')
    },
  }
  return { context, pointer, lua, store, query }
}

/** 起自建 zenity --entry 窗口（只操作它），等其出现在 store（最多 15s）。返回 WindowInfo + 进程句柄。 */
async function launchZenity(
  store: DesktopStateStore,
  title: string,
): Promise<{ win: WindowInfo; proc: ReturnType<typeof spawn> }> {
  const proc = spawn(
    'zenity',
    ['--entry', `--title=${title}`, '--text=M4 AT-SPI live test (safe to close)', '--width=480', '--height=200'],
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
    const titles = (await store.refresh()).windows.map((w) => w.title)
    throw new Error(`zenity 窗口 15s 内未出现；当前窗口标题: ${JSON.stringify(titles)}`)
  } catch (err) {
    // 启动/等待失败 → 不留孤儿 zenity 窗口。
    try {
      proc.kill('SIGKILL')
    } catch {
      /* 已退出 */
    }
    throw err
  }
}

/** 关闭 zenity（SIGTERM→等窗口消失→SIGKILL），best-effort 还原焦点/工作区。 */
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
  'M4 live（真机会话 · AT-SPI 语义 E2E）',
  {
    skip: !HAS_SESSION
      ? 'HYPRLAND_INSTANCE_SIGNATURE / WAYLAND_DISPLAY 未设置（非 Hyprland 会话）'
      : !OPT_IN
        ? 'AT-SPI 语义 live 验证需显式允许：DSH_HYPR_CUA_M4_LIVE=1'
        : false,
  },
  () => {
    it(
      'E2E：getState 真树 elementId → listActions → setValue 读回 → performAction 关窗',
      { timeout: 120_000 },
      async (t: TestContext) => {
        const title = 'dsh-hypr-cua M4 Live E2E'
        const { context, pointer, lua, store, query } = buildContext(createAtspiBridge({ onLog: (l) => t.diagnostic(`[bridge] ${l}`) }))
        try {
          const locked = await query.locked()
          if (locked === true) {
            t.skip('会话锁屏中（hyprctl locked=true）：AT-SPI 语义对 zenity 的行为锁屏下未验证；解锁后以 DSH_HYPR_CUA_M4_LIVE=1 重跑')
            return
          }
          const baseline = await store.refresh()
          const origActive = baseline.activeWindow
          const origActiveWin = origActive !== null ? (baseline.windows.find((w) => w.address === origActive) ?? null) : null
          const origWsId =
            origActiveWin !== null ? origActiveWin.workspaceId : (baseline.monitors.find((m) => m.focused)?.activeWorkspaceId ?? null)

          const { win, proc } = await launchZenity(store, title)
          const windowId = win.address
          t.diagnostic(`zenity window: address=${windowId} pid=${win.pid} appId=${JSON.stringify(win.appId)} title=${JSON.stringify(win.title)}`)

          try {
            // ---- 1. getState 窗口级 → 真树含 elementId ----
            const reply1 = await call(context, 'getState', { appHandle: APP_HANDLE, windowId })
            const state1 = okResult(reply1)
            const snapshotId = state1.snapshotId as string
            const tree1 = state1.tree as string
            t.diagnostic(`getState#1 snapshotId=${snapshotId} hasUnreadableElements=${String(state1.hasUnreadableElements)}\n--- tree#1 ---\n${tree1}\n--- end ---`)
            assert.equal(state1.hasUnreadableElements, false, '真树路径不应有 unreadable（若有说明 AT-SPI 读节点失败）')
            const elements = parseTargetableElements(tree1)
            assert.ok(elements.length > 0, `getState 未产出 elementId 元素（可能 AT-SPI 未命中→合成回退）。tree#1:\n${tree1}`)
            assert.ok(tree1.includes(`[${snapshotId}#`), 'tree 应含 `[<snapshotId>#` elementId 前缀')

            // ---- 2. listActions 对某 button → 非空数组 ----
            const button = elements.find((e) => /button/i.test(e.role))
            assert.ok(button !== undefined, `树中未找到 button 角色元素。元素: ${JSON.stringify(elements)}`)
            const actionsReply = await call(context, 'listActions', { appHandle: APP_HANDLE, snapshotId, elementId: button.elementId })
            const actions = okResult(actionsReply) as unknown as string[]
            // listActions 返回数组（protocol 包装？此处 dispatch 直接返回桥数组）
            const actionList = Array.isArray(actions) ? actions : ((actions as { actions?: string[] }).actions ?? [])
            t.diagnostic(`listActions(${button.elementId} ${button.role} "${button.name}") → ${JSON.stringify(actionList)}`)
            assert.ok(Array.isArray(actionList), `listActions 应返回数组，实际 ${JSON.stringify(actions)}`)
            assert.ok(actionList.length > 0, `listActions 应非空（button 至少有 click），实际 ${JSON.stringify(actionList)}`)

            // ---- 3. setValue 对 entry（EditableText）→ 读回树 value 变化 ----
            const entry = elements.find((e) => /^(text|entry|password text|entry field)$/i.test(e.role) || /entry|text/i.test(e.role))
            if (entry === undefined) {
              t.diagnostic(`树中未找到 text/entry 角色元素，跳过 setValue 读回。元素: ${JSON.stringify(elements)}`)
            } else {
              const setValueReply = await call(context, 'setValue', { appHandle: APP_HANDLE, snapshotId, elementId: entry.elementId, value: NEW_VALUE })
              const setValueResult = okResult(setValueReply) as { dispatched?: boolean }
              t.diagnostic(`setValue(${entry.elementId} ${entry.role} "${entry.name}", ${JSON.stringify(NEW_VALUE)}) → ${JSON.stringify(setValueResult)}`)
              // 读回：新快照（details=true）应显示 entry value=NEW_VALUE。
              const reply2 = await call(context, 'getState', { appHandle: APP_HANDLE, windowId, details: true })
              const state2 = okResult(reply2)
              const tree2 = state2.tree as string
              t.diagnostic(`getState#2(details) 含 ${JSON.stringify(NEW_VALUE)}: ${tree2.includes(NEW_VALUE)}`)
              assert.ok(tree2.includes(NEW_VALUE), `setValue 后读回树应含新值 ${JSON.stringify(NEW_VALUE)}。tree#2:\n${tree2}`)
              // 用 snapshot#2 的 Cancel elementId 关窗（snapshot#1 已过期）。
              const snapshotId2 = state2.snapshotId as string
              const elements2 = parseTargetableElements(tree2)
              const cancel =
                elements2.find((e) => /button/i.test(e.role) && /cancel/i.test(e.name)) ??
                elements2.find((e) => /button/i.test(e.role))
              assert.ok(cancel !== undefined, `snapshot#2 树中未找到可关窗的 button。elements2: ${JSON.stringify(elements2)}`)
              const performReply = await call(context, 'performAction', {
                appHandle: APP_HANDLE,
                snapshotId: snapshotId2,
                elementId: cancel.elementId,
                action: actionList[0],
              })
              const performResult = okResult(performReply) as { dispatched?: boolean }
              t.diagnostic(`performAction(${cancel.elementId} ${cancel.role} "${cancel.name}" action=${JSON.stringify(actionList[0])}) → ${JSON.stringify(performResult)}`)
              // 等窗口消失（AT-SPI doAction 关窗）。
              const closeDeadline = Date.now() + 8_000
              let gone = false
              while (Date.now() < closeDeadline) {
                if (!(await store.refresh()).windows.some((w) => w.title === title)) {
                  gone = true
                  break
                }
                await sleep(300)
              }
              assert.ok(gone, `performAction(Cancel) 后窗口应消失（AT-SPI doAction 关窗），8s 内仍在`)
            }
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

    it(
      'STALE：账本标脏后旧 elementId → STALE_SNAPSHOT',
      { timeout: 90_000 },
      async (t: TestContext) => {
        const title = 'dsh-hypr-cua M4 Live STALE'
        const { context, pointer, lua, store, query } = buildContext(createAtspiBridge({}))
        try {
          const locked = await query.locked()
          if (locked === true) {
            t.skip('会话锁屏中（hyprctl locked=true）：解锁后以 DSH_HYPR_CUA_M4_LIVE=1 重跑')
            return
          }
          const baseline = await store.refresh()
          const origActive = baseline.activeWindow
          const origActiveWin = origActive !== null ? (baseline.windows.find((w) => w.address === origActive) ?? null) : null
          const origWsId =
            origActiveWin !== null ? origActiveWin.workspaceId : (baseline.monitors.find((m) => m.focused)?.activeWorkspaceId ?? null)

          const { win, proc } = await launchZenity(store, title)
          try {
            const reply = await call(context, 'getState', { appHandle: APP_HANDLE, windowId: win.address })
            const state = okResult(reply)
            const snapshotId = state.snapshotId as string
            const tree = state.tree as string
            const elements = parseTargetableElements(tree)
            assert.ok(elements.length > 0, `getState 未产出 elementId（无法验证 STALE）。tree:\n${tree}`)
            const elementId = (elements[0] as ParsedElement).elementId

            // 模拟 S2 标脏：main.ts onEvent 对窗口地址事件调 ledger.invalidate(address)。
            context.ledger.invalidate(win.address)

            const staleReply = await call(context, 'listActions', { appHandle: APP_HANDLE, snapshotId, elementId })
            const err = okError(staleReply)
            t.diagnostic(`标脏后 listActions(旧 elementId) → error ${JSON.stringify(err)}`)
            assert.equal(err.code, 'STALE_SNAPSHOT', `标脏后旧 elementId 应 STALE_SNAPSHOT，实际 ${JSON.stringify(err)}`)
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

    it(
      '回退：空桥（DSH_HYPR_CUA_ATSPI_DISABLE 等价）→ getState hasUnreadableElements:true',
      { timeout: 60_000 },
      async (t: TestContext) => {
        const title = 'dsh-hypr-cua M4 Live Fallback'
        const { context, pointer, lua, store, query } = buildContext(createDisabledBridge('m4-live fallback test'))
        try {
          const locked = await query.locked()
          if (locked === true) {
            t.skip('会话锁屏中（hyprctl locked=true）：解锁后以 DSH_HYPR_CUA_M4_LIVE=1 重跑')
            return
          }
          const baseline = await store.refresh()
          const origActive = baseline.activeWindow
          const origActiveWin = origActive !== null ? (baseline.windows.find((w) => w.address === origActive) ?? null) : null
          const origWsId =
            origActiveWin !== null ? origActiveWin.workspaceId : (baseline.monitors.find((m) => m.focused)?.activeWorkspaceId ?? null)

          const { win, proc } = await launchZenity(store, title)
          try {
            const reply = await call(context, 'getState', { appHandle: APP_HANDLE, windowId: win.address })
            const state = okResult(reply)
            t.diagnostic(`空桥 getState → hasUnreadableElements=${String(state.hasUnreadableElements)} truncated=${String(state.truncated)}`)
            assert.equal(state.hasUnreadableElements, true, '空桥窗口级 getState 应落合成回退 → hasUnreadableElements:true')
            const tree = state.tree as string
            assert.ok(!tree.includes('#'), `合成回退树不应含 elementId（#）。tree:\n${tree}`)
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
