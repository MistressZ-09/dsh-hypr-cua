import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { installCua, type CuaConfig } from '@deepseek-ai/dsh-cua'
import { CuaConfigFields } from '@deepseek-ai/dsh-cua/config'
import { createBackend } from './backend.js'

/** 加载器插件标识。 */
export const name = 'dsh-hypr-cua'
/** 与 cordis.patch.yml 中本插件行的 inject 一致。 */
export const inject = ['computerUse', 'tools', 'systemPrompt', 'subprocess', 'agents']

/** 配置形状：共享 CuaConfigFields（全字段有默认）；平台字段按需增设。 */
export interface Config extends CuaConfig {
  /** 遮挡模式（architecture.md §4:129，默认 'report'）；schema 层宽校验，helper 侧运行时兜底。 */
  occlusionMode?: 'report' | 'allow'
  /** wtype 最后手段（默认 false；仅 typeText 非 ASCII 且剪贴板路径失败时使用）。 */
  wtypeFallback?: boolean
}
export const Config: Schema<Schemastery.ObjectS<Record<string, unknown>>, Record<string, unknown>> = Schema.object({
  ...CuaConfigFields,
  // schema 层不做字面量强校验（CuaConfigFields 无 Schema.optional 先例，字段缺省即 undefined）；
  // 非法值由 helper 运行时校验回落 'report' + stderr 警告，不在配置加载期抛错。
  occlusionMode: Schema.string(),
  wtypeFallback: Schema.boolean(),
})

/**
 * installCua（cua/src/index.ts:249，同步函数）装配 Host 侧
 * computer-use 接线；backend 提供 Hyprland helper 连接与启动能力声明（src/backend.ts）。
 * occlusionMode / wtypeFallback 经 createBackend 透传（→ helper env）。
 */
export function apply(ctx: Context, config: Config): void {
  installCua(
    ctx,
    config,
    createBackend({
      occlusionMode: config.occlusionMode ?? 'report',
      wtypeFallback: config.wtypeFallback ?? false,
    }),
  )
}
