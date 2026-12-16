// M3 live 测试（真机 Hyprland 会话 · zenity E2E）：
// 真实输入注入（wlr virtual-pointer 指针 + send_key_state 键盘 + wl-copy/wl-paste 剪贴板）。
// 双重门控：真机会话（HIS + WAYLAND_DISPLAY）且显式 DSH_HYPR_CUA_M3_LIVE=1 才跑——
// 注入会移动真实光标/打开临时对话框，必须显式允许（委派约束：不打扰用户正在用的窗口）。
// 自包含：只操作自己打开的 zenity 临时对话框；跑前记录 cursorpos/焦点/工作区/剪贴板，
// 跑后全部还原（关 zenity → 恢复焦点/工作区 → 光标移回原位 → 剪贴板还原）。
// 锁屏门控不在 live 测（委派约束禁止锁屏）；单测覆盖（input.test.ts）。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { describe, it } from 'node:test'
import type { TestContext } from 'node:test'

import { HyprctlQuery } from '../../src/helper/sources/hyprland/client.ts'
import { DesktopStateStore } from '../../src/helper/core/state.ts'
import {
  HyprctlLua,
  cursorMoveExpr,
  focusWindowExpr,
  focusWorkspaceExpr,
} from '../../src/helper/sources/hyprland/lua.ts'
import { VirtualPointer } from '../../src/helper/sources/hyprland/virtual-pointer.ts'
import { Clipboard } from '../../src/helper/input/clipboard.ts'
import { HeldRegistry } from '../../src/helper/input/held.ts'
import { InputController } from '../../src/helper/input/input.ts'
import type { WindowInfo } from '../../src/helper/core/types.ts'

const HAS_SESSION =
  process.env.HYPRLAND_INSTANCE_SIGNATURE !== undefined && process.env.WAYLAND_DISPLAY !== undefined
const OPT_IN = process.env.DSH_HYPR_CUA_M3_LIVE === '1'

const TITLE = 'dsh-hypr-cua M3 Live'
const APP_HANDLE = 'zenity-m3-live'
const TYPED_TEXT = 'Hello M3'
const PASTED_TEXT = 'Pasted M3'

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** 坐标容差比较（native 像素，±3px）。 */
const near = (actual: { x: number; y: number }, expected: { x: number; y: number }): boolean =>
  Math.abs(actual.x - expected.x) <= 3 && Math.abs(actual.y - expected.y) <= 3

describe(
  'M3 live（真机会话 · zenity E2E）',
  {
    skip: !HAS_SESSION
      ? 'HYPRLAND_INSTANCE_SIGNATURE / WAYLAND_DISPLAY 未设置（非 Hyprland 会话）'
      : !OPT_IN
        ? '真实输入注入需显式允许：DSH_HYPR_CUA_M3_LIVE=1'
        : false,
  },
  () => {
    it(
      'zenity E2E：mouseMove / click / typeText / paste / scroll / toggleMouse / sendKeyEvent / pressKey / drag + 还原',
      { timeout: 180_000 },
      async (t: TestContext) => {
        const query = new HyprctlQuery({})
        const store = new DesktopStateStore(query)
        const lua = new HyprctlLua({})
        const clipboard = new Clipboard({})
        const pointer = new VirtualPointer({})
        const held = new HeldRegistry()
        const controller = new InputController({
          query,
          store,
          lua,
          clipboard,
          pointer,
          held,
          wtypeEnabled: false,
        })

        // ---- 锁屏前置检查：会话锁定时真实输入注入不可用（Hyprland 丢弃合成输入），
        // 且委派约束禁止锁屏/解锁/重启服务 → skip 并在报告写明（不 fail）。----
        const locked = await query.locked()
        if (locked === true) {
          t.skip(
            '会话锁屏中（hyprctl locked=true）：真实输入注入不可用；解锁会话后以 DSH_HYPR_CUA_M3_LIVE=1 重跑',
          )
          return
        }

        // ---- 跑前记录（还原依据）----
        const baseline = await store.refresh()
        const origCursor = await query.cursorpos()
        const origActive = baseline.activeWindow
        const origActiveWin =
          origActive !== null
            ? (baseline.windows.find((w) => w.address === origActive) ?? null)
            : null
        const origWsId =
          origActiveWin !== null
            ? origActiveWin.workspaceId
            : (baseline.monitors.find((m) => m.focused)?.activeWorkspaceId ?? null)
        const origClip = await clipboard.saveText(2000)
        t.diagnostic(
          `baseline: cursor=(${origCursor.x},${origCursor.y}) active=${origActive ?? 'null'} ` +
            `ws=${origWsId ?? '?'} clip=${origClip === null ? '<empty/non-text>' : JSON.stringify(origClip.slice(0, 40))}`,
        )

        // ---- 打开临时 zenity 对话框（只操作它）----
        const zenity = spawn(
          'zenity',
          [
            '--entry',
            `--title=${TITLE}`,
            '--text=M3 input injection live test (safe to close)',
            '--width=480',
            '--height=200',
          ],
          { detached: true, stdio: 'ignore' },
        )
        const zenitySpawnError: { value: Error | null } = { value: null }
        zenity.on('error', (err) => {
          zenitySpawnError.value = err
        })
        zenity.unref()

        let win: WindowInfo | null = null
        try {
          // 等窗口出现（最多 15s）。
          const deadline = Date.now() + 15_000
          while (Date.now() < deadline) {
            if (zenitySpawnError.value !== null) {
              throw new Error(`zenity 启动失败: ${zenitySpawnError.value.message}`)
            }
            const state = await store.refresh()
            win = state.windows.find((w) => w.title === TITLE) ?? null
            if (win !== null) break
            await sleep(300)
          }
          if (win === null) {
            const titles = (await store.refresh()).windows.map((w) => w.title)
            throw new Error(`zenity 窗口 15s 内未出现；当前窗口标题: ${JSON.stringify(titles)}`)
          }
          const winInfo: WindowInfo = win
          t.diagnostic(
            `zenity window: address=${winInfo.address} bounds=(${winInfo.bounds.x},${winInfo.bounds.y} ` +
              `${winInfo.bounds.w}x${winInfo.bounds.h}) floating=${winInfo.floating}`,
          )
          assert.equal(winInfo.floating, true, 'zenity 对话框应为 floating（drag 测试前提）')

          const windowId = winInfo.address
          // 入口输入框大致位置（窗口内 native 像素；zenity --entry 布局：标题栏/文本/输入框/按钮）。
          const entryX = Math.round(winInfo.bounds.w / 2)
          const entryY = Math.round(winInfo.bounds.h * 0.5)
          const globalOf = (x: number, y: number): { x: number; y: number } => ({
            x: winInfo.bounds.x + x,
            y: winInfo.bounds.y + y,
          })

          /** 全选当前行并复制到剪贴板，返回复制内容（验证入口文本用）。 */
          const selectAllAndCopy = async (): Promise<string | null> => {
            await controller.pressKey({ appHandle: APP_HANDLE, windowId, key: 'Home' })
            await controller.pressKey({
              appHandle: APP_HANDLE,
              windowId,
              key: 'End',
              modifiers: ['shift'],
            })
            await controller.pressKey({ appHandle: APP_HANDLE, windowId, key: 'c', modifiers: ['control'] })
            await sleep(150)
            return clipboard.readBack(2000)
          }

          // ---- 1. mouseMove：光标落到窗口内坐标对应全局位置 ----
          const moveResult = await controller.mouseMove({
            appHandle: APP_HANDLE,
            windowId,
            x: entryX,
            y: entryY,
          })
          assert.deepEqual(moveResult, {
            dispatched: true,
            foregroundChanged: null,
            hoverRoute: 'system-pointer',
            systemPointerMoved: true,
          })
          const cursorAfterMove = await query.cursorpos()
          t.diagnostic(`mouseMove → cursor=(${cursorAfterMove.x},${cursorAfterMove.y})`)
          assert.ok(
            near(cursorAfterMove, globalOf(entryX, entryY)),
            `cursorpos 应 ≈ (${globalOf(entryX, entryY).x},${globalOf(entryX, entryY).y})，实际 (${cursorAfterMove.x},${cursorAfterMove.y})`,
          )

          // ---- 2. click：点击入口区域 → 窗口获得焦点 ----
          const clickResult = await controller.click({
            appHandle: APP_HANDLE,
            windowId,
            x: entryX,
            y: entryY,
          })
          assert.equal(clickResult.dispatched, true)
          const stateAfterClick = await store.refresh()
          t.diagnostic(`click → activeWindow=${stateAfterClick.activeWindow ?? 'null'}`)
          assert.equal(
            stateAfterClick.activeWindow,
            windowId,
            'click 后 zenity 窗口应为焦点窗口',
          )

          // ---- 3. typeText：ASCII 逐键派发 → Home/Shift+End/Ctrl+C 回读验证 ----
          await controller.typeText({ appHandle: APP_HANDLE, windowId, text: TYPED_TEXT })
          const copied = await selectAllAndCopy()
          t.diagnostic(`typeText '${TYPED_TEXT}' → 回读 ${JSON.stringify(copied)}`)
          assert.equal(copied, TYPED_TEXT, 'typeText 后入口内容应等于输入文本')

          // ---- 4. paste：替换选区；剪贴板保存/恢复 ----
          // 上一步复制后选区仍激活；paste 保存现场（TYPED_TEXT）→ 注入 PASTED_TEXT → Ctrl+V → 恢复。
          const pasteResult = await controller.paste({
            appHandle: APP_HANDLE,
            windowId,
            text: PASTED_TEXT,
          })
          assert.equal(pasteResult.dispatched, true)
          const clipAfterPaste = await clipboard.readBack(2000)
          t.diagnostic(`paste 后剪贴板=${JSON.stringify(clipAfterPaste?.slice(0, 40))}`)
          assert.equal(
            clipAfterPaste,
            TYPED_TEXT,
            'paste 完成后剪贴板应恢复为 paste 前现场',
          )
          const copiedAfterPaste = await selectAllAndCopy()
          t.diagnostic(`paste 后入口回读 ${JSON.stringify(copiedAfterPaste)}`)
          assert.equal(copiedAfterPaste, PASTED_TEXT, 'paste 后入口内容应等于粘贴文本')

          // ---- 5. scroll：派发到目标位置（入口对话框无可滚动内容，验证派发 + 指针到位）----
          const scrollResult = await controller.scroll({
            appHandle: APP_HANDLE,
            windowId,
            x: entryX,
            y: entryY,
            deltaLinesY: 2,
          })
          assert.equal(scrollResult.dispatched, true)
          const cursorAfterScroll = await query.cursorpos()
          assert.ok(
            near(cursorAfterScroll, globalOf(entryX, entryY)),
            `scroll 后光标应在目标位置，实际 (${cursorAfterScroll.x},${cursorAfterScroll.y})`,
          )
          t.diagnostic(`scroll(2 notches) → dispatched，cursor=(${cursorAfterScroll.x},${cursorAfterScroll.y})`)

          // ---- 6. toggleMouse：当前光标位置按下/释放 + held 登记 ----
          const toggleDown = await controller.toggleMouse({
            appHandle: APP_HANDLE,
            windowId,
            mouseButton: 'left',
            direction: 'down',
          })
          assert.equal(toggleDown.dispatched, true)
          const heldAfterDown = controller.getHeldInputs()
          t.diagnostic(`toggleMouse down → held=${JSON.stringify(heldAfterDown)}`)
          assert.equal(heldAfterDown.length, 1)
          assert.equal(heldAfterDown[0].kind, 'mouse')
          if (heldAfterDown[0].kind === 'mouse') {
            assert.equal(heldAfterDown[0].button, 'left')
            assert.equal(heldAfterDown[0].windowId, windowId)
          }
          const toggleUp = await controller.toggleMouse({
            appHandle: APP_HANDLE,
            windowId,
            mouseButton: 'left',
            direction: 'up',
          })
          assert.equal(toggleUp.dispatched, true)
          assert.equal(controller.getHeldInputs().length, 0, 'toggleMouse up 后 held 应清空')

          // ---- 7. sendKeyEvent：单事件 + held 登记（Insert 对 GTK 入口无害）----
          const keyDown = await controller.sendKeyEvent({
            appHandle: APP_HANDLE,
            windowId,
            key: 'Insert',
            direction: 'down',
          })
          assert.equal(keyDown.dispatched, true)
          const heldKeyDown = controller.getHeldInputs()
          t.diagnostic(`sendKeyEvent Insert down → held=${JSON.stringify(heldKeyDown)}`)
          assert.equal(heldKeyDown.length, 1)
          assert.equal(heldKeyDown[0].kind, 'key')
          if (heldKeyDown[0].kind === 'key') {
            assert.equal(heldKeyDown[0].key, 'Insert')
            assert.equal(heldKeyDown[0].mode, 'window')
          }
          const keyUp = await controller.sendKeyEvent({
            appHandle: APP_HANDLE,
            windowId,
            key: 'Insert',
            direction: 'up',
          })
          assert.equal(keyUp.dispatched, true)
          assert.equal(controller.getHeldInputs().length, 0, 'sendKeyEvent up 后 held 应清空')

          // ---- 8. pressKey：无修饰 tap ----
          const pressResult = await controller.pressKey({
            appHandle: APP_HANDLE,
            windowId,
            key: 'Insert',
          })
          assert.equal(pressResult.dispatched, true)

          // ---- 9. drag：标题栏拖动 +200px → 窗口位移（clearStuckDrag 兜底随 drag 执行）----
          const winPreDrag =
            (await store.refresh()).windows.find((w) => w.address === windowId) ?? winInfo
          const dragFromX = Math.round(winPreDrag.bounds.w / 2)
          const dragFromY = 20
          const dragResult = await controller.drag({
            appHandle: APP_HANDLE,
            windowId,
            fromX: dragFromX,
            fromY: dragFromY,
            toX: dragFromX + 200,
            toY: dragFromY,
            durationMs: 300,
            steps: 20,
          })
          assert.equal(dragResult.dispatched, true)
          await sleep(300)
          const stateAfterDrag = await store.refresh()
          const winAfterDrag = stateAfterDrag.windows.find((w) => w.address === windowId) ?? null
          t.diagnostic(
            `drag +200px → 窗口 at=(${winAfterDrag?.bounds.x ?? '?'},${winAfterDrag?.bounds.y ?? '?'})` +
              `（原 ${winPreDrag.bounds.x},${winPreDrag.bounds.y}）`,
          )
          assert.ok(winAfterDrag !== null, 'drag 后窗口应仍存在')
          assert.ok(
            winAfterDrag.bounds.x >= winPreDrag.bounds.x + 120,
            `drag 后窗口 x 应 ≥ 原 x+120（实际 ${winAfterDrag.bounds.x}，原 ${winPreDrag.bounds.x}）`,
          )
        } finally {
          // ---- 还原（委派约束：光标/焦点/工作区/剪贴板全部还原；best-effort 不翻转结论）----
          const restoreErrors: string[] = []
          try {
            zenity.kill('SIGTERM')
          } catch {
            /* 已退出 */
          }
          // 等窗口消失（最多 5s），必要时 SIGKILL。
          const killDeadline = Date.now() + 5_000
          while (Date.now() < killDeadline) {
            const gone = !(await store.refresh()).windows.some((w) => w.title === TITLE)
            if (gone) break
            await sleep(300)
          }
          if (!(await store.refresh()).windows.some((w) => w.title === TITLE)) {
            try {
              zenity.kill('SIGKILL')
            } catch {
              /* 已退出 */
            }
          }
          // 焦点/工作区还原。
          try {
            if (origActive !== null && origActive !== '') {
              await lua.dispatchLua(focusWindowExpr(origActive))
            } else if (origWsId !== null) {
              await lua.dispatchLua(focusWorkspaceExpr(String(origWsId)))
            }
          } catch (err) {
            restoreErrors.push(`focus: ${String(err)}`)
          }
          // 光标还原 + 断言（委派约束明确要求）。真机会话中用户可能同时移动鼠标：
          // 重试派发移动，任一次落点即还原成功；全部落空时再采样指针是否自行漂移
          // （用户活动）——漂移中被抢占只警告不翻转结论，静止下落空才是真失败。
          try {
            let restored = false
            for (let attempt = 0; attempt < 5 && !restored; attempt++) {
              await lua.dispatchLua(cursorMoveExpr(origCursor.x, origCursor.y))
              await sleep(200)
              const cursorRestored = await query.cursorpos()
              if (near(cursorRestored, origCursor)) {
                restored = true
              }
            }
            if (!restored) {
              const driftA = await query.cursorpos()
              await sleep(400)
              const driftB = await query.cursorpos()
              const userActive =
                Math.abs(driftB.x - driftA.x) > 5 || Math.abs(driftB.y - driftA.y) > 5
              if (userActive) {
                restoreErrors.push(
                  `cursor 还原被真实用户鼠标活动抢占（5 次派发均未落点；期间指针自行漂移 ` +
                    `(${driftA.x},${driftA.y})→(${driftB.x},${driftB.y})）；已尽力还原，不断言`,
                )
              } else {
                restoreErrors.push(
                  `cursor 未还原: 期望 (${origCursor.x},${origCursor.y}) 实际 (${driftB.x},${driftB.y})`,
                )
              }
            }
          } catch (err) {
            restoreErrors.push(`cursor: ${String(err)}`)
          }
          // 剪贴板还原（原现场为空/非文本 → --clear 尽力还原）。
          try {
            if (origClip !== null) {
              await clipboard.writeText(origClip)
            } else {
              await clipboard.writeText('')
            }
          } catch (err) {
            restoreErrors.push(`clipboard: ${String(err)}`)
          }
          pointer.close()
          t.diagnostic(
            restoreErrors.length === 0
              ? '还原完成：zenity 已关闭，焦点/工作区/光标/剪贴板已还原'
              : `还原警告: ${restoreErrors.join('; ')}`,
          )
          // 光标未还原属委派约束违规 → 翻转测试结论；其余 best-effort 只警告。
          const cursorViolation = restoreErrors.find((e) => e.startsWith('cursor 未还原'))
          if (cursorViolation !== undefined) {
            assert.fail(cursorViolation)
          }
        }
      },
    )
  },
)