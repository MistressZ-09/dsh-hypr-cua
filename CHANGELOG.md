# Changelog

## [0.1.1] - 2026-12-16

### Fixed

- 修复 npm 安装态下 helper 无法启动：Node 禁止对 `node_modules/**` 内 `.ts` 做
  type-stripping（`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`），0.1.0 以
  `src/helper/main.ts` 源码随包导致真实安装后 spawn 失败。helper 改为随包编译产物
  `lib/helper/**.js`（`tsconfig.helper.json` 编译 + `scripts/copy-helper-assets.mjs`
  复制 `bridge.py` 到 `lib/helper/atspi/`），`backend.helperPath` 优先解析
  `lib/helper/main.js`、源码态回退 `src/helper/main.ts`；包内不再携带任何 `src/` 源码。

## [0.1.0] - 2026-12-16

初始发布。

### Added

- Hyprland（Linux / Wayland）原生 computer-use provider，实现 DSH 的 25 个 cua 协议方法：
  桌面状态与事件驱动更新、按窗口截图（grim）、指针/键盘/剪贴板输入（wlr virtual-pointer、
  Lua dispatch、wl-copy/wl-paste）、AT-SPI 应用语义（元素点击/设值/文本选区）、
  应用启动与激活、会话锁屏输入门控、运行时能力显式上报。
