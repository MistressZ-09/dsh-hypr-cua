#!/usr/bin/env python3
"""AT-SPI 无障碍桥。

常驻 python 子进程，stdio JSONL 行协议：
  请求  {"id": "...", "command": "...", "params": {...}}\n
  应答  {"id": "...", "ok": true,  "result": {...}}\n
        {"id": "...", "ok": false, "error": {"code": "...", "message": "..."}}\n
stdout 首行为握手：{"event": "ready", "atspiVersion": [maj, min, mic]}。

依赖：python stdlib + gi.repository.Atspi（必需）。
桥码族（helper 侧映射为 provider 码）：
  NOT_FOUND / ELEMENT_GONE / ACTION_NOT_FOUND / UNSUPPORTED_INTERFACE /
  INVALID_ARGUMENT / BRIDGE_INTERNAL

可测性：AtspiDriver 接受注入的 Atspi 模块（duck-type fake）；
handle(command, params) 为纯分派入口，不经过 stdin/stdout。

实现注意：
- Atspi 2.62 的 GIR 无 get_major_version 族函数，版本号取 Atspi.get_version()
  （GIR :15069，atspi_get_version，2.50+，返回 (major, minor, micro)）。
- 不可目标节点附带可选 reason 字段（'offscreen'|'hidden'|'defunct'），
  供 tree.ts 渲染 `· <role> "<name>" (<reason>)`（附加字段，向后兼容）。
- doAction 接受可选 argument 参数（setter 回退链需要）。
- DBUS_SESSION_BUS_ADDRESS 缺失时从 XDG_RUNTIME_DIR 推导（兜底）。
"""

import json
import os
import sys
import traceback
from collections import OrderedDict

# 常量
ATSPI_REGISTRY_MAX_READS = 16
VALUE_PREVIEW_MAX_CHARS = 200

# listFrames 的 frame 角色回退集（role_name=='frame' 为 0 时接受）。
FRAME_FALLBACK_ROLES = frozenset({"window", "dialog", "alert", "internal frame"})


class BridgeError(Exception):
    """桥级错误 → 错误帧 {code, message}（helper 侧映射 provider 码）。"""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def _find_occurrence(contents: str, text: str, prefix: str, suffix: str) -> int:
    """selectText 定位：仅 text 首个出现；prefix/suffix 满足前后缀的首个。

    未找到 → -1。多处出现取首个。
    """
    start = 0
    while True:
        idx = contents.find(text, start)
        if idx < 0:
            return -1
        if prefix and contents[max(0, idx - len(prefix)) : idx] != prefix:
            start = idx + 1
            continue
        if suffix and contents[idx + len(text) : idx + len(text) + len(suffix)] != suffix:
            start = idx + 1
            continue
        return idx


class AtspiDriver:
    """AT-SPI 命令实现。atspi 参数为可注入的 Atspi 模块（单测用 duck-type fake）。"""

    def __init__(self, atspi=None):
        # import gi 惰性放 __init__ 内（可测性；gi 缺失时桥启动失败 →
        # client 侧计为启动失败，helper 映射 ACCESSIBILITY_UNAVAILABLE）。
        if atspi is None:
            import gi

            gi.require_version("Atspi", "2.0")
            from gi.repository import Atspi

            atspi = Atspi
        self._atspi = atspi
        # 兜底：DBUS_SESSION_BUS_ADDRESS 缺失 → 从 XDG_RUNTIME_DIR 推导。
        # 必须在首次 D-Bus 连接前设置（libatspi 懒连接；get_desktop 触发）。
        if not os.environ.get("DBUS_SESSION_BUS_ADDRESS"):
            xdg = os.environ.get("XDG_RUNTIME_DIR")
            if xdg:
                os.environ["DBUS_SESSION_BUS_ADDRESS"] = "unix:path=" + os.path.join(xdg, "bus")
        self.desktop = atspi.get_desktop(0)
        # 注册表：readId → {n: accessible}；FIFO 上限 ATSPI_REGISTRY_MAX_READS。
        self._reads: "OrderedDict[str, dict]" = OrderedDict()
        self._read_seq = 0

    # ---- 版本 / ping ----

    def version(self):
        """atspiVersion（ready 帧 + ping）。Atspi.get_version() 返回 (major, minor, micro)。"""
        get_version = getattr(self._atspi, "get_version", None)
        if get_version is None:
            return [0, 0, 0]
        try:
            v = get_version()
            return [int(v[0]), int(v[1]), int(v[2])]
        except Exception:
            return [0, 0, 0]

    def _ping(self, params):
        return {"atspiVersion": self.version(), "pid": os.getpid()}

    # ---- 应用 / 窗口帧 ----

    def _desktop_child_count(self) -> int:
        try:
            return int(self.desktop.get_child_count())
        except Exception:
            return 0

    def _desktop_child(self, i):
        try:
            child = self.desktop.get_child_at_index(i)
        except Exception:
            return None
        return child

    def _find_app(self, name):
        """按名字找 app（desktop 直接子节点；listApps 的 name 即此处 get_name）。"""
        if not isinstance(name, str) or name == "":
            raise BridgeError("INVALID_ARGUMENT", "app must be a non-empty string")
        for i in range(self._desktop_child_count()):
            child = self._desktop_child(i)
            if child is None:
                continue
            try:
                if (child.get_name() or "") == name:
                    return child
            except Exception:
                continue
        return None

    def _list_apps(self, params):
        apps = []
        for i in range(self._desktop_child_count()):
            child = self._desktop_child(i)
            if child is None:
                continue
            try:
                name = child.get_name() or ""
            except Exception:
                name = ""
            try:
                pid = int(child.get_process_id())
            except Exception:
                pid = -1
            if pid <= 0:
                pid = -1
            try:
                child_count = int(child.get_child_count())
            except Exception:
                child_count = 0
            apps.append({"name": name, "pid": pid, "childCount": child_count})
        return {"apps": apps}

    def _list_frames(self, params):
        """app 的顶层窗口帧。role_name=='frame'；为 0 时接受回退角色集；仍 0 → 空
        （helper 侧收敛为合成树回退，不抛错）。"""
        app = self._find_app(params.get("app"))
        if app is None:
            raise BridgeError(
                "NOT_FOUND",
                "app %r is not registered on the AT-SPI desktop" % (params.get("app"),),
            )
        try:
            count = int(app.get_child_count())
        except Exception:
            count = 0
        children = []
        for i in range(count):
            try:
                child = app.get_child_at_index(i)
            except Exception:
                continue
            if child is None:
                continue
            try:
                role = child.get_role_name() or ""
            except Exception:
                role = ""
            children.append((i, child, role))
        frames = [(i, child, role) for (i, child, role) in children if role == "frame"]
        if not frames:
            frames = [
                (i, child, role)
                for (i, child, role) in children
                if role in FRAME_FALLBACK_ROLES
            ]
        result = []
        for (i, child, role) in frames:
            try:
                title = child.get_name() or ""
            except Exception:
                title = ""
            try:
                child_count = int(child.get_child_count())
            except Exception:
                child_count = 0
            result.append({"index": i, "title": title, "role": role, "childCount": child_count})
        return {"frames": result}

    # ---- 元素注册表 / 读取 ----

    def _new_read(self) -> tuple:
        self._read_seq += 1
        read_id = "r%d" % self._read_seq
        registry: dict = {}
        self._reads[read_id] = registry
        # FIFO 上限，超限弹最旧（被弹出的 readId 元素引用 → NOT_FOUND）。
        while len(self._reads) > ATSPI_REGISTRY_MAX_READS:
            self._reads.popitem(last=False)
        return read_id, registry

    def _lookup(self, element):
        """element = "<readId>:<n>"。NOT_FOUND（注册表未命中）/ ELEMENT_GONE（DEFUNCT|STALE）。"""
        if not isinstance(element, str) or ":" not in element:
            raise BridgeError("INVALID_ARGUMENT", 'element must be a "<readId>:<n>" string')
        read_id, _, n_str = element.rpartition(":")
        try:
            n = int(n_str)
        except ValueError:
            raise BridgeError("INVALID_ARGUMENT", 'element index must be an integer: %r' % (element,))
        read = self._reads.get(read_id)
        if read is None:
            raise BridgeError(
                "NOT_FOUND",
                "read %s is no longer registered (registry keeps %d most recent reads)"
                % (read_id, ATSPI_REGISTRY_MAX_READS),
            )
        acc = read.get(n)
        if acc is None:
            raise BridgeError("NOT_FOUND", "element %d is not in read %s" % (n, read_id))
        # DEFUNCT / STALE → ELEMENT_GONE。
        try:
            states = acc.get_state_set()
            S = self._atspi.StateType
            if states.contains(S.DEFUNCT) or states.contains(S.STALE):
                raise BridgeError(
                    "ELEMENT_GONE",
                    "element %s is defunct or stale; read a fresh tree" % (element,),
                )
        except BridgeError:
            raise
        except Exception:
            pass  # 状态读取失败：继续（不视为 gone）。
        return acc

    def _read_tree(self, params):
        """前序 DFS。maxNodes 停（truncated）；maxDepth 截断（depthTruncated）；
        includeMenus=false 不展开 role=='menu' 子节点；每节点异常 → unreadable 不中断。"""
        app_name = params.get("app")
        app = self._find_app(app_name)
        if app is None:
            raise BridgeError(
                "NOT_FOUND",
                "app %r is not registered on the AT-SPI desktop" % (app_name,),
            )
        try:
            frame_index = int(params.get("frame"))
        except (TypeError, ValueError):
            raise BridgeError("INVALID_ARGUMENT", "frame must be an integer index")
        try:
            max_nodes = int(params.get("maxNodes", 800))
        except (TypeError, ValueError):
            raise BridgeError("INVALID_ARGUMENT", "maxNodes must be an integer")
        try:
            max_depth = int(params.get("maxDepth", 25))
        except (TypeError, ValueError):
            raise BridgeError("INVALID_ARGUMENT", "maxDepth must be an integer")
        details = bool(params.get("details", False))
        include_menus = bool(params.get("includeMenus", False))
        try:
            root = app.get_child_at_index(frame_index)
        except Exception:
            root = None
        if root is None:
            raise BridgeError(
                "ELEMENT_GONE",
                "frame index %d is not an accessible child of app %r" % (frame_index, app_name),
            )
        read_id, registry = self._new_read()
        nodes = []
        stat = {"n": 0, "truncated": False, "depthTruncated": False, "unreadable": 0, "visited": 0}
        # 栈元素 (accessible, depth)；子节点逆序压栈保持前序。
        stack = [(root, 0)]
        while stack:
            if len(nodes) >= max_nodes:
                stat["truncated"] = True
                break
            acc, depth = stack.pop()
            stat["visited"] += 1
            try:
                states = acc.get_state_set()
                role = acc.get_role_name() or ""
                name = acc.get_name() or ""
            except Exception:
                # unreadable：仍注册（n 连续），渲染 `· (unreadable)`，不中断遍历。
                stat["n"] += 1
                n = stat["n"]
                registry[n] = acc
                nodes.append(
                    {
                        "n": n,
                        "role": "",
                        "name": "",
                        "depth": depth,
                        "targetable": False,
                        "unreadable": True,
                    }
                )
                stat["unreadable"] += 1
                self._push_children(acc, depth, stack, stat, max_depth, include_menus)
                continue
            stat["n"] += 1
            n = stat["n"]
            registry[n] = acc
            S = self._atspi.StateType
            targetable = (
                states.contains(S.SHOWING)
                and states.contains(S.VISIBLE)
                and not states.contains(S.DEFUNCT)
                and not states.contains(S.STALE)
                and not states.contains(S.ICONIFIED)
            )
            node = {
                "n": n,
                "role": role,
                "name": name,
                "depth": depth,
                "targetable": targetable,
            }
            if not targetable:
                # reason：取第一个不满足项（offscreen=!SHOWING 或 !VISIBLE；
                # hidden=ICONIFIED；defunct=DEFUNCT|STALE）。
                if not states.contains(S.SHOWING) or not states.contains(S.VISIBLE):
                    node["reason"] = "offscreen"
                elif states.contains(S.ICONIFIED):
                    node["reason"] = "hidden"
                elif states.contains(S.DEFUNCT) or states.contains(S.STALE):
                    node["reason"] = "defunct"
            if details:
                self._enrich(node, acc)
            nodes.append(node)
            self._push_children(acc, depth, stack, stat, max_depth, include_menus)
        return {
            "readId": read_id,
            "nodes": nodes,
            "truncated": stat["truncated"],
            "depthTruncated": stat["depthTruncated"],
            "unreadable": stat["unreadable"],
            "visited": stat["visited"],
        }

    def _push_children(self, acc, depth, stack, stat, max_depth, include_menus):
        """子节点入栈（逆序保前序）。includeMenus=false → 不展开 role=='menu' 子节点
        （menu bar 条目照常显示）。maxDepth 处有子节点 → depthTruncated。"""
        try:
            role = acc.get_role_name() or ""
        except Exception:
            role = ""
        if role == "menu" and not include_menus:
            return
        try:
            child_count = int(acc.get_child_count())
        except Exception:
            child_count = 0
        if child_count <= 0:
            return
        if depth >= max_depth:
            stat["depthTruncated"] = True
            return
        for i in range(child_count - 1, -1, -1):
            try:
                child = acc.get_child_at_index(i)
            except Exception:
                continue
            if child is not None:
                stack.append((child, depth + 1))

    def _enrich(self, node, acc):
        """details=true 附加字段。全部 best-effort：单字段失败不影响其余。"""
        try:
            node["description"] = acc.get_description() or ""
        except Exception:
            node["description"] = ""
        try:
            iface = acc.get_component_iface()
            if iface is not None:
                # 窗口相对矩形（CoordType.WINDOW）：Wayland 下 AT-SPI 给不了全局屏幕
                # 坐标（GTK4/zenity SCREEN 恒 (0,0)；Firefox SCREEN==WINDOW 且为窗口
                # 相对），全局原点由注入层（InputController）在注入时刻加。
                rect = iface.get_extents(self._atspi.CoordType.WINDOW)
                if rect is not None:
                    node["extents"] = {"x": rect.x, "y": rect.y, "w": rect.width, "h": rect.height}
        except Exception:
            pass
        try:
            iface = acc.get_action_iface()
            if iface is not None:
                count = int(iface.get_n_actions())
                names = []
                name_fn = getattr(iface, "get_action_name", None) or getattr(iface, "get_name", None)
                for i in range(count):
                    try:
                        names.append(name_fn(i) or "" if name_fn else "")
                    except Exception:
                        names.append("")
                node["actions"] = names
        except Exception:
            pass
        try:
            preview = None
            value_iface = acc.get_value_iface()
            if value_iface is not None:
                try:
                    v = value_iface.get_current_value()
                    if v is not None:
                        preview = str(v)
                except Exception:
                    preview = None
            if preview is None:
                editable = acc.get_editable_text_iface()
                if editable is not None:
                    try:
                        count = int(editable.get_character_count())
                        text = self._read_text_range(editable, 0, count) or ""
                        preview = text
                    except Exception:
                        preview = None
            if preview is not None:
                if len(preview) > VALUE_PREVIEW_MAX_CHARS:
                    preview = preview[:VALUE_PREVIEW_MAX_CHARS]
                node["value"] = preview
        except Exception:
            pass

    def _release_read(self, params):
        read_id = params.get("readId")
        if not isinstance(read_id, str) or read_id == "":
            raise BridgeError("INVALID_ARGUMENT", "readId must be a non-empty string")
        self._reads.pop(read_id, None)
        return {}

    def _read_text_range(self, iface, start: int, count: int) -> str:
        """经 AtspiText.get_text(start, end) 读文本段（_enrich / _select_text 共用）。

        兼容（at-spi2 2.62.2 实测）：GIR 同时定义 AtspiAccessible.get_text（deprecated
        的 1 参 iface 访问器）与 AtspiText.get_text(start, end)，gi 绑定的实例属性查找
        被前者遮蔽——`iface.get_text(0, n)` 抛
        TypeError("Atspi.Accessible.get_text() takes exactly 1 argument (3 given)")。
        直接调接口类函数绕过遮蔽（同一 C 入口 atspi_text_get_text）；注入的 fake 模块
        无 Text 类（duck-type 单测）或非绑定调用抛 TypeError 时回退绑定调用。
        """
        text_cls = getattr(self._atspi, "Text", None)
        fn = getattr(text_cls, "get_text", None) if text_cls is not None else None
        if fn is not None:
            try:
                return fn(iface, start, count)
            except TypeError:
                pass
        return iface.get_text(start, count)

    # ---- 语义操作 ----

    def _action_names(self, iface, count):
        """动作名列表（best-effort；get_action_name 可能被 shadowed-by=get_name → getattr 回退）。"""
        name_fn = getattr(iface, "get_action_name", None) or getattr(iface, "get_name", None)
        loc_fn = getattr(iface, "get_localized_name", None)
        names = []
        for i in range(count):
            name = None
            if name_fn is not None:
                try:
                    name = name_fn(i)
                except Exception:
                    name = None
            if not name and loc_fn is not None:
                try:
                    name = loc_fn(i)
                except Exception:
                    name = None
            names.append(name or "action%d" % i)
        return names

    def _resolve_action_index(self, iface, action, count):
        """get_action_name 精确 → get_localized_name 精确 → get_action_name 忽略大小写。
        未命中 → -1。"""
        name_fn = getattr(iface, "get_action_name", None) or getattr(iface, "get_name", None)
        loc_fn = getattr(iface, "get_localized_name", None)
        names = []
        local_names = []
        for i in range(count):
            n = None
            if name_fn is not None:
                try:
                    n = name_fn(i)
                except Exception:
                    n = None
            names.append(n)
            ln = None
            if loc_fn is not None:
                try:
                    ln = loc_fn(i)
                except Exception:
                    ln = None
            local_names.append(ln)
        for i in range(count):
            if names[i] == action:
                return i
        for i in range(count):
            if local_names[i] == action:
                return i
        lowered = action.lower()
        for i in range(count):
            if names[i] is not None and names[i].lower() == lowered:
                return i
        for i in range(count):
            if local_names[i] is not None and local_names[i].lower() == lowered:
                return i
        return -1

    def _list_actions(self, params):
        """无 Action 接口 → {actions: []}（不是错误帧）。"""
        acc = self._lookup(params.get("element"))
        iface = acc.get_action_iface()
        if iface is None:
            return {"actions": []}
        try:
            count = int(iface.get_n_actions())
        except Exception:
            return {"actions": []}
        return {"actions": self._action_names(iface, count)}

    def _apply_argument(self, acc, argument):
        """setter 回退链。返回 (applied, message)。argument 非 None。"""
        if isinstance(argument, bool):
            return False, "argument type boolean is not supported by AT-SPI setters"
        if isinstance(argument, (int, float)):
            iface = acc.get_value_iface()
            if iface is not None:
                try:
                    iface.set_current_value(float(argument))
                    return True, None
                except Exception as e:
                    return False, "Value.set_current_value failed: %s" % e
            return False, "element does not implement AtspiValue; numeric argument not applied"
        if isinstance(argument, str):
            iface = acc.get_editable_text_iface()
            if iface is not None:
                try:
                    iface.set_text_contents(argument)
                    return True, None
                except Exception as e:
                    return False, "EditableText.set_text_contents failed: %s" % e
            return False, "element does not implement AtspiEditableText; string argument not applied"
        return False, "argument type %s is not supported by AT-SPI setters" % type(argument).__name__

    def _do_action(self, params):
        """doAction：action 省略 → index 0（invoke 语义）；无 Action 接口 →
        {dispatched: false}（不是错误帧）。argument（可选）：setter 先于 do_action；
        皆不适用 → {dispatched: false} + message 说明未应用。"""
        acc = self._lookup(params.get("element"))
        action = params.get("action")
        argument = params.get("argument")
        iface = acc.get_action_iface()
        if iface is None:
            return {"dispatched": False, "message": "element does not implement AtspiAction"}
        try:
            count = int(iface.get_n_actions())
        except Exception:
            count = 0
        if count <= 0:
            return {"dispatched": False, "message": "element exposes no actions"}
        if action is None:
            idx = 0
        else:
            if not isinstance(action, str) or action == "":
                raise BridgeError("INVALID_ARGUMENT", "doAction requires a non-empty string action")
            idx = self._resolve_action_index(iface, action, count)
            if idx < 0:
                names = self._action_names(iface, count)
                raise BridgeError(
                    "ACTION_NOT_FOUND",
                    "action %r not found; available: %s"
                    % (action, ", ".join(names) if names else "(none)"),
                )
        if argument is not None:
            applied, note = self._apply_argument(acc, argument)
            if not applied:
                return {"dispatched": False, "message": note or "argument not applied"}
        try:
            result = iface.do_action(idx)
        except Exception as e:
            raise BridgeError("BRIDGE_INTERNAL", "do_action failed: %s" % e)
        # do_action 返回 gboolean；FALSE 不是错误帧 → {dispatched: false}。
        return {"dispatched": bool(result)}

    def _get_extents(self, params):
        """WINDOW（窗口相对）坐标 extents。无 Component 接口 →
        UNSUPPORTED_INTERFACE。

        返回的 x/y 是相对窗口原点的坐标，不是全局屏幕坐标：Wayland 下
        AT-SPI 无法提供全局坐标（CoordType.SCREEN 实测不可用——GTK4/zenity
        恒返回 (0,0)，Firefox 的 SCREEN 与 WINDOW 一致且均为窗口相对），
        指针注入所需的全局原点由 InputController 在注入时刻加。
        """
        acc = self._lookup(params.get("element"))
        iface = acc.get_component_iface()
        if iface is None:
            raise BridgeError(
                "UNSUPPORTED_INTERFACE",
                "element does not implement AtspiComponent; extents unavailable",
            )
        try:
            rect = iface.get_extents(self._atspi.CoordType.WINDOW)
        except Exception as e:
            raise BridgeError("UNSUPPORTED_INTERFACE", "get_extents failed: %s" % e)
        if rect is None:
            raise BridgeError("UNSUPPORTED_INTERFACE", "get_extents returned no rectangle")
        return {"x": rect.x, "y": rect.y, "w": rect.width, "h": rect.height}

    def _set_value(self, params):
        """EditableText.set_text_contents；无 editable 有 Value → INVALID_ARGUMENT；
        两者皆无 → {dispatched: false}。不做读回校验。"""
        acc = self._lookup(params.get("element"))
        value = params.get("value")
        if not isinstance(value, str):
            raise BridgeError("INVALID_ARGUMENT", "setValue requires a string value")
        editable = acc.get_editable_text_iface()
        if editable is not None:
            try:
                editable.set_text_contents(value)
            except Exception as e:
                raise BridgeError("BRIDGE_INTERNAL", "set_text_contents failed: %s" % e)
            return {"dispatched": True}
        if acc.get_value_iface() is not None:
            raise BridgeError(
                "INVALID_ARGUMENT",
                "element exposes AtspiValue but not AtspiEditableText; setValue requires an editable text element",
            )
        return {"dispatched": False}

    def _select_text(self, params):
        """Text 接口 → 定位 → set_selection → 校验。失败全部走 error 帧
        （无键盘回退是设计决定）。"""
        acc = self._lookup(params.get("element"))
        text = params.get("text")
        if not isinstance(text, str) or text == "":
            raise BridgeError("INVALID_ARGUMENT", "selectText requires a non-empty string text")
        prefix = params.get("prefix")
        suffix = params.get("suffix")
        if prefix is not None and not isinstance(prefix, str):
            raise BridgeError("INVALID_ARGUMENT", "selectText prefix must be a string")
        if suffix is not None and not isinstance(suffix, str):
            raise BridgeError("INVALID_ARGUMENT", "selectText suffix must be a string")
        prefix = prefix or ""
        suffix = suffix or ""
        selection_type = params.get("selectionType") or "text"
        if selection_type not in ("text", "cursor_before", "cursor_after"):
            raise BridgeError(
                "INVALID_ARGUMENT",
                "selectionType must be one of text|cursor_before|cursor_after",
            )
        iface = acc.get_text_iface()
        if iface is None:
            raise BridgeError(
                "UNSUPPORTED_INTERFACE",
                "element does not implement AtspiText; keyboard fallback is disabled by design",
            )
        try:
            count = int(iface.get_character_count())
            contents = self._read_text_range(iface, 0, count) or ""
        except Exception as e:
            raise BridgeError("BRIDGE_INTERNAL", "reading element text failed: %s" % e)
        idx = _find_occurrence(contents, text, prefix, suffix)
        if idx < 0:
            raise BridgeError("INVALID_ARGUMENT", "selectText: text not found in element contents")
        try:
            if selection_type == "text":
                iface.set_selection(idx, idx + len(text))
                got = iface.get_selection()
                if got is None or int(got.start_offset) != idx or int(got.end_offset) != idx + len(text):
                    raise BridgeError("INVALID_ARGUMENT", "selection verification failed")
            else:
                expect = idx if selection_type == "cursor_before" else idx + len(text)
                iface.set_selection(expect, expect)
                caret = iface.get_caret_offset()
                if caret is None or int(caret) != expect:
                    raise BridgeError("INVALID_ARGUMENT", "selection verification failed")
        except BridgeError:
            raise
        except Exception as e:
            raise BridgeError("BRIDGE_INTERNAL", "selection failed: %s" % e)
        return {"dispatched": True}

    # ---- 分派入口 ----

    def handle(self, command: str, params):
        """纯分派（单测入口）。BridgeError → 调用方转错误帧；其余异常 → BRIDGE_INTERNAL。"""
        handlers = {
            "ping": self._ping,
            "listApps": self._list_apps,
            "listFrames": self._list_frames,
            "readTree": self._read_tree,
            "releaseRead": self._release_read,
            "getExtents": self._get_extents,
            "listActions": self._list_actions,
            "doAction": self._do_action,
            "setValue": self._set_value,
            "selectText": self._select_text,
        }
        handler = handlers.get(command)
        if handler is None:
            raise BridgeError("INVALID_ARGUMENT", "unknown command %r" % (command,))
        if params is None:
            params = {}
        return handler(params)


def main() -> None:
    """主循环：stdin 逐行顺序处理。ready 帧先写；shutdown → 应答后 exit 0。"""
    driver = AtspiDriver()
    ready = {"event": "ready", "atspiVersion": driver.version()}
    sys.stdout.write(json.dumps(ready) + "\n")
    sys.stdout.flush()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            frame = json.loads(line)
        except Exception:
            # 非 JSON 行忽略（与 helper 侧 stdin 循环同风格）。
            continue
        if not isinstance(frame, dict):
            continue
        rid = frame.get("id")
        command = frame.get("command")
        params = frame.get("params")
        if command == "shutdown":
            sys.stdout.write(json.dumps({"id": rid, "ok": True, "result": {}}) + "\n")
            sys.stdout.flush()
            sys.exit(0)
        try:
            result = driver.handle(command, params if isinstance(params, dict) else {})
            sys.stdout.write(json.dumps({"id": rid, "ok": True, "result": result}) + "\n")
        except BridgeError as e:
            sys.stdout.write(
                json.dumps({"id": rid, "ok": False, "error": {"code": e.code, "message": e.message}})
                + "\n"
            )
        except Exception:
            # BRIDGE_INTERNAL，message 带 traceback 首行（实际为末行——异常消息行）。
            tb_lines = [ln for ln in traceback.format_exc().strip().splitlines() if ln.strip()]
            detail = tb_lines[-1] if tb_lines else "unknown bridge error"
            sys.stdout.write(
                json.dumps(
                    {"id": rid, "ok": False, "error": {"code": "BRIDGE_INTERNAL", "message": detail}}
                )
                + "\n"
            )
        sys.stdout.flush()
    # stdin EOF（helper 退出/管道关闭）→ 自行退出，避免孤儿进程。
    sys.exit(0)


if __name__ == "__main__":
    main()
