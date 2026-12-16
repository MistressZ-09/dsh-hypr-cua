// helper 进程入口：组合根（query/store/ledger/events）+ stdin JSONL 循环 + cancel 帧处理 + EOF 退出。
// wire 契约对齐 native-client.ts：请求 {id,method,params}（可带 prepare:true，忽略）；
// 应答每行一个 JSON：{id,result} 或 {id,error:{code,message}}（native-client.ts:11-14,440-463）。
// 启动方式：DSH subprocess 服务 spawn [process.execPath, helperPath]（src/channel.ts）。
// 常驻订阅 Hyprland S2 事件流（.socket2.sock）——事件只作失效信号驱动 store 重查；
// 断流时 store.current() 按 TTL(150ms) 兜底降级为按需 hyprctl -j（architecture.md §4:119-120）。
import { createInterface } from 'node:readline'
import { HyprctlQuery } from './sources/hyprland/client.ts'
import { HyprlandEventStream } from './sources/hyprland/events.ts'
import type { S2Event } from './sources/hyprland/events.ts'
import { HyprctlLua } from './sources/hyprland/lua.ts'
import { VirtualPointer } from './sources/hyprland/virtual-pointer.ts'
import { DesktopStateStore } from './core/state.ts'
import { SnapshotLedger } from './core/snapshot.ts'
import { fixtureRunnerIfSet, fixtureScreenshotIfSet } from './fixture-runner.ts'
import { fixtureClipboardExecIfSet, fixturePointerIfSet } from './fixture-input.ts'
import { Clipboard } from './input/clipboard.ts'
import { HeldRegistry } from './input/held.ts'
import { InputController } from './input/input.ts'
import { dispatch, isCancelFrame, isRequestFrame } from './dispatch.ts'
import { createAtspiBridge } from './atspi/client.ts'
import { AppRegistry } from './sources/desktop.ts'
import { captureScreenshot } from './sources/grim.ts'
import type { Rect } from './core/types.ts'

const runner = fixtureRunnerIfSet()
const query = new HyprctlQuery(runner ? { runner } : {})
const store = new DesktopStateStore(query)
const lua = new HyprctlLua(runner ? { runner } : {})
// 剪贴板进程假件：fixture 模式（文件假件，不碰真剪贴板）；生产真 wl-copy/wl-paste。
const fixtureClipboardExec = fixtureClipboardExecIfSet(process.env.DSH_HYPR_CUA_FIXTURE_DIR)
const clipboard = new Clipboard(fixtureClipboardExec ? { exec: fixtureClipboardExec } : {})
// 指针通道：fixture 模式用记录假件（不连真 Wayland socket）；生产懒连接 VirtualPointer
// （socket 解析在首次输入时进行：resolveWaylandSocket 缺失 → INPUT_UNAVAILABLE 降级）。
const pointer = fixturePointerIfSet(process.env.DSH_HYPR_CUA_FIXTURE_DIR) ?? new VirtualPointer({})
const held = new HeldRegistry()
const ledger = new SnapshotLedger()
// 应用注册表（.desktop 扫描 + 运行中 client 合并）与截图依赖。
const apps = new AppRegistry(query)
// fixture 模式读 <dir>/screenshot.png（缺失 → 固定 1x1 PNG）；生产真 grim（R1 回退在 grim.ts 内）。
const screenshot =
  fixtureScreenshotIfSet() ?? ((bounds: Rect) => captureScreenshot(bounds))

/**
 * wtype 最后手段开关（默认禁用；backend 经 env 注入 '1'/'true'）。
 * 仅在 typeText 的非 ASCII 段 wl-copy+Ctrl+V 失败时作为最后手段（fd 泄漏风险）。
 */
const wtypeRaw = process.env.DSH_HYPR_CUA_WTYPE_FALLBACK
const wtypeEnabled = wtypeRaw === '1' || wtypeRaw === 'true'

/**
 * 遮挡模式（backend 经 env 注入；默认 'report'）。
 * 运行时校验：'report' | 'allow' 之外（含缺失）→ 'report' + stderr 警告，不抛错。
 * 坐标点击不门控；elementId 点击按 occlusionMode 门控。
 */
const occlusionModeRaw = process.env.DSH_HYPR_CUA_OCCLUSION_MODE
const occlusionMode: 'report' | 'allow' =
  occlusionModeRaw === 'report' || occlusionModeRaw === 'allow' ? occlusionModeRaw : 'report'
if (occlusionMode !== occlusionModeRaw) {
  process.stderr.write(
    `dsh-hypr-cua helper: invalid DSH_HYPR_CUA_OCCLUSION_MODE ${JSON.stringify(occlusionModeRaw ?? '')}; using 'report'\n`,
  )
}

/**
 * AT-SPI 桥：lazy spawn bridge.py（python3 子进程 + JSONL stdio）。
 * DSH_HYPR_CUA_ATSPI_DISABLE=1 / fixture 模式 → createAtspiBridge 内部返回空桥
 * （available=false，方法全 reject → dispatch 映射 ACCESSIBILITY_UNAVAILABLE / getState 合成回退）。
 * 桥崩溃不影响主链路：getState 经 available + AtspiBridgeError 回退；
 * 非 JSON stdout / stderr → '[atspi-bridge] ' 前缀转发本进程 stderr。
 */
const atspi = createAtspiBridge({
  onLog: (line: string) => {
    process.stderr.write(`[atspi-bridge] ${line}\n`)
  },
})

const context = {
  query,
  store,
  ledger,
  input: new InputController({ query, store, lua, clipboard, pointer, held, wtypeEnabled }),
  atspi,
  occlusionMode,
  apps,
  lua,
  screenshot,
}

/**
 * S2 事件流：事件不做增量补丁——一切事件（含未知事件名）一律 → store.invalidate()，
 * 下次查询全量重查（architecture.md §2.2「事件只作失效信号」「未知事件一律 → 全量重查」）。
 * 重连成功 → 全量重查 + generation++（architecture.md §4:119）。
 * 快照账本标脏按 address 定向——data 首字段（'>>' 后原文按首个逗号切）
 * 匹配窗口地址形态 /^0x[0-9a-fA-F]+$/ → 只失效该窗口账本条目；否则（workspace/desktop/
 * 未知事件）→ invalidateAll（宁可全脏不猜）。
 */
const WINDOW_ADDRESS_RE = /^0x[0-9a-fA-F]+$/
const events = new HyprlandEventStream({
  onEvent: (ev: S2Event) => {
    store.invalidate()
    const address = ev.data.split(',')[0]
    if (WINDOW_ADDRESS_RE.test(address)) {
      ledger.invalidate(address)
    } else {
      ledger.invalidateAll()
    }
  },
  onReconnect: () => {
    void store.refresh().catch((error: unknown) => {
      process.stderr.write(`dsh-hypr-cua helper: refresh failed: ${String(error)}\n`)
    })
  },
  onStateChange: (connected) => {
    store.setStreamConnected(connected)
  },
})
// fixture runner 模式（测试环境）不启动事件流：无真 socket，避免退避重连噪音与常驻 handle。
if (!runner) events.start()

let inFlight = 0
let closed = false

/**
 * 退出路径：stdin EOF 且 drain 完在飞请求后置 exitCode=0，让事件循环自然排空退出。
 * 不用硬 process.exit(0)：stdout 管道写是异步的，立即 exit 可能截断最后一行应答；
 * EOF 后所有 handle 均已关闭，node 会按 exitCode 自然退出（test/unit/wire.test.ts 验证退出码）。
 * EOF 时先 stop 事件流——S2 socket handle 会让事件循环常驻，不关则 helper 不退出。
 */
const exitIfDrained = (): void => {
  if (!closed || inFlight !== 0) return
  // Wayland socket 是常驻 handle，不做 pointer.close() 则用过 pointer 后 helper 不退出
  // （Host waitForClose 无超时）。放在 drain 之后而非 EOF handler：EOF 时在飞请求的
  // ensure() 会在 close() 后重连 socket（virtual-pointer.ts:191-196）。close() 同步且幂等
  // （virtual-pointer.ts:369-379），exitIfDrained 可被两处调用。
  pointer.close()
  process.exitCode = 0
}

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let frame: unknown
  try {
    frame = JSON.parse(line)
  } catch {
    process.stderr.write('dsh-hypr-cua helper: ignored unparsable line\n')
    return
  }
  if (isCancelFrame(frame)) {
    // cancel 只用于 Host 侧计时（native-client.ts:200-208）：helper 必须照常应答在飞请求，
    // 否则 graceMs 后 Host NATIVE_CLEANUP 杀连接。请求都是快查询，不做中途放弃。
    process.stderr.write(`dsh-hypr-cua helper: cancel ${String((frame as { id?: unknown }).id ?? '')}\n`)
    return
  }
  if (!isRequestFrame(frame)) return
  inFlight += 1
  void dispatch(frame, context)
    .then((reply) => {
      process.stdout.write(`${JSON.stringify(reply)}\n`)
    })
    .catch((error: unknown) => {
      // dispatch 契约上永不 reject（全部错误映射为错误帧）；此处仅防御。
      process.stderr.write(`dsh-hypr-cua helper: dispatch failure ${String(error)}\n`)
    })
    .finally(() => {
      inFlight -= 1
      exitIfDrained()
    })
})
rl.on('close', () => {
  closed = true
  // 先停事件流（关 socket + 清退避定时器），再关 AT-SPI 桥（shutdown 帧 → 宽限 →
  // SIGTERM/SIGKILL；防孤儿子进程——bridge.py stdin EOF 自退是兜底），最后按 drain 判定退出码。
  void events.stop().finally(() => {
    void atspi.shutdown().finally(exitIfDrained)
  })
})
process.on('uncaughtException', (error) => {
  process.stderr.write(`dsh-hypr-cua helper: fatal ${String(error)}\n`, () => {
    process.exit(1)
  })
})
