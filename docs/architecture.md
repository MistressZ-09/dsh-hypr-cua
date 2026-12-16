# dsh-hypr-cua 架构

> 状态：v0.1.0。
> 路径约定：以下 file:line 引用如无特别说明均指 **DSH 源码仓库（deepseek-harness/）**的路径，统一写完整相对路径（如 `packages/computer-use/cua/src/protocol.ts:61-104`）。「参考实现」指 dsh-hyprland 仓库（GPL-3.0-only，仅作 Hyprland 行为参考）。

## 1. 定位

dsh-hypr-cua 是 DSH（DeepSeek Harness）的 **Linux computer-use provider**，面向 Hyprland 桌面。
模型可见面由 agent 配置决定：每个 Agent 同时只见 `cua`（单一工具，25 个 method 的 union）
或 `cua_run_code`（程序操作，持久 `cua` 对象）之一。各 provider 使用同一份协议定义
（`@deepseek-ai/dsh-cua`）：**协议层一致**——method 集合、schema、坐标语义、错误码族一致；
**原生快照账本由各 provider/helper 自管**（Host 只负责坐标帧 stale 与 `SCREENSHOT_REQUIRED`，
见 `packages/computer-use/cua/src/coordinates.ts` 与 §4/§6）。

本仓库只实现 **backend**：桌面状态、输入通道、程序语义（AT-SPI）、截图像素。协议执行器、坐标换算、
截图附件注入、访问同意层（approval）、schema 校验均由 Host 提供，本仓库不重写。

## 2. 设计原则

以下均为**设计目标**，实现负责证实或推翻它们。

1. **一份数据一个拥有者**：Hyprland 管桌面事实（窗口/工作区/焦点/光标/显示器）；AT-SPI 管程序内语义；
   grim 管像素。shell 层表面（栏、壁纸等）不是数据源：仅从 `hyprctl layers -j` 读取，
   只用于遮挡判定；插件不依赖、不修改任何 shell 实现。
2. **事件驱动、按需查询**：Hyprland socket2 事件与 AT-SPI 事件只作失效信号；字段一律用 `hyprctl -j` 重查
   （generation 模式）。S2 断流时 TTL 兜底。
3. **平台差异只在 helper 内**：插件入口只有 DSH 协议名词；Linux 概念（hyprland、virtual-pointer、AT-SPI）
   不出现在协议层。
4. **缺失显式失败**：能力探测成表；缺依赖的 method 返回明确错误码（如 `INPUT_UNAVAILABLE`），其余照常。
5. **投影不复制**：窗口布局、键盘规则等由 Hyprland 裁决，内核不重新实现策略。
6. **参考实现，结构重写**：协议帧、键名映射、事件清单参考 dsh-hyprland 参考实现与 Hyprland 文档；
   许可证 GPL-3.0-only（衍生自 dsh-hyprland，见 §9）。

## 3. 分层与进程模型

```
DSH Host（不改）
  ctx.computerUse（Host 经插件接口装配 computer-use 协议执行器）
      ▲ backend = { helperPath, createChannel, getGuidance, capabilities, permissionParameters,
                    acceptsPidSelector, heldInputState }
┌─ 插件 dsh-hypr-cua（本仓库）────────────────────────────────────┐
│ src/index.ts    插件入口：name / inject / Config / apply →       │
│                 Host 侧协议执行器装配                            │
│                 inject = ['computerUse','tools','systemPrompt',  │
│                           'subprocess','agents']                 │
│ src/backend.ts  M5_METHODS(25) · capabilities · helperPath 解析    │
│ src/channel.ts  helper stdio 通道：环境透传 / spawn                │
│ src/helper/     每个 agent 一条 stdio JSONL 子进程                │
│                 （@deepseek-ai/dsh-cua/native-client 契约）       │
│   core/        DesktopState · Snapshot 账本 · Errors · 能力探测  │
│   sources/     hyprland(S1 查询 + S2 事件 + wire/virtual-pointer │
│                + Lua dispatch) · grim · desktop entries            │
│   input/       键盘 send_key_state · 剪贴板 wl-copy · held ·     │
│                输入编排（坐标/锁屏门控/paste 五步）              │
│   atspi/       AT-SPI 桥：bridge.py + client/tree/match          │
└──────────────────────────────────────────────────────────────────┘
```

> 代码落点：wlr virtual-pointer wire 客户端与 Lua dispatch 在 `src/helper/sources/hyprland/`
> （`wire.ts` / `virtual-pointer.ts` / `lua.ts`），输入编排在 `src/helper/input/`
> （`keys.ts` / `keyboard.ts` / `clipboard.ts` / `held.ts` / `input.ts`）；
> AT-SPI 桥在 `src/helper/atspi/`；grim / desktop entries 在
> `src/helper/sources/grim.ts` / `desktop.ts`；input-gap 未实现（未来项，见 §5）。

- **无独立守护进程**：v1 每个 agent 由 Host 经插件接口建一条 stdio 子进程通道（`owner.subprocess.spawn`），
  不存在常驻共享守护进程。helper 处理 cancel 控制帧、应答 `getHeldInputs`/`releaseHeldInputs`。
- **backend 字段**（对照 `packages/computer-use/cua/src/index.ts`）：
  - `helperPath`：打包后的 helper 绝对路径。
  - `createChannel`：创建 NativeChannel。
  - `getGuidance`：静态 + 动态 guidance 文本。
  - `capabilities`：静态 `CuaStartupCapabilities`；Host 用它覆写 getCapabilities 的静态部分
    （`packages/computer-use/cua/src/index.ts:477-488`）。
  - `permissionParameters`：签名 `(method: 'requestPermission' | 'openPermissionSettings',
    permission: 'accessibility' | 'screenRecording', locale: string) => Record<string, JsonValue>`
    （`packages/computer-use/cua/src/access.ts:42`）。v1 返回 `{ permission }`，与
    `packages/computer-use/cua-windows/src/index.ts:110` 的返回形状一致。
  - `acceptsPidSelector: true`：为 false 时 Host 会把 listApps/findApps 行里的 `pid` 剥掉
    （`packages/computer-use/cua/src/index.ts:474-475`）；本插件声明 true 以保留 pid（匹配运行中应用与窗口）。
  - `heldInputState: true`：为 false 时 Host 不建 `CuaHeldInputs`（`packages/computer-use/cua/src/index.ts:292`），
    held 输入不会在 turn 结束/取消/出错时自动释放、也无 held 提醒。声明 true 的代价见 §4「held 输入」。
  - `windowRead`（可选，v1 **不实现**）：Host 在 getState/screenshot 带 windowId 时调用
    `backend.windowRead?.({ agent, client, access, appHandle, windowId })` 做「确认读取」
    （`packages/computer-use/cua/src/index.ts:415-418`；macOS 经
    `packages/computer-use/cua-macos/src/recent-activity.ts:64,150` 实现）。不实现只是少了确认采样，
    不产生协议错误；若权限面板需要近期活动数据，再行实现。
- **helper 环境**：保留 `XDG_RUNTIME_DIR`、`WAYLAND_DISPLAY`、`HYPRLAND_INSTANCE_SIGNATURE`；spawn 失败显式
  destroy 子进程；`launchApp` 启动的应用注入无障碍环境变量（`QT_ACCESSIBILITY=1`、
  `QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1`、`GNOME_ACCESSIBILITY=1`、`ACCESSIBILITY_ENABLED=1`；Electron
  应用附 `--force-renderer-accessibility`）。
- **helper 生命周期与并发（设计目标）**：
  - 崩溃恢复：helper 进程死亡 → 通道错误上抛；若尚有未确认释放的 held 输入，Host 报
    `INPUT_CLEANUP_UNCONFIRMED` 并**禁用该 task 的全部 CUA 操作**直至新 task
    （`packages/computer-use/cua/src/held-inputs.ts:63,102-103`）。
  - 单飞：stdio JSONL 天然按请求/响应串行；AT-SPI D-Bus 调用在 helper 内部再串行化（单飞），
    避免并发遍历相互干扰。
  - 超时与取消：每次原生请求带 AbortSignal；超时预算用 Host 下发的 `timeoutMs` / `axTimeoutMs`
    （`packages/computer-use/cua/src/index.ts:254-257`）。AT-SPI 卡死应用 → 超时错误码 + 快照标脏（§7）。
  - 截图临时文件：v1 截图以 base64 带内返回（`protocol.ts:39-41` 要求规范 base64），**不落临时文件**，
    无清理竞态。
  - wtype：默认禁用（dsh-hyprland 参考实现记录过 wtype 的 fd 泄漏问题）；仅显式配置时作为 typeText 的最后手段。

## 4. 数据模型

```
DesktopState {
  generation: number,
  monitors: [{name, x, y, width, height, scale, focused, activeWorkspaceId}],
  workspaces: [{id, name, monitor, visible}],            // special 为负 id
  windows: [{address, appId, title, workspaceId, monitor,
             bounds{x,y,w,h}, floating, fullscreen, hidden, mapped,
             focused, pid, xwayland}],
  activeWindow: address | null,
  cursor: {x, y},
  layers: [{namespace, level, geometry{x,y,w,h}, pid}],  // 仅遮挡
  focusedMonitor: name
}
```

- **窗口身份**：`windowId` = Hyprland `address`；`appId = class ?? initialClass`（xwayland 用 class）。
  `hyprctl clients -j` 的 `at` 是 `[x,y]` 数组，`workspace` 是对象 `{id,name}`。
- **S2 事件（0.57 的 v2 家族，清单非穷尽）**：`workspacev2, focusedmonv2, activewindowv2, openwindow,
  closewindow, movewindowv2, openlayer, closelayer, monitoraddedv2, monitorremovedv2,
  createworkspacev2, destroyworkspacev2, moveworkspacev2, renameworkspace, activespecialv2, activelayout,
  windowtitlev2, togglegroup, changefloatingmode, urgent, fullscreen, pin, minimized, bell`。
  参考实现还处理过 `movewindow`（旧名）、`screencastv2` 等事件，故清单**非穷尽**；未知事件一律 → 全量重查。
  事件只是失效信号。事件名已在 Hyprland 0.57.x 上核验（非穷尽）。
- **S2 断流**：指数退避重连 250→5000ms；重连后全量重查 + generation++；断流期间查询按 TTL（150ms）失效，
  退化为按需 `hyprctl -j`。
- **special workspace**：`workspace.id < 0` 的窗口保留在 state；`visible=false` 时 `isOnScreen=false`、
  `onCurrentSpace=false`；activate/show 对隐藏 special 窗口先 toggle 显示再 focus；`activespecialv2` 触发失效。
- **layers 与遮挡（含点击落点策略）**：形状以 `hyprctl layers -j` 输出为准。遮挡规则 = 位于窗口栈之上
  且几何相交（相交面积阈值配置化，不硬编码「≥3」）。layers 数据不可用 → 不做遮挡判定（不报 `WINDOW_OBSCURED`）。
  layers 只服务遮挡/guidance，不进 listWindows。
  **点击落点**：Wayland 合成器把指针事件派给该点最顶层 surface——若点击点与目标窗口上方相交的
  layer surface 重叠，virtual-pointer 点击会落在 layer surface 上，目标窗口收不到事件。v1 策略：
  坐标/elementId 点击前做遮挡检查（v1 仅 elementId 路径门控，坐标点击不门控），命中则显式失败 `WINDOW_OBSCURED` + guidance 提示（隐藏 overlay /
  切换 workspace 后重试），**不自动穿透**；配置项 `occlusionMode: 'report' | 'allow'`（默认 `report`）。
- **窗口移动与 stale（Host 只判尺寸）**：Host 的坐标帧只记 `width/height`，不记位置
  （`packages/computer-use/cua/src/coordinates.ts:7-11,30`）——窗口移动**不会**使 Host 帧失效；
  尺寸变化才会（帧被替换且丢掉 image 绑定，`coordinates.ts:30`）；被观察窗口消失才删帧（`coordinates.ts:26`）。
  处理方式：helper 注入时**一律用注入时刻的当前窗口原点**（重查 `hyprctl clients` / S2 `movewindowv2` 跟踪），
  不用快照冻结的 bounds——移动不改变图像内容，点击应跟随窗口当前位置；尺寸变化时 Host 已强制
  `SCREENSHOT_REQUIRED`（绝对坐标）或按新尺寸映射（相对坐标），helper 无需重复判定。
- **Snapshots**：只有 `getState` 创建并替换该窗口的当前快照（`snapshotId = <address>:<seq>`）；
  `listActions` / `performAction` / `invoke` / `setValue` / `selectText` 引用既有 snapshotId，不推进。
  snapshotId/elementId 的失效由 **helper 自建账本**判定（Host 只负责坐标帧 stale 与 `SCREENSHOT_REQUIRED`）；snapshotId 不匹配 → `STALE_SNAPSHOT`，helper 返回当前快照。
  `elementId = <snapshotId>#<n>`：`n` 在单个快照内唯一递增，跨快照因 snapshotId 前缀不同不会冲突
  （协议只要求 elementId「valid for at least the lifetime of one snapshot」，
  `packages/computer-use/cua/src/protocol.ts:24-26`）。
  **offscreen/不可见节点过滤**：带 `STATE_OFFSCREEN` / `STATE_HIDDEN` / `STATE_INVISIBLE` 的节点不分配
  elementId（不进元素表），避免模型点到不可见元素；最小化/不在可见 workspace 的窗口，其 elementId 目标
  按 §6 解析链报错。每快照元素上限 800、窗口上限 8 代；`truncated` 按协议语义置位，且截断时树文本末尾
  附一行限额提示（AT-SPI 与 synthetic 树路径均追加；flag 本身对调用方不可见）；`showDiff` 对比上一快照。
  > **实现注记（AT-SPI 2.62 状态名映射）**：上文 `STATE_OFFSCREEN` / `STATE_HIDDEN` / `STATE_INVISIBLE`
  > 是协议/概念名词，**在 AT-SPI 2.62 的 `StateType` 枚举中不存在**（GIR StateType：invalid/active/armed/
  > busy/checked/collapsed/defunct/editable/enabled/expandable/expanded/focusable/focused/horizontal/
  > iconified/modal/multi_line/selectable/sensitive/showing/stale/vertical/visible/selectable_text）。
  > helper 实际过滤规则（`src/helper/atspi/bridge.py` targetable 判定）映射为：offscreen→`!SHOWING`、
  > invisible→`!VISIBLE`、hidden→`ICONIFIED`，并额外排除 `DEFUNCT`/`STALE`（后两者在 `_lookup` 阶段
  > 另报 `ELEMENT_GONE`）。即 targetable = `SHOWING && VISIBLE && !DEFUNCT && !STALE && !ICONIFIED`；
  > 不可目标节点渲染 reason ∈ `offscreen`(!SHOWING) / `hidden`(ICONIFIED) / `defunct`(DEFUNCT|STALE)。
- **失效触发**：Hyprland S2（窗口关闭/移动/标题/焦点）、AT-SPI 根事件（children-changed/对象销毁）→
  快照标脏，旧 elementId 失效。
- **held 输入（heldInputState:true 的义务）**：schema 按
  `packages/computer-use/cua/src/held-inputs.ts:9-13`：

  | kind | 字段 |
  |------|------|
  | `'key'` | `appHandle: string`，`mode: 'application' \| 'window' \| 'system'`，`key: string`，`windowId?: string` |
  | `'mouse'` | `appHandle: string`，`mode: 'application' \| 'window' \| 'system'`，`button: 'left' \| 'right' \| 'middle'`，`windowId: string`（**必填**） |

  Host 在 `sendKeyEvent`/`toggleMouse` 且 `direction === 'down'` 时登记 held
  （`packages/computer-use/cua/src/index.ts:399-401`）；turn 结束/取消/程序失败时调 `releaseHeldInputs`
  （`held-inputs.ts:58-75,146-221`）。**helper 是「哪些输入处于按下状态」的唯一权威**（`held-inputs.ts:83` 注释），
  且 `releaseHeldInputs` 必须总能应答（哪怕是空数组）——应答失败/连接先断 → `INPUT_CLEANUP_UNCONFIRMED`，
  该 task 的 CUA 全部禁用（`held-inputs.ts:63,102-103`）。

## 5. 25 个 method 映射

依据：`packages/computer-use/cua/src/protocol.ts`（严格 zod 返回形状，必需字段一个不能少）。
下表「params/返回」列为协议强制形状；「实现」列为本插件通道与语义修正。

| # | method | params/返回（协议） | 实现通道与要点 |
|---|--------|--------------------|----------------|
| 1 | getCapabilities | params `{}`；返回 `CapabilitiesResult`（`protocol.ts:184-195`） | helper 返回运行时字段 `permissions:{accessibility, screenRecording}` 与 `sessionLocked`；Host 用 `backend.capabilities` 覆写 `platform/systemInput/methods/appLevelAccessibility/keyboard/browser/coordinateSpace`（`index.ts:477-488`）。见下方「capabilities」 |
| 2 | listApps | params `{}`；行 = `appProcess ∩ {id, identity, displayName}`（`protocol.ts:136-151`） | .desktop 扫描（/usr/share/applications、~/.local/share/applications、flatpak exports）+ clients 匹配；`acceptsPidSelector:true` 故保留 pid |
| 3 | findApps | params `{query: string\|null}`；Host 注入 `maxAppMatches`（`index.ts:403-404`）；行同 listApps | 同上 + Name/Comment/GenericName/Keywords 与运行中进程匹配 |
| 4 | getApp | params `{selector: string}`；返回 `AppResult {appHandle, name, bundleId?, running}`（`protocol.ts:131-134`）**加** `authorization: ApplicationAuthorizationResult {id: 64hex, name, executablePath?, iconPath?, attributes?}`（`packages/computer-use/cua/src/application-access.ts:18-23`）**加** `applicationIcon?`；Host 双重 parse（`index.ts:457-463`） | selector：appHandle → desktop id → appId/class → pid；`running:false` 时 Host 自动调 launchApp 并复查 handle 一致（`index.ts:466-471`）——helper 的 launchApp 必须对同 appHandle 幂等 |
| 5 | launchApp | params `{appHandle}`；返回 `ActionResult {dispatched, foregroundChanged?}`（`protocol.ts:196-202`） | **主**：解析 .desktop `Exec`（%u %f %U %F %c %k %i %d），detached spawn + a11y env；**备**：`hl.dispatch(hl.dsp.exec_cmd("..."))`。多实例：已运行 → 聚焦既有实例窗口、不重复 spawn（无按实例 pid 记账；同 appHandle 二次调用不会拉起第二个实例） |
| 6 | activate | params `{appHandle}`；返回 `ActionResult {dispatched, foregroundChanged?}` | `hl.dispatch(hl.dsp.focus({window: address}))`（lua socket，解析 `{ok,error,code,level}`）；special 隐藏先 toggle；窗口在别的 workspace 时先切换再 focus（切换走 `hl.dsp.focus({workspace=…})`；`hl.dsp.workspace` 下无切换函数） |
| 7 | show | params `{appHandle, windowId?}`；返回 `ShowResult {dispatched, windowId: string\|null, foregroundChanged: boolean\|null}`（`protocol.ts:208-209`） | focus + 不在当前 workspace 则切换；floating raise；windowId 回显（nullable 是协议要求） |
| 8 | listWindows | params `{appHandle}`；返回 `WindowsResult` 数组：`{windowId, appName, title, bounds, isOnScreen, onCurrentSpace: boolean\|null}`（`protocol.ts:152-156`） | `hyprctl clients -j`（不列 layer surface）。原生行可带 `cacheOnly: true`（`packages/computer-use/cua/src/native-observation.ts:9`）：Host 为其登记几何帧但默认从响应中剔除（除非是被选窗口，`native-observation.ts:23-27`）——可用于给未展示窗口预登记坐标帧 |
| 9 | getState | params `{appHandle, windowId?, includeMenus?, details?, showDiff?, maxElements?, maxDepth?}`（`protocol.ts:70-76`）；Host 注入缺省 `maxElements/maxDepth`（请求参数优先，`index.ts:408-409`）；返回 `StateResult {appHandle, windowId: string\|null, focusedWindowId?, snapshotId, tree, windows, truncated, hasUnreadableElements?}`（`protocol.ts:157-164`） | AT-SPI 桥遍历目标窗口子树 → 文本树；**必含**全部必需字段；**无 windowId 时 `windowId: null`**（app 级读取），Host 校验 `state.appHandle === appHandle && state.windowId === (params.windowId ?? null)`，不符 → `NATIVE_PROTOCOL`（`native-observation.ts:29-30`）；a11y 缺失 → 合成树 + `hasUnreadableElements: true`；**快照唯一创建者**；Host 经 `observeNativeWindows` 为所有窗口登记坐标帧（`index.ts:490-494`） |
| 10 | listActions | params = snapshot 目标 `{appHandle, windowId?, snapshotId, elementId}`（`protocol.ts:27`）；返回 `string[]`（`ActionNamesResult`，`protocol.ts:165-166`） | AT-SPI `Action` 接口动作名（引用快照，不推进）；无接口 → `[]` |
| 11 | getActionSchema | params `{action: string}`；返回**必须**匹配严格形状 `{type:'object', properties:{argument: <record>}, required: [] \| ['argument'], additionalProperties: false}`（`ActionSchemaResult`，`protocol.ts:167-173`，`.strict()`） | **静态** action 名 → JSON Schema（不看元素）；形状不符直接 parse 失败，务必逐字段对齐 |
| 12 | performAction | params = snapshot + `{action, argument?}`（`protocol.ts:79`）；返回 `{dispatched}` | AT-SPI `doAction(name, data)`；`argument` 语义按 `types.ts:229-236`（省略/null = 无参；属性设置传值本身） |
| 13 | invoke | params = snapshot（`protocol.ts:80`）；返回 `{dispatched}` | **default action 语义**（`packages/computer-use/cua/src/types.ts:237-243`）：执行元素的默认无障碍动作，**不请求前台焦点、不移动指针**；元素类型不支持默认动作 → `dispatched: false`。AT-SPI 默认动作 = `Action` 接口首动作（通常 `Press`/`click`）。若实现为「链式点击（activate→Press→Enter）」，那是 **provider 自定行为**，必须在 guidance 中明示，不得声称是协议要求 |
| 14 | mouseMove | 目标三选一：snapshot \| absolute 坐标 \| relative 坐标（`protocol.ts:43-46,82`）；返回 `HoverResult {dispatched, foregroundChanged?, hoverRoute: 'accessibility'\|'system-pointer'\|'window-message', systemPointerMoved}`（`protocol.ts:203-207`） | virtual-pointer `motion_absolute`（归一化 + 0.5px 中心，见 §6）；v1 报 `hoverRoute:'system-pointer'`、`systemPointerMoved: true`；guidance 注明 virtual pointer 与用户真实指针互不干扰 |
| 15 | toggleMouse | params `{appHandle, windowId, mouseButton(必填), direction: 'down'\|'up'}`（`protocol.ts:59,81`）；返回 `{dispatched}` | virtual-pointer `button` down/up；`direction:'down'` 由 Host 登记 held（`index.ts:399-401`）；mouse 型 held 记录必须带 windowId（`held-inputs.ts:12`） |
| 16 | click | 目标三选一（snapshot/absolute/relative）+ `{mouseButton?, modifiers?, clickCount: 1\|2, holdMs?}`（`protocol.ts:17-21,83-87`）；返回 `{dispatched}` | down → holdMs → up；modifiers 走键盘通道（注入时按下/释放修饰键）；holdMs 上限 = 配置 `maxClickHoldMs`（`index.ts:93,298`）；clickCount 1\|2 |
| 17 | setValue | params = snapshot + `{value: json}`（`protocol.ts:88`）；返回 `{dispatched}` | AT-SPI `EditableText.setTextContents` / `ValueImpl.setValue`；接口缺失 → `dispatched: false`（AT-SPI 可行性：大量应用未实现这两个接口，属预期降级；覆盖率因应用而异） |
| 18 | selectText | params = snapshot + `{text, prefix?, suffix?, selectionType?: 'text'\|'cursor_before'\|'cursor_after'}`（`protocol.ts:89-90`）；返回 `{dispatched}` | 按 `types.ts:251-258`：必须经无障碍接口实现并**校验选区范围**；不支持/歧义/文本已变 → **reject（错误），不做键盘回退**；`selectionType` 支持 text/光标两种放置 |
| 19 | typeText | params `{appHandle, windowId?, text}`（`protocol.ts:91`）；keyboard 能力门控见 §capabilities | **主**：ASCII 走 `send_key_state` 逐字符（键名映射参考 dsh-hyprland 的 `lib/hypr/text.js`，含批量与断点续传）；**非 ASCII**：内部 wl-copy + Ctrl+V（实现细节，语义仍是 typeText）；与 paste 的差别：typeText 走键盘通道注入到当前焦点，不改剪贴板、不做恢复 |
| 20 | paste | params `{appHandle, windowId?, text, format?: 'text'\|'html'}`（`protocol.ts:92`）；Host 注入 `maxClipboardBytes/pasteReadTimeoutMs/maxElements/maxDepth`（`index.ts:405-407`）；整个 paste 包在 `withFileLock(<tmpdir>/dsh-cua-system-clipboard)`（`index.ts:454-455`） | 见 §5.1；`PASTE_NOT_CONSUMED` 是 **provider/guidance 约定码**（Host 仅在 guidance 文本提及，`packages/computer-use/cua/src/guidance.ts:80`），由 helper 决定抛出时机 |
| 21 | pressKey | params `{appHandle, windowId?, key, modifiers?}` + `useSystemInput?`（`protocol.ts:93`）；返回 `{dispatched}` | `hl.dsp.send_key_state` down+up 单键；modifiers 数组（协议为 `z.string()`，键名映射自定义）；window 定向 |
| 22 | sendKeyEvent | params `{appHandle, windowId?, key, direction: 'down'\|'up'}` + `useSystemInput?`（`protocol.ts:94`）；返回 `{dispatched}` | `send_key_state` 显式 down/up；held 跨调用（Host 登记，§4 held 输入）；无 modifiers 字段（修饰键用 pressKey 或组合 sendKeyEvent） |
| 23 | scroll | 目标二选一：absolute \| relative 坐标 + `{deltaLinesX, deltaLinesY}` 整数 ∈ [-10,10]（`protocol.ts:95-100`）；**无 snapshot 目标、无 useSystemInput** | virtual-pointer `axis_source=wheel` + `axis_discrete`（NOTCH=15）+ `axis`；按 `binds:scroll_event_delay`（300ms）节流；deltaLines 正 = reveal above/left（Host 契约）→ wl_pointer 轴符号取反（libinput 正 = down/right） |
| 24 | drag | 目标二选一：absolute \| relative，`{fromX,fromY,toX,toY}` + pointer；Host 注入 `durationMs ∈ [1,5000]`、`steps ∈ [1,240]`（`protocol.ts:115`、`index.ts:410`）；返回 `{dispatched}` | down → durationMs/steps 插值 motion → **释放前 ~140ms 静止** → up；卡死恢复（clearDrag：经 detached focus 发 Escape，参考 dsh-hyprland）；恢复失败 → `INPUT_CLEANUP_UNCONFIRMED` |
| 25 | screenshot | params `{appHandle, windowId}`（windowId **必填**，`protocol.ts:102`）；返回 `NativeScreenshotResult {mimeType:'image/png'(字面量), data: 规范 base64, pixelWidth, pixelHeight, windowId, bounds{x,y,width>0,height>0}, coordinateSpace: 'window-points'\|'window-pixels'}`（`protocol.ts:174-179`） | **helper 必须返回 `'window-points'`（或 `'window-pixels'`），绝不能返回 `'screenshot-pixels'`**——Host 用 `NativeScreenshotResult.parse` 校验（`index.ts:422`），枚举只有这两个值；Host 随后：校验 windowId 回显（`index.ts:423`）→ 解码并核对尺寸（`index.ts:436-442`）→ 登记坐标帧（`index.ts:449`）→ **覆写 `coordinateSpace:'screenshot-pixels'`** 并回传处理后的图（`index.ts:451-452`）。尺寸/回显不符 → `NATIVE_PROTOCOL`。裁剪：v1 捕获窗口与屏幕的交集（grim 自然行为），`bounds` 报**实际捕获区域**（x,y 可为负），保证图像完整覆盖 bounds，Host 线性映射才自洽；窗口部分在屏外时 guidance 建议先 show/activate 完整入屏（部分入屏语义未穷尽核验） |

> **实现注记（AT-SPI 2.62 语义通道）**：
> - **#12 performAction**：上表「AT-SPI `doAction(name, data)`」是协议意图；**实际 AT-SPI 绑定**
>   `atspi_action_do_action(AtspiAction*, gint i) → gboolean`（GIR :1844-1871）**收 action 索引不收 name、
>   且无 data 参数**。桥内做 name→index 解析（`_resolve_action_index`）；`argument` **无法**走 do_action 的
>   data 通道（AT-SPI 不存在该通道）——回退链：setter（Value/EditableText）先于 do_action 执行（§5.3）。
>   do_action 返回 `FALSE` **不是错误帧** → `{dispatched:false}`（`src/helper/atspi/bridge.py:_do_action`）。
> - **#17 setValue**：实际仅 `AtspiEditableText.set_text_contents(string)`；**无 editable 但有 Value 接口 →
>   `INVALID_ARGUMENT`**（setValue 的 value 恒为 string，Value 是数值接口，不走此路）；两者皆无 → `{dispatched:false}`。
>   上表「ValueImpl.setValue」在 setValue 语境不成立（数值路径归 performAction argument）。
> - **#18 selectText**：需 `AtspiText` 接口（`get_text_iface`）；**无 → `UNSUPPORTED_INTERFACE`**，helper 映射
>   `INVALID_ARGUMENT`，message 注明「no keyboard fallback」（协议要求不做键盘回退，`types.ts:251-258`）。
> - **#10/#11**：listActions 经桥 `_list_actions` 取 `Action` 接口动作名（无接口 → `[]`）；getActionSchema 为
>   **静态** action→JSON Schema（不看元素、不经桥）。

**native-only 操作**（不进模型参数，`protocol.ts:121-128`）：`permissionStatus`、`applicationIcons{paths}`、
`requestPermission{permission}`、`openPermissionSettings{permission}`、`getHeldInputs`、`releaseHeldInputs`。

- `permissionStatus` / `requestPermission`：返回**必须是 `systemPermissions` union 的 windows 分支**
  （`packages/computer-use/cua/src/access.ts:47-54`，只有 darwin/windows 两个分支，**没有 linux 分支**，
  返回 `platform:'linux'` 会被 parse 拒绝）：
  `{platform: 'windows', sessionLocked: boolean|null, captureAvailable: boolean, elevated: boolean, helper: {path?, name?}}`。
  映射：`sessionLocked` ← `hyprctl locked`（失败 → null）；`captureAvailable` ← grim 可用性探测；
  `elevated: false`；`helper: {path, name}`。
  注意 windows 分支**没有 accessibility 字段**——AT-SPI 可达性经 getCapabilities 的
  `permissions.accessibility`（存在性探测：`pkg-config --modversion atspi-2`，code 0 = 存在；非总线可达性实测），不在这两个返回里；`requestPermission('accessibility')`
  v1 语义 = 探测 AT-SPI 开发依赖存在性并返回上述形状（Linux 无系统权限弹窗）。
- `openPermissionSettings`：返回 `{opened: true}`（字面量，`access.ts:283-286`）；v1 为 no-op 成功。
- `applicationIcons`：`Record<string, string>`，值为 `ApplicationIcon` =
  `data:image/png;base64,…` 且 ≤65536 字符（`protocol.ts:211-212`）；.desktop Icon + icon theme 解析 → PNG data-URL。

**capabilities（v1 声明）**：

| 字段 | v1 值 | 依据/后果 |
|------|-------|-----------|
| `platform` | `'linux'` | `CapabilitiesResult.platform` 是 `z.string()`（`protocol.ts:186`），无枚举限制 |
| `methods` | **25 个**：`src/backend.ts:M5_METHODS`，与 `@deepseek-ai/dsh-cua/protocol` 常量逐字符串一致（contract 测试锁定） | Host 原样转发（`index.ts:483`） |
| `appLevelAccessibility` | `true` | 门控 `createCuaApp`（`packages/computer-use/cua/src/api.ts:243-244`）；AT-SPI 可达时成立；总线不可达时经合成树 + `hasUnreadableElements` 降级，不与声明冲突 |
| `keyboard` | **`['window']`（v1 只声明 window）** | 门控 app/window 两路键盘操作（`api.ts:180-181` window 路、`api.ts:247-248` app 路）；Hyprland 上可靠单元是 focused window，app 级键盘（无 windowId 的语义）无法可靠实现；与 cua-windows 的声明一致（`packages/computer-use/cua-windows/src/index.ts:15-27` 声明 `keyboard:['window']`）。windowId 省略的键盘方法由 helper 解析当前 focused window 为目标（guidance 注明） |
| `systemInput` | `true` | virtual-pointer + send_key_state 即系统级输入；Host 也用它决定 `useSystemInput` 透传（`index.ts:396-398,413`） |
| `browser` | `false`（字面量） | `protocol.ts:194` `z.literal(false)` |
| `coordinateSpace` | `'screenshot-pixels'`（字面量） | `protocol.ts:194`；这是**模型可见**空间声明，与 screenshot 返回的 `window-points` 不矛盾（Host 覆写，§5 #25） |
| `permissions` / `sessionLocked` | 运行时字段，由 helper 的 getCapabilities 应答提供 | 不在 `CuaStartupCapabilities` 内（`packages/computer-use/cua/src/types.ts:137-140` 只 Pick platform/methods/appLevelAccessibility/keyboard/browser/coordinateSpace + systemInput）；Host 覆写静态字段后 spread 运行时结果（`index.ts:480-488`） |

声明错误的后果：`keyboard`/`appLevelAccessibility` 直接决定 Host 产出的工具 schema 与 api 门控
（`api.ts` 三处 require*），声明了做不到的能力 → 模型按 schema 调用被拒。

**锁定与用户活动**：`sessionLocked=true` 时输入类方法返回 `SESSION_LOCKED`，读类仍工作（锁屏下截图可用性为
已知限制，见 §10）。**inputGap 为未来项（v1 未实现）**：当前代码无任何用户活动门控，输入注入直接
派发（`USER_ACTIVE` 错误码也已随错误码精简移除）；未来若实现，schema 可参照
`packages/computer-use/cua-windows/src/input-gap.ts:6-19`：`show`/`activate`/`useSystemInput` 三档，
每档 `{quietForMs, maxWaitMs, events: 'keyboard'|'all'}`，数据源为用户态 FIFO/脚本（路径可配置）。

### 5.1 paste 剪贴板安全

1. 读并保存当前剪贴板；**保存失败 → 直接中止**（不覆盖用户剪贴板）。
2. `wl-copy` 注入（可 `--type text/html`）；遵守 Host 的 `maxClipboardBytes` / `pasteReadTimeoutMs`。
3. 发 Ctrl+V（窗口定向）。
4. 延时恢复（默认 300ms，可配；参考实现使用 400ms settle，见 dsh-hyprland `lib/hypr/text.js`）：仅当当前剪贴板仍等于
   注入内容（回读比对）才恢复；用户中途复制的新内容不被覆盖。
5. 序列化由 Host 的 `withFileLock(<tmpdir>/dsh-cua-system-clipboard)` 负责（`index.ts:454-455`），helper 不自加锁。

## 6. 坐标系统与元素解析

三个空间：**模型可见** = screenshot-pixels（Host 处理后的图像尺寸）；**helper↔Host** = 窗口原生单位
（v1 = Hyprland 逻辑坐标，即 screenshot 应答 `bounds` 所用单位）；**注入** = 全局屏幕坐标（virtual-pointer
归一化，多屏可为负）。

### 6.1 Host 换算（helper 收到的已是窗口原生单位）

- 坐标类目标（mouseMove/click/scroll/drag 的 x/y 或 fromX/fromY）必须带 `windowId`（`protocol.ts:28,31-33`）。
- Host `coordinates.parameters`（`packages/computer-use/cua/src/coordinates.ts:55-76`）：
  - 无 x/fromX 的参数（elementId 目标、typeText、paste、pressKey、sendKeyEvent 等）**原样透传**（`coordinates.ts:58`）；
  - 帧缺失或尺寸 ≤0 → `STALE_SNAPSHOT`（`coordinates.ts:60`）；
  - 绝对坐标但帧无 image → `SCREENSHOT_REQUIRED`（`coordinates.ts:62`）；
  - relative → `min(value/1000 × frame[axis], max(0, frame[axis]−1))`，无 round（`coordinates.ts:65`）；
  - absolute → `value ≥ image[axis]` 报 `INVALID_ARGUMENT`，否则 `value × frame[axis] / pixels`（`coordinates.ts:66-67`）；
  - 换算后删除 `relative` 字段（`coordinates.ts:69`）。
- 帧来源：getState/listWindows 经 `observeNativeWindows` 登记所有窗口几何（无 image，
  `native-observation.ts:23-27`）；screenshot 登记 image + bounds 尺寸（`coordinates.ts:42-48`）。
  即：**只 getState 不 screenshot 时，relative 坐标可用、absolute 坐标报 SCREENSHOT_REQUIRED**。
- 尺寸变化丢 image 绑定（`coordinates.ts:30`）→ 绝对坐标需重新截图；窗口移动不影响帧（§4）。

### 6.2 helper 注入换算

- **坐标类目标**：Host 给的是窗口原生单位（窗口内坐标，相对 screenshot 应答 bounds 原点）。helper 加
  **注入时刻的当前窗口全局原点**（重查 `hyprctl clients`，不用快照冻结值；§4「窗口移动」）得全局坐标
  （多屏可为负），再归一化到所有显示器逻辑盒的**并集**（含负原点/空隙）：
  `nx = (x − boxX)/boxWidth`；定点 EXTENT=65535；**+0.5 像素中心修正**；warp 后 nudge (+1,−1) 让焦点跟随。
  `hl.dsp.*` 接受逻辑坐标。
- **elementId 目标解析链路**（坐标透传后 helper 自解析，`coordinates.ts:58`）：
  1. 校验 snapshotId（账本；不匹配 → `STALE_SNAPSHOT`）；
  2. AT-SPI `Component.getExtents(WINDOW)` → **窗口相对矩形**（Wayland 下 AT-SPI 给不了
     全局屏幕坐标：GTK4/zenity 的 `CoordType.SCREEN` 恒返回 (0,0)，Firefox 的 SCREEN 与
     WINDOW 一致且均为窗口相对）；组件已死/接口缺失/不可见
     （offscreen/hidden/窗口未映射或不在可见 workspace）→ 报错（provider 定义码，如
     `ELEMENT_UNRESOLVED`/`WINDOW_OBSCURED`）；
  3. 注入点 = 矩形中心 + 0.5px（像素中心修正；**窗口相对**——helper 不再减窗口 bounds）；
  4. AT-SPI 类操作（invoke/performAction/setValue/selectText）直接在 AT-SPI 对象上执行，不经指针；
     指针类操作（mouseMove/click 的 elementId 目标）把窗口相对点交给 InputController，
     注入时刻加当前窗口全局原点（上文 §6.2 第一条）再归一化注入。
- **fractional scale / 多显示器**：`grim -g <geo> -s 1` 强制 1×（1 图像像素 = 1 逻辑像素）；fractional
  scale（1.25/1.5/2.5）与混合缩放多显示器下 grim 的实际行为、Host 线性映射的误差未穷尽核验（见 §10 已知限制）；
  误差上界分析 ≈ ±0.75·段占比（逻辑 px），guidance 建议 relative 坐标。
- **transform/负坐标/layer 遮挡**：负原点显示器在并集盒内自然处理；layer surface 遮挡见 §4 点击落点策略。

## 7. 错误码

**Host 层抛出（共享包，Linux 原样保留）**：`APP_ACCESS_REQUIRED`、`APP_ACCESS_REVOKED`、
`APP_PERMISSION_NOT_PERSISTENT`、`APP_APPROVAL_UNAVAILABLE`、`APP_ACCESS_DENIED`、`STALE_SNAPSHOT`、
`SCREENSHOT_REQUIRED`、`INVALID_ARGUMENT`、`MODEL_DOES_NOT_SUPPORT_IMAGES`、`SYSTEM_INPUT_UNAVAILABLE`、
`SYSTEM_INPUT_PENDING`、`SYSTEM_INPUT_DENIED`、`SYSTEM_INPUT_APPROVAL_*`、`INPUT_CLEANUP_UNCONFIRMED`。
Host 在 harness 内提供同意层（approval）——这是预期行为（设计目标）。

**provider/guidance 约定码**：`PASTE_NOT_CONSUMED`（Host 仅在 guidance 文本提及，
`packages/computer-use/cua/src/guidance.ts:80`；helper 决定抛出时机与语义：粘贴未被目标应用消费）。

**provider/helper 抛出**：`NATIVE_*` 全族（含 `NATIVE_PROTOCOL`：回显/尺寸/parse 不符）、`FOREGROUND_REQUIRED`、
`WINDOW_OBSCURED`、`SESSION_LOCKED`、`INVALID_CONFIG`、
`INPUT_UNAVAILABLE`、`ELEMENT_UNRESOLVED`（elementId 解析失败）、
`ACCESSIBILITY_TIMEOUT`（AT-SPI 单请求超时/卡死）、`ACCESSIBILITY_UNAVAILABLE`（AT-SPI 桥/总线不可用，
见下 AT-SPI 码）、`HYPRCTL_UNAVAILABLE`、`HYPRCTL_TIMEOUT`（S1 查询，见下）。

**S1 查询码（provider 自定码）**：

- `HYPRCTL_UNAVAILABLE`：hyprctl 进程无法启动（二进制缺失 ENOENT、socket 路径不可解析）、命令非零退出、
  或输出 JSON parse 失败。message 区分子类：`not found` / `exit <code>: <stderr>` / `unparseable output`。
- `HYPRCTL_TIMEOUT`：单条 S1 查询超过超时预算（默认 2000ms，可经 `timeoutMs` 配置）；message 带命令名与预算 ms。

两码均为 provider 自定码：`packages/computer-use/cua/src/native-client.ts:47-51` 明确 helper 可自定错误码、
consumer 容忍未知码（错误应答线形状 `{ id, error: { code, message } }`，`native-client.ts:13`）。

**dispatch 码（provider 自定码）**：

- `WINDOW_UNRESOLVED`：`getState` 传入的 `windowId` 不在当前窗口列表中（`src/helper/dispatch.ts` 在
  `ledger.begin` 之前抛出，message 提示重新 `listWindows`）。不复用 `STALE_SNAPSHOT`：后者按
  errors.ts 规则 message 必须携带当前 snapshotId，而「窗口不存在」发生在快照铸造之前，语义不合。与 S1 两码同理，consumer 容忍未知码（`native-client.ts:47-51`）。

**AT-SPI 码（provider 自定码；`src/helper/core/errors.ts` PROVIDER_ERROR_CODES）**：

- `ACCESSIBILITY_UNAVAILABLE`：AT-SPI 桥/总线**整体不可用**——桥子进程启动失败、backoff 重启耗尽、
  a11y D-Bus 总线不可达，或桥内未捕获 python 异常（桥 `BRIDGE_INTERNAL`，message 带 traceback 首行）。
  空桥语境（`DSH_HYPR_CUA_ATSPI_DISABLE=1` / fixture 模式 → `createDisabledBridge`，`available:false`）
  下经桥的语义方法（listActions/performAction/invoke/setValue/selectText；getActionSchema 为静态、
  不经桥，不受影响）与 elementId 指针分支均映射此码。**与 `ACCESSIBILITY_TIMEOUT` 区分**：后者是单请求超时/卡死（桥活着、
  这一超了），前者是桥/总线根本不可用。getState **不因它失败**——窗口级 AT-SPI 未命中/桥异常落合成树回退
  （`hasUnreadableElements:true`）；仅语义方法报 `ACCESSIBILITY_UNAVAILABLE`。
  总开关 `DSH_HYPR_CUA_ATSPI_DISABLE=1` → 全部回退合成树行为（语义方法 `ACCESSIBILITY_UNAVAILABLE`）。
- `ACCESSIBILITY_TIMEOUT`：AT-SPI **单请求**超时/卡死（桥 readTree 默认 15s、其余 5s 预算；连续 2 次超时
  → 桥 kill + 重启）。桥仍可用，区别于 `ACCESSIBILITY_UNAVAILABLE` 的整体不可用。

两码与 S1/dispatch 码同理为 provider 自定码，consumer 容忍未知码（`native-client.ts:47-51`）。

**截图码（provider 自定码；`src/helper/core/errors.ts` PROVIDER_ERROR_CODES）**：

- `SCREENSHOT_UNAVAILABLE`：`screenshot` 捕获失败（`src/helper/sources/grim.ts` captureScreenshot）。触发分支（message 区分）：grim 二进制缺失（spawn ENOENT，
  `grim is not installed; screenshot requires grim`）；单次捕获超时（默认 5000 ms，与 Host
  `screenshotTimeoutMs` 对齐，config.ts:58；env `DSH_HYPR_CUA_GRIM_TIMEOUT_MS` 可覆盖，仅有限正数生效；
  `grim capture timed out after <ms>ms`）；回退路径非零退出（`grim capture failed (exit <code>): <stderr 首行>`）；
  主路径（stdout `-`）产出不可解码 PNG 且回退路径（临时文件）也失败——含 grim exit 0 但临时文件缺失/不可读
  （`grim produced no decodable PNG`）；spawn 非 ENOENT 错误（`grim capture failed: <err>`，带 cause）。
  主路径命令 `grim -g "<x>,<y> <w>x<h>" -s 1 -t png -`（`-s 1` 逻辑像素、stdout 带内不落临时文件）；主路径产出不可解码/非零退出时改写临时文件重试一次，仍失败才报错。像素尺寸以 PNG IHDR
  实际解码为准（`parsePngSize`，无第三方依赖）。与 `HYPRCTL_UNAVAILABLE`（专属 hyprctl）、
  `INPUT_UNAVAILABLE`（专属输入通道）不混用。consumer 容忍未知码（`native-client.ts:47-51`）。

**派发语义（fire-and-forget）**：dispatch 类操作（focus/move/workspace/exec_cmd 等）只报告传输层失败
（lua dispatch spawn/解析失败，映射为相应错误码），**不等 S2 事件确认、不自动重试**；`dispatched: true`
只表示事件已注入。launchApp 的 foregroundChanged 在 spawn 后等 ~300ms（`LAUNCH_SETTLE_MS`）重查
activewindow，那是返回形状采样，不是派发确认。

## 8. 范围边界（v1 不做的事）

- 不做 shell（栏/壁纸）语义与动作；不做浏览器域（RDP/devtools/DOM）；不做摄像头/录屏/剪贴板历史/系统监控/bar/tray/lock 控制。
- 不做 X11、GNOME、KDE、sway；不做模型可见的 lua/exec 逃逸口。
- 不做 dryRun/ledger；不新增 Hyprland 插件；不改 Hyprland 配置。
- 相对参考实现 dsh-hyprland 不提供的能力（范围边界，非缺陷）：浏览器自动化栈、窗口选择器 DSL、
  窗口编排/布局/monitor 管理、录屏、pixel、系统监控、tray、剪贴板历史、动作后自动截图旗标。

## 9. 许可证与发布

- **GPL-3.0-only**（衍生自 dsh-hyprland，其 `package.json` 声明 GPL-3.0-only）；README 注明衍生关系。
- 包名 `dsh-hypr-cua`；`engines.dsh: ">=0.3.0-rc.2 <0.4.0"`；`os: ["linux"]`；`dsh.bundle.platforms: ["linux"]`；
  `dsh.bundle.patch: "./cordis.patch.yml"`；peer 依赖 `@deepseek-ai/dsh-cua >=0.3.0-rc.2 <0.4.0`（由宿主 profile 提供）。
- provider 接线由插件清单与 cordis.patch.yml 承载。

## 10. 已知限制

以下行为未在所有环境穷尽核验：

- 混合缩放多显示器下的窗口截图坐标行为（见 §6.2 fractional scale / 多显示器）。
- 锁屏状态下的截图可用性（`sessionLocked=true` 时输入类方法返回 `SESSION_LOCKED`；锁屏下读类方法的可用性未核验）。
- overview 打开时的遮挡判定（遮挡判定依赖 `hyprctl layers -j` 输出；overview surface 的行为未核验）。
