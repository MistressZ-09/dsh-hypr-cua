/**
 * provider/helper 自有错误码。consumer 容忍未知码（native-client.ts:47-51），
 * helper 抛出后按 { code, message } 原样透传。
 */
export const PROVIDER_ERROR_CODES = [
  // 架构 §7 provider/helper 族
  'FOREGROUND_REQUIRED',
  'WINDOW_OBSCURED',
  'SESSION_LOCKED',
  'INVALID_CONFIG',
  'INPUT_UNAVAILABLE',
  'ELEMENT_UNRESOLVED',
  'ACCESSIBILITY_TIMEOUT',
  // AT-SPI 桥或 session bus 不可用、重启耗尽、桥 BRIDGE_INTERNAL。
  // 单请求超时仍用 ACCESSIBILITY_TIMEOUT。
  'ACCESSIBILITY_UNAVAILABLE',
  // provider/guidance 约定码
  'PASTE_NOT_CONSUMED',
  // Host 层码中 helper 也会抛的（native-client.ts:48 点名 STALE_SNAPSHOT）
  'STALE_SNAPSHOT',
  'HYPRCTL_UNAVAILABLE',
  'HYPRCTL_TIMEOUT',
  // getState 的 windowId 不在当前窗口列表
  'WINDOW_UNRESOLVED',
  // helper 直接抛 INVALID_ARGUMENT（未知键名/坐标参数/剪贴板超限）。
  // native-client.ts:47-51 容忍 provider 自定码，helper 抛出后按 { code, message } 原样透传。
  'INVALID_ARGUMENT',
  // grim 缺失/非零退出/超时/产出不可解码 PNG。provider 自定码，
  // consumer 容忍未知码（native-client.ts:46-51）。
  'SCREENSHOT_UNAVAILABLE',
] as const
export type ProviderErrorCode = (typeof PROVIDER_ERROR_CODES)[number]

/**
 * Host 自有码（helper 不重定义、不抛出；列出仅供对照，架构 §7:285-288）：
 *  APP_ACCESS_REQUIRED / APP_ACCESS_REVOKED / APP_PERMISSION_NOT_PERSISTENT /
 *  APP_APPROVAL_UNAVAILABLE / APP_ACCESS_DENIED / SCREENSHOT_REQUIRED /
 *  INVALID_ARGUMENT / MODEL_DOES_NOT_SUPPORT_IMAGES / SYSTEM_INPUT_* /
 *  INPUT_CLEANUP_UNCONFIRMED；NATIVE_* 全族由 Host transport 生成
 *  （native-client.ts:147-153,195-219,403,431,461：NATIVE_IO/EOF/EXITED/CANCELLED/
 *  CLOSED/BUSY/REQUEST_LIMIT/RESPONSE_LIMIT/TIMEOUT/PROTOCOL/CLEANUP/DISPOSED）。
 */

/**
 * 错误码选择规则（实现与测试的判据；架构 §4:139、§7）：
 * 1. snapshotId 不在账本 / 不是该 key 当前快照 / epoch 已失效 → STALE_SNAPSHOT，
 *    message 必须带上当前 snapshotId。
 * 2. hyprctl 二进制缺失（ENOENT）、命令非零退出、输出 JSON parse 失败 →
 *    HYPRCTL_UNAVAILABLE（message 区分子类：not found / exit <code>: <stderr> / unparseable output）。
 * 3. 查询超过 timeoutMs → HYPRCTL_TIMEOUT（message 带命令名与预算 ms）。
 * 4. hyprctl locked 失败 → 不是错误：locked() 返回 null（架构 §5:202）。
 * 5. layers 数据不可用 → 不做遮挡判定、不报错；layers() 失败返回空对象（架构 §4:124）。
 * 6. 配置非法（如显式传入的 timeoutMs ≤ 0）→ INVALID_CONFIG。
 * 7. SESSION_LOCKED 拦截输入类方法由输入层处理；本模块不抛。
 */

/**
 * 错误应答线形状（native-client.ts:13）：{ id, error: { code, message } }。
 * message 不含 code 前缀（native-client.ts:55 注释）。
 */
export class CuaProviderError extends Error {
  readonly code: ProviderErrorCode
  constructor(code: ProviderErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'CuaProviderError'
    this.code = code
  }
}

/** 便捷构造。 */
export function providerError(
  code: ProviderErrorCode,
  message: string,
  options?: ErrorOptions,
): CuaProviderError {
  return new CuaProviderError(code, message, options)
}

/** 未知错误归一化：CuaProviderError 原样；其余包成 HYPRCTL_UNAVAILABLE（cause 保留）。 */
export function normalizeError(cause: unknown): CuaProviderError {
  if (cause instanceof CuaProviderError) return cause
  const message = cause instanceof Error ? cause.message : String(cause)
  return providerError('HYPRCTL_UNAVAILABLE', message, { cause })
}
