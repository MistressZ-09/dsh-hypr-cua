import type { NativeChannel, NativeChannelFactory } from '@deepseek-ai/dsh-cua/native-client'

/**
 * helper 环境显式透传（architecture §3:78-81：保留 XDG_RUNTIME_DIR/WAYLAND_DISPLAY/
 * HYPRLAND_INSTANCE_SIGNATURE）。subprocess spawn 语义：显式条目 merge 进 scrubbed 父环境
 * （subprocess types.ts:98-102）；undefined 是删除 tombstone，故跳过不传。
 * DSH_HYPR_CUA_FIXTURE_* 是测试 seam（fixture-runner）；生产 profile 不设置则不透传。
 */
const ENV_PASSTHROUGH = [
  'XDG_RUNTIME_DIR',
  'WAYLAND_DISPLAY',
  'HYPRLAND_INSTANCE_SIGNATURE',
  'DSH_HYPR_CUA_FIXTURE_DIR',
  'DSH_HYPR_CUA_FIXTURE_DELAY_MS',
  // AT-SPI 桥经 session bus 与 app 通信（gi.repository.Atspi 需要
  // DBUS_SESSION_BUS_ADDRESS；缺失 → 桥 listApps 失败 → getState 合成回退）。
  'DBUS_SESSION_BUS_ADDRESS',
] as const

/**
 * Host 侧建 channel（installCuaAccess 每 agent 连接调用；helper 不主动发帧，
 * 纯请求→应答）。spawn 同步返回 handle（对照 cua-windows/src/native-runtime.ts:142-152）。
 */
type ChannelOwner = Parameters<NativeChannelFactory>[0]
type ChannelConfig = Parameters<NativeChannelFactory>[1]

/**
 * 可选 extraEnv（backend 注入 DSH_HYPR_CUA_OCCLUSION_MODE 等）：
 * merge 进透传 env，extraEnv 优先。2 参调用仍兼容（NativeChannelFactory 赋值合法）。
 */
export function createHyprChannel(
  owner: ChannelOwner,
  config: ChannelConfig,
  extraEnv?: Record<string, string>,
): NativeChannel {
  const env: Record<string, string> = {}
  for (const key of ENV_PASSTHROUGH) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  if (extraEnv !== undefined) Object.assign(env, extraEnv)
  // helperPath 是 .ts：用当前 node 直跑（type-stripping；engines ^24.22.3 || >=26.13.1 均支持）。
  const handle = owner.subprocess.spawn({
    argv: [process.execPath, config.helperPath],
    cwd: config.cwd,
    graceMs: config.graceMs,
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 65_536 } },
    env,
  })
  if (!handle.stdin || !handle.stdout) {
    throw new Error('dsh-hypr-cua helper requires piped stdin/stdout')
  }
  // done 经 NativeChannel.done 转发；此处预挂 no-op catch 防未处理 rejection。
  void handle.done.then(() => {}, () => {})
  return {
    stdin: handle.stdin,
    stdout: handle.stdout,
    done: handle.done.then(() => {}),
    // helper 见 stdin EOF 自行退出（main.ts）；terminate 由 subprocess 服务按 graceMs 兜底。
    close() {
      handle.stdin?.end()
    },
    async waitForClose() {
      await handle.done
    },
  }
}
