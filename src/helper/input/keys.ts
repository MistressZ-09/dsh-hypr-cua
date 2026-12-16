// 键名/修饰键映射（dsh-hyprland lib/hypr/text.js CHARS/CONTROLS 移植）。
// KEYMAP：协议侧键名 → Hyprland 键 id（xkb keysym 风格）。
// resolveKey：KEYMAP 精确命中；单字母/数字大小写不敏感直通；其余 → null（调用方抛 INVALID_ARGUMENT）。
// characterPayload：单字符 → { mods, key } 派发载荷；不可解析（非 ASCII 等）→ null（走剪贴板路径）。
// 注：KEYMAP 表无法表达移位字符（'!' = SHIFT+1 等），typeText 的 ASCII 段按
// characterPayload（CHARS 表）展开。

export interface KeyPayload {
  /** '+' 连接的 Hyprland 修饰键名，空串 = 无修饰。 */
  mods: string
  /** Hyprland 键 id。 */
  key: string
}

/** 协议键名/别名 → Hyprland 键 id。 */
export const KEYMAP: Readonly<Record<string, string>> = Object.freeze({
  // 空白与控制
  space: 'space',
  enter: 'Return',
  return: 'Return',
  tab: 'Tab',
  escape: 'Escape',
  esc: 'Escape',
  backspace: 'BackSpace',
  delete: 'Delete',
  del: 'Delete',
  insert: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'Page_Up',
  page_up: 'Page_Up',
  pagedown: 'Page_Down',
  page_down: 'Page_Down',
  // 方向键
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  // 标点（US 布局键名）
  minus: 'minus',
  dash: 'minus',
  equal: 'equal',
  equals: 'equal',
  comma: 'comma',
  period: 'period',
  dot: 'period',
  slash: 'slash',
  semicolon: 'semicolon',
  quote: 'apostrophe',
  apostrophe: 'apostrophe',
  bracketleft: 'bracketleft',
  bracket_left: 'bracketleft',
  openbracket: 'bracketleft',
  bracketright: 'bracketright',
  bracket_right: 'bracketright',
  closebracket: 'bracketright',
  backslash: 'backslash',
  grave: 'grave',
  backtick: 'grave',
  // 功能键
  capslock: 'Caps_Lock',
  caps_lock: 'Caps_Lock',
  printscreen: 'Print',
  print: 'Print',
  scrolllock: 'Scroll_Lock',
  pause: 'Pause',
  f1: 'F1',
  f2: 'F2',
  f3: 'F3',
  f4: 'F4',
  f5: 'F5',
  f6: 'F6',
  f7: 'F7',
  f8: 'F8',
  f9: 'F9',
  f10: 'F10',
  f11: 'F11',
  f12: 'F12',
})

/** 协议修饰键名 → Hyprland 修饰键名。fn 无对应（Hyprland 无 FN 修饰）→ resolveMods 返回 null。 */
export const MODMAP: Readonly<Record<string, string>> = Object.freeze({
  control: 'CTRL',
  ctrl: 'CTRL',
  shift: 'SHIFT',
  alt: 'ALT',
  option: 'ALT',
  super: 'SUPER',
  win: 'SUPER',
  meta: 'SUPER',
  command: 'SUPER',
  cmd: 'SUPER',
})

/** 解析单个键名；未知 → null。 */
export function resolveKey(name: string): string | null {
  const text = String(name ?? '').trim()
  if (text === '') return null
  const mapped = KEYMAP[text.toLowerCase()]
  if (mapped !== undefined) return mapped
  // 单字母/数字直通（大小写不敏感；大写由调用方加 SHIFT 或 typeText 的 characterPayload 处理）。
  if (/^[a-zA-Z0-9]$/.test(text)) return text.toLowerCase()
  return null
}

/** 解析修饰键列表 → '+' 连接串；未知修饰键 → null（调用方抛 INVALID_ARGUMENT）。 */
export function resolveMods(mods?: readonly string[]): string | null {
  if (mods === undefined || mods.length === 0) return ''
  const out: string[] = []
  for (const mod of mods) {
    const mapped = MODMAP[String(mod ?? '').trim().toLowerCase()]
    if (mapped === undefined) return null
    if (!out.includes(mapped)) out.push(mapped)
  }
  return out.join('+')
}

/** 控制字符 → 键载荷（dsh-hyprland CONTROLS 移植）。 */
const CONTROLS: Readonly<Record<string, string>> = Object.freeze({
  '\n': 'Return',
  '\r': 'Return',
  '\t': 'Tab',
  '\b': 'BackSpace',
  '\x7f': 'Delete',
  '\x1b': 'Escape',
})

/** US 布局移位字符 → [键 id, 是否 SHIFT]（dsh-hyprland CHARS 移植）。 */
const CHARS: Readonly<Record<string, [string, boolean]>> = Object.freeze({
  '!': ['1', true],
  '"': ['apostrophe', true],
  '#': ['3', true],
  $: ['4', true],
  '%': ['5', true],
  '&': ['7', true],
  "'": ['apostrophe', false],
  '(': ['9', true],
  ')': ['0', true],
  '*': ['8', true],
  '+': ['equal', true],
  ',': ['comma', false],
  '-': ['minus', false],
  '.': ['period', false],
  '/': ['slash', false],
  ':': ['semicolon', true],
  ';': ['semicolon', false],
  '<': ['comma', true],
  '=': ['equal', false],
  '>': ['period', true],
  '?': ['slash', true],
  '@': ['2', true],
  '[': ['bracketleft', false],
  ']': ['bracketright', false],
  '^': ['6', true],
  _: ['minus', true],
  '{': ['bracketleft', true],
  '|': ['backslash', true],
  '\\': ['backslash', false],
  '}': ['bracketright', true],
  '~': ['grave', true],
})

/**
 * 单字符 → 派发载荷；不可解析（非 ASCII、未知控制符）→ null（调用方走剪贴板路径）。
 * 与 dsh-hyprland 的 characterPayload 逐条等价（含反引号特例）。
 */
export function characterPayload(ch: string): KeyPayload | null {
  if (ch === '`') return { mods: '', key: 'grave' }
  const control = CONTROLS[ch]
  if (control !== undefined) return { mods: '', key: control }
  if (ch >= 'a' && ch <= 'z') return { mods: '', key: ch }
  if (ch >= 'A' && ch <= 'Z') return { mods: 'SHIFT', key: ch.toLowerCase() }
  if (ch >= '0' && ch <= '9') return { mods: '', key: ch }
  if (ch === ' ') return { mods: '', key: 'space' }
  const entry = CHARS[ch]
  if (entry === undefined) return null
  return { mods: entry[1] ? 'SHIFT' : '', key: entry[0] }
}

/**
 * 把文本切成键事件段与剪贴板段（typeText 分段）：
 * 可解析字符（含 \n \t 等控制符）聚成 keys 段；不可解析字符聚成 clipboard 段。
 */
export type TextSegment =
  | { kind: 'keys'; text: string }
  | { kind: 'clipboard'; text: string }

export function segmentText(text: string): TextSegment[] {
  const segments: TextSegment[] = []
  for (const ch of String(text)) {
    const resolvable = characterPayload(ch) !== null
    const last = segments[segments.length - 1]
    const kind = resolvable ? 'keys' : 'clipboard'
    if (last !== undefined && last.kind === kind) {
      last.text += ch
    } else {
      segments.push({ kind, text: ch } as TextSegment)
    }
  }
  return segments
}