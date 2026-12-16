import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { CuaBackend, CuaStartupCapabilities } from '@deepseek-ai/dsh-cua'
import { createHyprChannel } from './channel.js'
import { hyprGuidance } from './guidance.js'

/**
 * 声明面：协议 25 method 全实现（与 protocol.ts:63-102 的
 * discriminatedUnion 成员逐字符串一致，照 cua-windows/src/index.ts:15-27）。
 * getHeldInputs/releaseHeldInputs **不在**列表（native-only，protocol.ts:122-128；
 * heldInputState:true 已足够让 Host 建 CuaHeldInputs，index.ts:292）。
 * 依赖缺失不隐藏 method：grim 缺 → 运行时 SCREENSHOT_UNAVAILABLE。
 */
export const M5_METHODS: readonly string[] = [
  'getCapabilities',
  'listApps',
  'findApps',
  'getApp',
  'launchApp',
  'activate',
  'show',
  'listWindows',
  'getState',
  'listActions',
  'getActionSchema',
  'performAction',
  'invoke',
  'toggleMouse',
  'mouseMove',
  'click',
  'setValue',
  'selectText',
  'typeText',
  'paste',
  'pressKey',
  'sendKeyEvent',
  'scroll',
  'drag',
  'screenshot',
] as const

/**
 * 启动能力（Host 用 backend.capabilities 覆写静态字段，cua/src/index.ts:477-488）。
 * methods 取 M5_METHODS（25 项）。keyboard=['window']
 * （send_key_state 窗口定向；selector 缺失时 focused 语义），systemInput=true
 * （compositor 级系统通道；useSystemInput 参数忽略）。browser:false /
 * coordinateSpace:'screenshot-pixels' 是 protocol.ts:194 的字面量约束。
 * heldInputState 不在 capabilities（CuaStartupCapabilities 是 Pick，无该字段；
 * 它是 CuaBackend 顶层可选字段，index.ts:229/292 → Host 建 CuaHeldInputs）。
 */
export const M5_CAPABILITIES: CuaStartupCapabilities = {
  platform: 'linux',
  methods: [...M5_METHODS],
  appLevelAccessibility: true,
  keyboard: ['window'],
  systemInput: true,
  browser: false,
  coordinateSpace: 'screenshot-pixels',
}

/**
 * backend。不声明的 CuaBackend 可选字段（cua/src/index.ts:217-231）：
 * disposeNative（无共享 daemon；每 agent 一条连接由 NativeClient dispose）、
 * windowRead（v1 不实现，architecture.md:83）。
 * heldInputState: true → Host 建 CuaHeldInputs（index.ts:292）→ turn
 * 结束/取消/失败自动 releaseHeldInputs。
 */
export interface HyprBackendOptions {
  /** 'report' | 'allow'，缺省 'report'（architecture.md §4:129）。经 env 传 helper。 */
  occlusionMode?: 'report' | 'allow'
  /** wtype 最后手段（typeText 非 ASCII 且剪贴板路径失败时）。缺省 false。 */
  wtypeFallback?: boolean
}

export function createBackend(options?: HyprBackendOptions): CuaBackend {
  // helper 入口候选（import.meta.dirname → 上一级即包根；lib/backend.js 与
  // src/backend.ts 两种运行位置得到同一包根）：npm 安装态包内只有
  // lib/helper/main.js（编译产物，Node 禁止 node_modules 内 .ts type-stripping，
  // 不能发源码）；dev/源码态回退 src/helper/main.ts（repo 内 type-stripping 可用）。
  const pkgRoot = resolve(import.meta.dirname, '..')
  const helperCandidates = [
    resolve(pkgRoot, 'lib', 'helper', 'main.js'),
    resolve(pkgRoot, 'src', 'helper', 'main.ts'),
  ]
  const helperScript = helperCandidates.find((candidate) => existsSync(candidate))
  if (!helperScript) {
    throw new Error(`dsh-hypr-cua helper entry not found: ${helperCandidates.join(', ')}`)
  }
  const occlusionMode = options?.occlusionMode ?? 'report'
  const wtypeFallback = options?.wtypeFallback ?? false
  return {
    helperPath: helperScript,
    // occlusionMode/wtypeFallback 经 helper env 注入（helper 侧运行时校验兜底）。
    createChannel: (owner, config) =>
      createHyprChannel(owner, config, {
        DSH_HYPR_CUA_OCCLUSION_MODE: occlusionMode,
        DSH_HYPR_CUA_WTYPE_FALLBACK: wtypeFallback ? '1' : '',
      }),
    getGuidance: (kind, systemInput) => hyprGuidance(kind, systemInput),
    capabilities: M5_CAPABILITIES,
    // listApps/findApps 保留 pid（index.ts:474-475 只在 false 时剥 pid）。
    acceptsPidSelector: true,
    heldInputState: true,
    // helper 已实现 requestPermission/openPermissionSettings（no-op：
    // Wayland 无逐应用同意框/权限设置页；permissionParameters 照 cua-windows/src/index.ts:110）。
    permissionParameters: (_method, permission) => ({ permission }),
  }
}
