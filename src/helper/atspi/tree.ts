// AT-SPI 树渲染：readTree 节点 → 树文本行 + 账本元素表。
// 格式（窗口级 AT-SPI 命中时，头部行由 responses.buildWindowStateLines 提供）：
//   可目标：  [<snapshotId>#<n>] <role> "<name>"          （details=true 追加 extents/actions/value/desc）
//   不可目标：· <role> "<name>" (<reason>)                 （不发 id、不进元素表）
//   unreadable：· (unreadable)                             （计入 hasUnreadableElements，调用方用 result.unreadable）
// 缩进：窗口行之下接 AT-SPI 子树，每深度 2 空格；frame 根（depth=0）缩进 1 级。
// elementId = `<snapshotId>#<n>`（架构 :146）；bridgeId = `<readId>:<n>`（桥注册表键）。
// 截断注记行不加：渲染器只出节点行；元素预算截断时由调用方 dispatch.ts 追加
// （与合成路径共用 responses.buildTruncationNote，同文案）。
import type { LedgerElement } from '../core/snapshot.ts'
import type { AtspiNode } from './client.ts'

/** value 预览截断（VALUE_PREVIEW_MAX_CHARS；bridge.py 已截断，此处防御性再截）。 */
const VALUE_PREVIEW_MAX_CHARS = 200

export interface RenderOptions {
  /** details=true：追加标识符（全局边界/动作名/value/desc）。protocol.ts:125 语义。 */
  details: boolean
  /** 桥注册表 readId（readTree 返回）；bridgeId = `${readId}:${n}`。实现必需。 */
  readId: string
  /** 桥的节点预算截断标志（ReadTreeResult.truncated）；透传进返回值。 */
  truncated: boolean
}

export interface RenderedTree {
  lines: string[]
  elements: LedgerElement[]
  /** 节点预算截断（桥 truncated）；深度截断由调用方 OR 进 StateResult.truncated。 */
  truncated: boolean
}

/** 单节点渲染（纯函数；无状态）。 */
function renderNode(snapshotId: string, node: AtspiNode, opts: RenderOptions): string {
  const indent = '  '.repeat(node.depth + 1)
  if (node.unreadable === true) {
    return `${indent}· (unreadable)`
  }
  if (!node.targetable) {
    // 不可目标：不发 id、不进元素表（架构 :149-151）。reason 由桥侧给出。
    const reason = node.reason ?? 'offscreen'
    return `${indent}· ${node.role} ${quote(node.name)} (${reason})`
  }
  const elementId = `${snapshotId}#${node.n}`
  let line = `${indent}[${elementId}] ${node.role}${node.name === '' ? '' : ` ${quote(node.name)}`}`
  if (opts.details) {
    if (node.extents !== undefined) {
      const e = node.extents
      line += ` at ${e.x},${e.y} ${e.w}x${e.h}`
    }
    if (node.actions !== undefined) {
      line += ` actions=[${node.actions.join(',')}]`
    }
    if (node.value !== undefined) {
      line += ` value="${node.value.slice(0, VALUE_PREVIEW_MAX_CHARS)}"`
    }
    if (node.description !== undefined && node.description !== '') {
      line += ` desc="${node.description}"`
    }
  }
  return line
}

function quote(name: string): string {
  return `"${name}"`
}

/**
 * 渲染 readTree 节点序列（DFS 前序，n 连续 1-based）：
 * - 可目标节点（targetable && !unreadable）分配 elementId 并收入 elements（bridgeId=`${readId}:${n}`）；
 * - 不可目标/unreadable 节点只渲染行、不发 id；
 * - truncated 透传桥的节点预算截断（调用方再 OR depthTruncated）。
 */
export function renderAtspiTree(
  snapshotId: string,
  nodes: ReadonlyArray<AtspiNode>,
  opts: RenderOptions,
): RenderedTree {
  const lines: string[] = []
  const elements: LedgerElement[] = []
  for (const node of nodes) {
    lines.push(renderNode(snapshotId, node, opts))
    if (node.targetable && node.unreadable !== true) {
      elements.push({
        n: node.n,
        bridgeId: `${opts.readId}:${node.n}`,
        role: node.role,
        name: node.name,
      })
    }
  }
  return { lines, elements, truncated: opts.truncated }
}
