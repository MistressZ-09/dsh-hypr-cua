# Changelog

## [0.1.0] - 2026-12-16

初始发布。

### Added

- Hyprland（Linux / Wayland）原生 computer-use provider，实现 DSH 的 25 个 cua 协议方法：
  桌面状态与事件驱动更新、按窗口截图（grim）、指针/键盘/剪贴板输入（wlr virtual-pointer、
  Lua dispatch、wl-copy/wl-paste）、AT-SPI 应用语义（元素点击/设值/文本选区）、
  应用启动与激活、会话锁屏输入门控、运行时能力显式上报。