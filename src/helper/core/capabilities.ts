/**
 * 运行时探测结果（getCapabilities 的 permissions/sessionLocked 部分，架构 §5:222）。
 * 只探测实际被消费的依赖（F3）：grim → 截图/screenRecording；atspi → AT-SPI 桥/accessibility。
 */
export interface CapabilityProbeResult {
  grim: boolean
  atspi: boolean
  sessionLocked: boolean | null
}

/** 依赖存在性探测。runner 可注入（默认 which/命令探测），fixture/单测不碰真机。 */
export interface DependencyRunner {
  (command: string, args: string[]): Promise<{ code: number | null; stdout: string }>
}

/**
 * 探测命令表：grim 用 `which grim`；atspi 用 `pkg-config --modversion atspi-2`
 * （真机已核验该命令可用）。code === 0 → 存在；非零或抛错 → 不存在。
 */
const PROBE_COMMANDS: ReadonlyArray<[keyof CapabilityProbeResult, string, string[]]> = [
  ['grim', 'which', ['grim']],
  ['atspi', 'pkg-config', ['--modversion', 'atspi-2']],
]

export async function probeDependencies(
  runner: DependencyRunner,
  locked?: boolean | null,
): Promise<CapabilityProbeResult> {
  const results = await Promise.all(
    PROBE_COMMANDS.map(async ([key, command, args]): Promise<[keyof CapabilityProbeResult, boolean]> => {
      try {
        const r = await runner(command, args)
        return [key, r.code === 0]
      } catch {
        return [key, false]
      }
    }),
  )
  const probe: CapabilityProbeResult = {
    grim: false,
    atspi: false,
    sessionLocked: locked ?? null,
  }
  for (const [key, present] of results) probe[key] = present
  return probe
}
