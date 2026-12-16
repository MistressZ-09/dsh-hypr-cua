/**
 * 模型可见 guidance：照官方 cua-macos/cua-windows 的组装方式（各自 src/guidance.ts）。
 * COMMON_GUIDANCE（@deepseek-ai/dsh-cua/guidance）描述的是 cua_run_code 里真实存在的
 * 对象门面（cua.getApp(selector) → app.getWindows() → window.click(...)、
 * window.getScreenshot() -> Image）；本文件只提供平台前缀说明与逐方法平台细节。
 * 旧 backend.ts 的 GUIDANCE 常量把协议层扁平 25-method 签名当模型 guidance，会诱导
 * 模型调用门面里不存在的 cua.listWindows()/cua.getState(appHandle,...) 等，已删除。
 *
 * 组装约束（Host installCuaRuntime，cua/src/index.ts:291-303）：Host 自己调用
 * getGuidance('raw'|'standalone', systemInput)，再依次套 withHeldInputGuidance
 * （heldInputState:true）与 withSystemInputGuidance（systemInput），并追加
 * maxElements/maxDepth/maxClickHoldMs 行。因此这里必须：保留 COMMON_GUIDANCE 的
 * 「click, drag, and pressKey are convenience operations;」整句（held 段插入点）；
 * 保留 `- name(...) -> ` 列表行格式与 disruption 段原文（withSystemInputGuidance
 * 的正则匹配前者、整段替换后者）；不重复 Host 追加的数字。
 * kind 只影响大树的读取建议（raw = PTC 常驻环境，standalone = 独立程序），
 * 参照 cua-macos/src/guidance.ts 的 treeAdvice 用法。
 */
import { COMMON_GUIDANCE, PLATFORM_INPUT_NOTES } from '@deepseek-ai/dsh-cua/guidance'

/** Linux/Hyprland operation levels, selectors, key names, and accessibility behavior. */
export const PLATFORM_GUIDANCE = 'Linux (Hyprland): accessibility tree operations are available at app or window level; a window-level read returns the application\'s real AT-SPI tree when it exposes one and otherwise falls back to a synthesized Hyprland geometry tree, an app-level read is always a synthesized geometry tree, and neither synthesized tree contains element ids. Simulated keyboard input is available at window level only. Simulated mouse input is available at window level and always moves the system pointer. pressKey, click, and drag accept control (or ctrl), shift, alt (or option), and super (also win, meta, command, or cmd); fn is not supported. Key names are Hyprland key names: single letters and digits, plus names such as space, enter, tab, escape, backspace, delete, insert, home, end, pageup, pagedown, up, down, left, right, and f1 through f12; an unknown key or modifier name reports INVALID_ARGUMENT. cua.getApp accepts a returned id or identity, an exact window class, or a pid. findApps searches installed .desktop entries and running windows. Applications launched through app.launch() receive the accessibility environment automatically.'

/** Platform input routing; replaces the shared catalog's PLATFORM_INPUT_NOTES slot. */
const inputNotes = 'Pointer input moves the system pointer through the wlr virtual-pointer protocol; mouseMove always reports hoverRoute \'system-pointer\' and systemPointerMoved true. Keyboard input is delivered by the compositor to the selected window. While the session is locked, pointer and keyboard input fails with SESSION_LOCKED; read-only observation keeps working.'

/** Extra note appended only when the profile exposes explicit system input. */
const systemRouteNote = 'useSystemInput does not change the injection route: every pointer and keyboard event is injected through the compositor on this platform; the option only marks the action as system input.'

/** 协议操作名 → PTC 门面调用对照（映射对 Host api.ts shared/window/app 三面核对）。 */
const protocolNameMap = 'The methods list reported by cua.getCapabilities() carries protocol operation names, not callable members of the cua object. In cua_run_code programs they map to facade calls: getCapabilities, listApps, findApps, and getApp are same-named methods on cua; the protocol getState (a state-tree read) corresponds to getAccessibilityTree() on the app or window object; launchApp, activate, show, and listWindows live on the app object (app.launch(), app.activate(), app.show(), app.getWindows()); screenshot, mouseMove, toggleMouse, click, scroll, and drag live on the window object only (e.g. window.getScreenshot()); listActions, getActionSchema, performAction, invoke, setValue, selectText, typeText, paste, pressKey, and sendKeyEvent exist on both the app and window objects. Never call cua.<protocolName>() directly.'

/** 通用关窗替代路径（协议无 close 原语；不特判任何用户绑定/本机环境）。 */
const closeWindowNote = 'There is no close-window primitive in this protocol. To close a window, in order: (1) look for an AT-SPI close control, such as a close button in the window decoration or title bar, and invoke it; (2) use an application-level shortcut the target app handles itself; (3) as a last resort, focus the window then run hyprctl dispatch \'hl.dsp.window.close()\' (closes the focused window). Do not assume the user has any particular compositor keybinding for closing windows.'

const treeAdvice = {
  raw: 'In persistent PTC, capture a large tree with const tree = await win.getAccessibilityTree(). Filter its lines in memory, or save it with await tools.write({ file_path: path, content: tree }) to a new workspace file. Search its contents with tools.grep({ path, pattern }) and use tools.read around a matching line. Use inspect to display the matches you need.',
  standalone: 'Capture a large tree with const tree = await win.getAccessibilityTree(). Filter its lines in memory and use inspect to display the matches you need. If needed, save it to a new workspace file with node:fs/promises and use the session\'s file tools to search it.',
}

/**
 * Assemble the Linux/Hyprland model guidance.
 * @param kind - Program environment receiving the instructions ('raw' = native PTC, 'standalone' = standalone program).
 * @param systemInput - Whether the profile exposes explicit system input.
 * @returns Model-facing instructions for this platform.
 */
export function hyprGuidance(kind: 'raw' | 'standalone', systemInput: boolean): string {
  const methodDetails = new Map<string, string>([
    ['cua.getCapabilities', 'permissions.accessibility reports whether the AT-SPI bridge is available; screenRecording reports whether grim is installed for screenshots.'],
    ['cua.listApps', 'Rows merge installed .desktop entries with running windows; a running row carries its window class as identity and a pid, a stopped row carries identity: null and no pid.'],
    ['app.launch', 'If the application is already running, launch() focuses its existing window instead of starting another instance.'],
    ['app.activate', 'The call switches to the window\'s workspace and un-hides special workspaces when needed.'],
    ['app.show', 'On Hyprland, show() focuses the target window and switches to its workspace, taking foreground like app.activate(); there is no background window restore. WINDOW_UNRESOLVED means the application has no window yet.'],
    ['window.show', 'On Hyprland, show() focuses the selected window and switches to its workspace, taking foreground. WINDOW_UNRESOLVED means the window is no longer in the application\'s window list.'],
    ['getAccessibilityTree', `A read stops at the configured element limit; when the tree is truncated, the result carries truncated: true and the tree text ends with a note line naming the limit. If the note is present, select a narrower target or raise maxElements on the next read. ${treeAdvice[kind]}`],
    ['click', 'The system pointer moves to the clicked point. Element-id clicks are occlusion-gated by default: WINDOW_OBSCURED means another window or system surface covers the target; coordinate clicks are not occlusion-gated.'],
    ['typeText', 'Characters that cannot be expressed as key events, such as non-ASCII text, are delivered through the clipboard; the previous clipboard contents are not restored afterward.'],
    ['paste', 'If the current clipboard is empty or holds non-text data, paste reports PASTE_NOT_CONSUMED and leaves the clipboard untouched.'],
    ['pressKey', 'A single letter or digit is sent lowercase; an uppercase letter needs an explicit shift modifier. pressKey injects a synthetic key event into the target window; dispatched: true means the event was injected, not that an effect occurred. Whether a key combination does anything depends on the target application and the user\'s own compositor configuration, which this provider cannot inspect; do not assume a specific compositor keybinding exists.'],
    ['setValue', 'This platform writes control values through the accessibility editable-text interface and accepts string values only.'],
    ['selectText', 'Selection uses the AT-SPI text interface only; an element without it reports INVALID_ARGUMENT and there is no keyboard fallback.'],
    ['performAction', 'The argument type follows the target interface: a number for value actions and a string for editable-text actions.'],
    ['getActionSchema', 'Returns a generic argument schema keyed by action name; the protocol carries no element context, so the actual accepted values follow performAction\'s argument rules.'],
  ])
  const notes = systemInput ? `${inputNotes} ${systemRouteNote}` : inputNotes
  const catalog = COMMON_GUIDANCE.replace(/^CuaAppInfo = .*$/m,
    '$& On Linux, a running row\'s identity is its window class; a stopped row carries identity: null.')
    .replace('If the application isn\'t running, launch() is implicitly called to start it in the background.',
      'If the application isn\'t running, cua.getApp does not launch it; use app.launch() to start it.')
    .replace(PLATFORM_INPUT_NOTES, `${notes}\n\n`)
  return `${PLATFORM_GUIDANCE}

${catalog.replace(/^- ([\w.]+)\(.*$/gm, (entry, method: string) => {
  const detail = methodDetails.get(method)
  return detail === undefined ? entry : `${entry} ${detail}`
})}

${protocolNameMap}

${closeWindowNote}`
}
