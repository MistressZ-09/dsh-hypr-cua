# dsh-hypr-cua

[![npm version](https://img.shields.io/npm/v/dsh-hypr-cua.svg)](https://www.npmjs.com/package/dsh-hypr-cua)
[![license](https://img.shields.io/npm/l/dsh-hypr-cua.svg)](./LICENSE)
![platform](https://img.shields.io/badge/platform-Linux%20%C2%B7%20Hyprland-informational)
![DSH](https://img.shields.io/badge/DSH-0.3.x-informational)
![Hyprland](https://img.shields.io/badge/Hyprland-0.57.x-informational)

DSH computer-use provider for Hyprland (Linux / Wayland). The native backend uses
Hyprland's own tooling — `hyprctl`, the wlr-virtual-pointer protocol, `grim`,
`wl-clipboard` and AT-SPI — with no external Cua Driver, MCP server, or extra daemon.

## 简介

dsh-hypr-cua 是 DSH（DeepSeek Harness）在 Hyprland 桌面上的 computer use provider。
它使 DSH 的模型能够读取并操作 Hyprland 桌面：读取桌面状态、截取屏幕、移动指针、
点击、输入文本、读取应用界面的语义树、使用剪贴板、启动应用。

- 计算机操作能力按 DSH 的 agent 配置呈现给模型：部分 agent 获得单一 `cua` 工具，其余通过
  `cua_run_code` 程序操作。两种形式使用同一套协议定义与参数校验；本插件实现该协议在
  Hyprland 上的原生后端。
- 本插件依托 DSH 原生 CUA 架构：协议执行、坐标换算、截图结果注入、应用访问审批、会话级
  首次输入确认、输入按住状态的管理与释放均由 DSH 宿主完成；插件只实现 Hyprland 原生后端。

插件不修改 Hyprland 配置、不安装 Hyprland 插件。它原生实现 DSH 的 25 个 `cua` 协议方法，模型侧工具面与 macOS / Windows 官方后端一致。

## 截图

![在 DSH 插件详情页中安装并启用 dsh-hypr-cua](https://raw.githubusercontent.com/MistressZ-09/dsh-hypr-cua/mistress/docs/images/installed-in-dsh.png)

*在 DSH 插件详情页中安装并启用 dsh-hypr-cua（v0.1.1）。*

![DSH 会话中的 cua 工具调用轨迹](https://raw.githubusercontent.com/MistressZ-09/dsh-hypr-cua/mistress/docs/images/cua-tool-trace.png)

*DSH 会话中的 `cua` 工具调用：检查电脑访问状态、选择应用窗口并点击。*

## 功能

- 读取桌面状态：显示器、工作区、窗口列表、焦点窗口、光标位置；窗口、工作区与
  焦点变化由 Hyprland 事件流驱动更新。
- 截图：按窗口截取 PNG（grim，`-s 1` 逻辑像素输出）。
- 指针与键盘：移动、点击（单击/双击、修饰键、按住时长）、拖动、滚动、按键（含
  跨调用按住）、文本输入（ASCII 逐键输入，非 ASCII 经剪贴板注入）、粘贴。
- 应用界面语义（AT-SPI）：读取窗口内控件树、控件动作与文本值；支持按控件元素
  操作（不依赖指针坐标的点击、设值、文本选区）。
- 应用管理：列出与查找应用、启动应用（注入无障碍环境变量）、激活窗口。
- 锁屏保护：会话锁屏时输入类操作被拒绝并返回 SESSION_LOCKED 错误；读取类操作
  不受该限制。

## 与其他 Linux 方案的关系

- DSH 官方内置 CUA 覆盖 macOS 与 Windows；本插件为 Hyprland（Linux / Wayland）提供原生后端。
- DSH 实验性的 Cua Driver provider 依赖外部 `@trycua/cua-driver` 运行时；本插件不依赖
  Cua Driver、MCP server 或额外守护进程。
- 社区插件 `dsh-plugin-cua-driver-linux` 同样面向 Linux，但走 MCP + Cua Driver，且
  KDE Plasma 前台输入需要 KWin 辅助组件；本插件直接使用 Hyprland 的 `hyprctl`、
  `wlr-virtual-pointer`、`grim`、`wl-clipboard` 与 AT-SPI，仅支持 Hyprland（不支持
  其他 Wayland 合成器或 X11）。

## 环境要求

- DSH `0.3.x`（`>=0.3.0-rc.2 <0.4.0`）；Node `^24.22.3 || >=26.13.1`（随宿主 DSH）。
- Hyprland `0.57.x`：dispatch 为 Lua 协议 `hl.dsp.*`（0.55 起旧文本 dispatch 已废弃），
  并实现 wlr-virtual-pointer 协议。
- grim（截图）、wl-clipboard（wl-copy / wl-paste，剪贴板）、python3 与 python-gobject
  （AT-SPI 桥）。
- wtype 可选：默认禁用；仅在显式配置后作为文本输入的备用路径。

缺少 grim 或 python3/python-gobject（AT-SPI）时，协议 capabilities 中显式标注对应能力不可用，受影响
的操作返回明确错误码。

## 安装

```sh
dsh plugin --profile <profile> add dsh-hypr-cua
```

## 配置与启用

安装进 profile 后，插件自动启用 computer use 并注册 provider，无需手动修改
profile 配置。可选配置项（DSH profile 中本插件的配置）：

- `occlusionMode`：`'report'`（默认）或 `'allow'`。窗口被 layer surface（栏、悬浮层等）
  遮挡时，按控件元素（elementId）的点击在 `'report'` 模式下返回 WINDOW_OBSCURED 错误；坐标点击不拦截。
- `wtypeFallback`：`false`（默认）或 `true`。启用 wtype 作为非 ASCII 文本输入的备用路径。
- `screenshotTarget`：固定截图目标尺寸与字节上限。

截图要求所用模型路由声明图片输入；未声明时 screenshot 返回
MODEL_DOES_NOT_SUPPORT_IMAGES 错误。配置 `screenshotTarget` 后，截图按固定目标执行，
不再检查模型是否声明图片输入。

## 安全与限制

- 剪贴板保护：粘贴先保存当前剪贴板内容，注入并粘贴后回读比对，仅在剪贴板仍为注入
  内容时恢复；保存失败时中止粘贴，不覆盖用户剪贴板。
- 单一 provider：一个 DSH profile 只能注册一个 computer-use provider；重复注册抛出
  错误（即使注册同名 provider）。
- 遮挡：窗口被 layer surface 遮挡时，按控件元素（elementId）的点击默认返回 WINDOW_OBSCURED 错误，
  不自动穿透到被遮挡窗口；坐标点击不拦截。
- 权限：Linux 没有系统级权限弹窗；权限面板展示会话锁屏状态与截图可用性。请求
  accessibility 权限的语义是探测 AT-SPI 总线可达性。
- 范围：仅支持 Hyprland，不支持其他合成器（X11 / GNOME / KDE / sway 不在范围）。
- 已知限制（未在所有环境穷尽核验）：混合缩放多显示器下的窗口截图坐标行为、锁屏状态
  下的截图可用性、overview 打开时的遮挡判定。

## 文档

- [架构与协议契约](https://github.com/MistressZ-09/dsh-hypr-cua/blob/mistress/docs/architecture.md)

## 许可证

GPL-3.0-only。本项目是 dsh-hyprland（GPL-3.0-only）的衍生作品：参考其设计并移植了部分代码。Copyright (C) 2026 MistressZ.
