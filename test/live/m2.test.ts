// M2 live 测试（真机 Hyprland 会话）：
// - L1 事件→失效（自动）：真实 S2 订阅 + store，切工作区触发事件 → 2s 内 dirty；current() 后 generation 推进；测后切回原工作区。
// - L2 断流恢复 / L3 overview 遮挡：手工项（见 docs/verification/M2.md），此处 skip 占位。
// 会话检测：HYPRLAND_INSTANCE_SIGNATURE / WAYLAND_DISPLAY 未设 → skip（testing.md:23）。
// 只读+可逆：不杀 socket、不开 overview、不锁屏；工作区切换后恢复。
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { describe, it } from 'node:test'
import type { TestContext } from 'node:test'

import { HyprctlQuery } from '../../src/helper/sources/hyprland/client.ts'
import { DesktopStateStore } from '../../src/helper/core/state.ts'
import { HyprlandEventStream } from '../../src/helper/sources/hyprland/events.ts'

const execFileAsync = promisify(execFile)

const HAS_SESSION =
  process.env.HYPRLAND_INSTANCE_SIGNATURE !== undefined && process.env.WAYLAND_DISPLAY !== undefined

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function focusWorkspace(id: number): Promise<void> {
  // Lua 语法（runtime-facts.md:72 实测）：hl.dsp.focus({workspace=N})
  await execFileAsync('hyprctl', ['dispatch', `hl.dsp.focus({workspace=${id}})`], { timeout: 5000 })
}

describe(
  'M2 live（真机会话）',
  { skip: HAS_SESSION ? false : 'HYPRLAND_INSTANCE_SIGNATURE / WAYLAND_DISPLAY 未设置（非 Hyprland 会话）' },
  () => {
    it(
      'L1 事件→失效：切工作区 → 2s 内 store.dirty；current() 后 generation 推进',
      { timeout: 30_000 },
      async (t: TestContext) => {
        const query = new HyprctlQuery({})
        const store = new DesktopStateStore(query)
        let originalWs: number | null = null
        const events = new HyprlandEventStream({
          onEvent: () => {
            store.invalidate()
          },
          onReconnect: () => {
            void store.refresh().catch(() => {
              // live 测试中忽略重查失败
            })
          },
          onStateChange: (connected) => {
            store.setStreamConnected(connected)
          },
        })
        events.start()
        try {
          // 等连接建立（最多 5s）。
          const deadline = Date.now() + 5000
          while (!events.connected && Date.now() < deadline) await sleep(50)
          assert.ok(events.connected, 'S2 socket 未能连接（检查 .socket2.sock 是否存在）')

          const before = await store.current()
          const genBefore = store.generation
          const focused = before.monitors.find((m) => m.focused) ?? before.monitors[0]
          originalWs = focused?.activeWorkspaceId ?? null
          assert.ok(originalWs !== null, '状态里找不到活动工作区')
          const candidate = before.workspaces.find((w) => w.id > 0 && w.id !== originalWs)
          if (candidate === undefined) {
            t.skip('会话只有一个普通工作区，无切换目标（不新建工作区，保持只读+可逆）')
            return
          }

          await focusWorkspace(candidate.id)
          // 2s 内应收到事件并标脏（m2-spec L1）。
          const dirtyDeadline = Date.now() + 2000
          while (!store.dirty && Date.now() < dirtyDeadline) await sleep(50)
          assert.ok(store.dirty, `切到工作区 ${candidate.id} 后 2s 内未收到 S2 事件`)

          const after = await store.current()
          assert.ok(store.generation > genBefore, 'current() 重查后 generation 应推进')
          assert.equal(after.generation, store.generation)
        } finally {
          // 恢复原工作区（尽力而为；失败不翻转测试结论——切换本身可逆且无害）。
          if (originalWs !== null) {
            await focusWorkspace(originalWs).catch(() => {
              // 忽略恢复失败
            })
          }
          await events.stop()
        }
      },
    )

    it(
      'L2 断流恢复（手工）',
      { skip: '手工项：杀 socket2/持有进程会破坏桌面（委派约束）；手工观察记录见 docs/verification/M2.md' },
      () => {},
    )

    it(
      'L3 overview 遮挡（手工）',
      { skip: '手工项：打开 overview 被委派约束禁止；人工步骤与 layers 形状核验记录见 docs/verification/M2.md' },
      () => {},
    )
  },
)
