#!/usr/bin/env python3
"""M4 AT-SPI 桥单测（规格 §7.2）。

策略：AtspiDriver 接受可注入的 atspi 模块（duck-type fake），因此全部命令逻辑
可在无 gi / 无 D-Bus / 无锁屏依赖下测试。fake 复现 libatspi 的对象形状：
desktop → application → frame → 子节点，以及 Component/Action/Value/
EditableText/Text 接口。可选 wire 测试（skipUnless 本机有 gi）spawn 真 bridge.py，
断言 ready 帧 + ping/listApps；锁屏 / a11y bus 不可用时优雅 skip。

运行：python3 -m unittest discover -s tests/atspi -v
"""

import json
import os
import queue
import subprocess
import sys
import threading
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", ".."))
BRIDGE_DIR = os.path.join(REPO, "src", "helper", "atspi")
if BRIDGE_DIR not in sys.path:
    sys.path.insert(0, BRIDGE_DIR)

import bridge  # noqa: E402
from bridge import (  # noqa: E402
    ATSPI_REGISTRY_MAX_READS,
    VALUE_PREVIEW_MAX_CHARS,
    FRAME_FALLBACK_ROLES,
    AtspiDriver,
    BridgeError,
    _find_occurrence,
)


# --------------------------------------------------------------------------
# 惰性 gi 探测（wire 测试门控）
# --------------------------------------------------------------------------
def _real_atspi_available():
    try:
        import gi

        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi  # noqa: F401

        return True
    except Exception:
        return False


HAS_GI = _real_atspi_available()


# --------------------------------------------------------------------------
# duck-type fakes（复现 libatspi 形状）
# --------------------------------------------------------------------------
class FakeStateType:
    """bridge 只做 states.contains(S.X)；哨兵用字符串即可。"""

    DEFUNCT = "DEFUNCT"
    STALE = "STALE"
    SHOWING = "SHOWING"
    VISIBLE = "VISIBLE"
    ICONIFIED = "ICONIFIED"


class FakeCoordType:
    SCREEN = "SCREEN"
    WINDOW = "WINDOW"


class FakeStateSet:
    def __init__(self, *states):
        self._set = set(states)

    def contains(self, state):
        return state in self._set


class FakeRect:
    def __init__(self, x, y, w, h):
        self.x = x
        self.y = y
        self.width = w
        self.height = h


class FakeSelection:
    def __init__(self, start, end):
        self.start_offset = start
        self.end_offset = end


class FakeComponentIface:
    def __init__(self, rect=None, raises=False):
        self._rect = rect
        self._raises = raises
        # 记录收到的坐标类型（CoordType 成员），供「确实传了 WINDOW」断言。
        self.coords = []

    def get_extents(self, coord):
        self.coords.append(coord)
        if self._raises:
            raise RuntimeError("get_extents boom")
        return self._rect


class FakeActionIface:
    def __init__(self, names=None, localized=None, result=True, raises=False):
        self._names = list(names) if names else []
        n = len(self._names)
        if localized is None:
            self._localized = [None] * n
        else:
            self._localized = list(localized) + [None] * max(0, n - len(localized))
        self._result = result
        self._raises = raises
        self.calls = []  # 记录传给 do_action 的 index

    def get_n_actions(self):
        return len(self._names)

    def get_action_name(self, i):
        return self._names[i]

    def get_localized_name(self, i):
        return self._localized[i]

    def do_action(self, idx):
        self.calls.append(idx)
        if self._raises:
            raise RuntimeError("do_action boom")
        return self._result


class FakeValueIface:
    def __init__(self, value=None, raises=False):
        self._value = value
        self._raises = raises
        self.calls = []

    def get_current_value(self):
        return self._value

    def set_current_value(self, v):
        self.calls.append(v)
        if self._raises:
            raise RuntimeError("set_current_value boom")


class FakeEditableIface:
    def __init__(self, text="", raises=False):
        self._text = text
        self._raises = raises
        self.calls = []

    def get_character_count(self):
        return len(self._text)

    def get_text(self, start, count):
        return self._text[start : start + count]

    def set_text_contents(self, s):
        self.calls.append(s)
        if self._raises:
            raise RuntimeError("set_text_contents boom")
        self._text = s


class FakeTextIface:
    """Text 接口。selection_result/caret_result='derive' 时按最近一次
    set_selection 派生（模拟真实回读）；设为具体值可制造校验失败。"""

    def __init__(self, text=""):
        self._text = text
        self.last_selection = None
        self.set_raises = False
        self.text_raises = False
        self.selection_result = "derive"
        self.caret_result = "derive"

    def get_character_count(self):
        if self.text_raises:
            raise RuntimeError("text boom")
        return len(self._text)

    def get_text(self, start, count):
        if self.text_raises:
            raise RuntimeError("text boom")
        return self._text[start : start + count]

    def set_selection(self, start, end):
        if self.set_raises:
            raise RuntimeError("set_selection boom")
        self.last_selection = (start, end)

    def get_selection(self):
        if self.selection_result == "derive":
            if self.last_selection is None:
                return None
            return FakeSelection(*self.last_selection)
        return self.selection_result

    def get_caret_offset(self):
        if self.caret_result == "derive":
            if self.last_selection is None:
                return None
            return self.last_selection[0]
        return self.caret_result


class FakeAccessible:
    def __init__(
        self,
        name="",
        role="",
        pid=100,
        states=("SHOWING", "VISIBLE"),
        children=None,
        component=None,
        action=None,
        value=None,
        editable=None,
        text=None,
        description="",
        raise_on_state=False,
        raise_on_name=False,
    ):
        self._name = name
        self._role = role
        self._pid = pid
        self._states = states if isinstance(states, FakeStateSet) else FakeStateSet(*states)
        self._children = list(children) if children else []
        self._component = component
        self._action = action
        self._value = value
        self._editable = editable
        self._text = text
        self._description = description
        self._raise_on_state = raise_on_state
        self._raise_on_name = raise_on_name

    def get_name(self):
        if self._raise_on_name:
            raise RuntimeError("name boom")
        return self._name

    def get_role_name(self):
        return self._role

    def get_process_id(self):
        return self._pid

    def get_child_count(self):
        return len(self._children)

    def get_child_at_index(self, i):
        if 0 <= i < len(self._children):
            return self._children[i]
        return None

    def get_state_set(self):
        if self._raise_on_state:
            raise RuntimeError("state boom")
        return self._states

    def get_description(self):
        return self._description

    def get_component_iface(self):
        return self._component

    def get_action_iface(self):
        return self._action

    def get_value_iface(self):
        return self._value

    def get_editable_text_iface(self):
        return self._editable

    def get_text_iface(self):
        return self._text


class FakeAtspiModule:
    """注入 AtspiDriver 的假模块。get_version 仅当显式传入才存在。"""

    StateType = FakeStateType
    CoordType = FakeCoordType

    def __init__(self, desktop, get_version=None):
        self._desktop = desktop
        if get_version is not None:
            self.get_version = get_version

    def get_desktop(self, screen):
        return self._desktop


# --------------------------------------------------------------------------
# fixture 构造器
# --------------------------------------------------------------------------
def make_desktop(apps):
    return FakeAccessible(name="desktop", role="desktop", children=apps)


def make_module(apps, get_version=None):
    return FakeAtspiModule(make_desktop(apps), get_version=get_version)


def make_driver(apps, get_version=None):
    return AtspiDriver(atspi=make_module(apps, get_version=get_version))


def make_app(name="zenity", pid=4242, frames=None):
    return FakeAccessible(
        name=name, role="application", pid=pid, states=("SHOWING", "VISIBLE"), children=frames or []
    )


def make_frame(title="A Modal Dialog", role="frame", children=None, **kw):
    return FakeAccessible(
        name=title, role=role, states=("SHOWING", "VISIBLE"), children=children or [], **kw
    )


class BridgeTestBase(unittest.TestCase):
    def assertCode(self, code, fn, *a, **k):
        with self.assertRaises(BridgeError) as cm:
            fn(*a, **k)
        self.assertEqual(cm.exception.code, code)
        return cm.exception

    def read_tree(self, driver, app="zenity", frame=0, **extra):
        params = {"app": app, "frame": frame}
        params.update(extra)
        return driver.handle("readTree", params)

    @staticmethod
    def node_by_name(result, name):
        for n in result["nodes"]:
            if n.get("name") == name:
                return n
        raise AssertionError("node %r not in %r" % (name, [n.get("name") for n in result["nodes"]]))


# --------------------------------------------------------------------------
# _find_occurrence（纯函数）
# --------------------------------------------------------------------------
class TestFindOccurrence(unittest.TestCase):
    def test_first_occurrence(self):
        self.assertEqual(_find_occurrence("hello world", "world", "", ""), 6)

    def test_not_found(self):
        self.assertEqual(_find_occurrence("hello", "world", "", ""), -1)

    def test_prefix_required(self):
        self.assertEqual(_find_occurrence("xx hello yy", "hello", "xx ", ""), 3)

    def test_prefix_mismatch(self):
        self.assertEqual(_find_occurrence("xx hello yy", "hello", "zz ", ""), -1)

    def test_prefix_skips_first_unmatched(self):
        # 首个 'cat' 前无 'x'，第二个前有 → 取第二个。
        self.assertEqual(_find_occurrence("xcat cat", "cat", "x", ""), 1)

    def test_suffix(self):
        self.assertEqual(_find_occurrence("aaa", "a", "", "aa"), 0)

    def test_suffix_mismatch_advances(self):
        # 'ab' 后无 'b' 的首个；start 前进后仍无 → -1。
        self.assertEqual(_find_occurrence("abab", "ab", "", "b"), -1)

    def test_multiple_takes_first_matching(self):
        self.assertEqual(_find_occurrence("cat cat", "cat", "", ""), 0)


# --------------------------------------------------------------------------
# version / ping
# --------------------------------------------------------------------------
class TestVersion(unittest.TestCase):
    def test_returns_tuple_as_list(self):
        d = make_driver([make_app()], get_version=lambda: (2, 44, 0))
        self.assertEqual(d.version(), [2, 44, 0])

    def test_missing_get_version(self):
        d = make_driver([make_app()], get_version=None)
        self.assertEqual(d.version(), [0, 0, 0])

    def test_get_version_raises(self):
        def boom():
            raise RuntimeError("no version")

        d = make_driver([make_app()], get_version=boom)
        self.assertEqual(d.version(), [0, 0, 0])


class TestPing(unittest.TestCase):
    def test_ping_shape(self):
        d = make_driver([make_app()], get_version=lambda: (2, 44, 0))
        res = d.handle("ping", {})
        self.assertEqual(res["atspiVersion"], [2, 44, 0])
        self.assertEqual(res["pid"], os.getpid())

    def test_ping_none_params(self):
        d = make_driver([make_app()])
        res = d.handle("ping", None)
        self.assertIn("atspiVersion", res)


# --------------------------------------------------------------------------
# listApps
# --------------------------------------------------------------------------
class TestListApps(unittest.TestCase):
    def test_apps_enumerated(self):
        a1 = make_app(name="zenity", pid=4242, frames=[make_frame()])
        a2 = make_app(name="firefox", pid=999, frames=[])
        d = make_driver([a1, a2])
        res = d.handle("listApps", {})
        names = [a["name"] for a in res["apps"]]
        self.assertIn("zenity", names)
        self.assertIn("firefox", names)
        zen = next(a for a in res["apps"] if a["name"] == "zenity")
        self.assertEqual(zen["pid"], 4242)

    def test_pid_nonpositive_becomes_minus_one(self):
        a = FakeAccessible(name="ghost", role="application", pid=0)
        d = make_driver([a])
        res = d.handle("listApps", {})
        ghost = next(x for x in res["apps"] if x["name"] == "ghost")
        self.assertEqual(ghost["pid"], -1)

    def test_name_raises_falls_back_empty(self):
        a = FakeAccessible(name="x", role="application", raise_on_name=True)
        d = make_driver([a])
        res = d.handle("listApps", {})
        self.assertEqual(res["apps"][0]["name"], "")


# --------------------------------------------------------------------------
# listFrames
# --------------------------------------------------------------------------
class TestListFrames(BridgeTestBase):
    def test_app_not_found(self):
        d = make_driver([make_app(name="zenity")])
        self.assertCode("NOT_FOUND", d.handle, "listFrames", {"app": "nope"})

    def test_app_empty_name_invalid(self):
        d = make_driver([make_app()])
        self.assertCode("INVALID_ARGUMENT", d.handle, "listFrames", {"app": ""})

    def test_frames_filtered_by_role(self):
        f1 = make_frame(title="Win1")
        f2 = make_frame(title="Win2")
        panel = FakeAccessible(name="Panel", role="panel")
        app = make_app(frames=[f1, f2, panel])
        d = make_driver([app])
        res = d.handle("listFrames", {"app": "zenity"})
        titles = [f["title"] for f in res["frames"]]
        self.assertEqual(titles, ["Win1", "Win2"])
        self.assertEqual(res["frames"][0]["role"], "frame")

    def test_fallback_roles_when_no_frame(self):
        win = FakeAccessible(name="Dlg", role="window")
        app = make_app(frames=[win])
        d = make_driver([app])
        res = d.handle("listFrames", {"app": "zenity"})
        self.assertEqual([f["title"] for f in res["frames"]], ["Dlg"])

    def test_no_frames_empty(self):
        panel = FakeAccessible(name="Panel", role="panel")
        app = make_app(frames=[panel])
        d = make_driver([app])
        res = d.handle("listFrames", {"app": "zenity"})
        self.assertEqual(res["frames"], [])


# --------------------------------------------------------------------------
# readTree：截断 / 深度 / menu 跳过 / unreadable / targetable / details
# --------------------------------------------------------------------------
class TestReadTree(BridgeTestBase):
    def setUp(self):
        self.button = FakeAccessible(
            name="OK", role="push button", states=("SHOWING", "VISIBLE")
        )
        self.label = FakeAccessible(name="Hello", role="label", states=("SHOWING", "VISIBLE"))
        self.frame = make_frame(children=[self.button, self.label])
        self.app = make_app(frames=[self.frame])
        self.d = make_driver([self.app])

    def test_preorder_and_registration(self):
        res = self.read_tree(self.d)
        names = [n["name"] for n in res["nodes"]]
        self.assertEqual(names, ["A Modal Dialog", "OK", "Hello"])
        self.assertEqual([n["n"] for n in res["nodes"]], [1, 2, 3])
        self.assertEqual(res["readId"], "r1")
        self.assertFalse(res["truncated"])
        self.assertFalse(res["depthTruncated"])
        self.assertEqual(res["unreadable"], 0)

    def test_truncation_max_nodes(self):
        res = self.read_tree(self.d, maxNodes=2)
        self.assertEqual(len(res["nodes"]), 2)
        self.assertTrue(res["truncated"])

    def test_no_truncation_when_exact(self):
        res = self.read_tree(self.d, maxNodes=3)
        self.assertEqual(len(res["nodes"]), 3)
        self.assertFalse(res["truncated"])

    def test_max_nodes_invalid(self):
        self.assertCode("INVALID_ARGUMENT", self.read_tree, self.d, maxNodes="abc")

    def test_frame_invalid(self):
        self.assertCode("INVALID_ARGUMENT", self.read_tree, self.d, frame="x")

    def test_frame_out_of_range_element_gone(self):
        self.assertCode("ELEMENT_GONE", self.read_tree, self.d, frame=5)

    def test_app_not_found(self):
        self.assertCode("NOT_FOUND", self.read_tree, self.d, app="nope")

    def test_depth_truncation(self):
        icon = FakeAccessible(name="Icon", role="image")
        self.button._children = [icon]
        res = self.read_tree(self.d, maxDepth=1)
        names = [n["name"] for n in res["nodes"]]
        self.assertNotIn("Icon", names)  # depth 2 不渲染
        self.assertTrue(res["depthTruncated"])

    def test_menu_skipped_by_default(self):
        menu = FakeAccessible(
            name="File", role="menu", states=("SHOWING", "VISIBLE"),
            children=[FakeAccessible(name="Open", role="menu item")],
        )
        self.frame._children = [self.button, menu]
        res = self.read_tree(self.d)
        names = [n["name"] for n in res["nodes"]]
        self.assertIn("File", names)  # menu 节点本身显示
        self.assertNotIn("Open", names)  # 但其子节点不展开

    def test_menu_expanded_with_include_menus(self):
        menu = FakeAccessible(
            name="File", role="menu", states=("SHOWING", "VISIBLE"),
            children=[FakeAccessible(name="Open", role="menu item")],
        )
        self.frame._children = [self.button, menu]
        res = self.read_tree(self.d, includeMenus=True)
        names = [n["name"] for n in res["nodes"]]
        self.assertIn("Open", names)

    def test_unreadable_counted_and_rendered(self):
        broken = FakeAccessible(name="Broken", role="label", raise_on_state=True)
        self.frame._children = [self.button, broken]
        res = self.read_tree(self.d)
        self.assertEqual(res["unreadable"], 1)
        b = self.node_by_name(res, "")  # unreadable 节点 name 渲染为空
        # 找到 unreadable 节点
        unreadable_nodes = [n for n in res["nodes"] if n.get("unreadable")]
        self.assertEqual(len(unreadable_nodes), 1)
        self.assertEqual(unreadable_nodes[0]["role"], "")
        self.assertFalse(unreadable_nodes[0]["targetable"])

    def test_targetable_and_reasons(self):
        c_off = FakeAccessible(name="off", role="label", states=("VISIBLE",))
        c_hid = FakeAccessible(
            name="hid", role="label", states=("SHOWING", "VISIBLE", "ICONIFIED")
        )
        c_def = FakeAccessible(
            name="def", role="label", states=("SHOWING", "VISIBLE", "DEFUNCT")
        )
        c_ok = FakeAccessible(name="ok", role="label", states=("SHOWING", "VISIBLE"))
        self.frame._children = [c_off, c_hid, c_def, c_ok]
        res = self.read_tree(self.d)
        off = self.node_by_name(res, "off")
        self.assertFalse(off["targetable"])
        self.assertEqual(off["reason"], "offscreen")
        hid = self.node_by_name(res, "hid")
        self.assertFalse(hid["targetable"])
        self.assertEqual(hid["reason"], "hidden")
        de = self.node_by_name(res, "def")
        self.assertFalse(de["targetable"])
        self.assertEqual(de["reason"], "defunct")
        ok = self.node_by_name(res, "ok")
        self.assertTrue(ok["targetable"])
        self.assertNotIn("reason", ok)

    def test_details_enrich(self):
        comp = FakeComponentIface(FakeRect(10, 20, 30, 40))
        btn = FakeAccessible(
            name="OK",
            role="push button",
            description="Confirm button",
            component=comp,
            action=FakeActionIface(names=["Click", "Press"]),
            value=FakeValueIface("42"),
        )
        self.frame._children = [btn]
        res = self.read_tree(self.d, details=True)
        node = self.node_by_name(res, "OK")
        self.assertEqual(node["description"], "Confirm button")
        self.assertEqual(node["extents"], {"x": 10, "y": 20, "w": 30, "h": 40})
        self.assertEqual(node["actions"], ["Click", "Press"])
        self.assertEqual(node["value"], "42")
        # details 富化走 CoordType.WINDOW（窗口相对），不是 SCREEN。
        self.assertEqual(comp.coords, ["WINDOW"])

    def test_details_value_from_editable(self):
        btn = FakeAccessible(
            name="Entry", role="text", editable=FakeEditableIface("hello entry")
        )
        self.frame._children = [btn]
        res = self.read_tree(self.d, details=True)
        node = self.node_by_name(res, "Entry")
        self.assertEqual(node["value"], "hello entry")

    def test_details_value_truncated(self):
        long_text = "x" * (VALUE_PREVIEW_MAX_CHARS + 50)
        btn = FakeAccessible(name="Entry", role="text", editable=FakeEditableIface(long_text))
        self.frame._children = [btn]
        res = self.read_tree(self.d, details=True)
        node = self.node_by_name(res, "Entry")
        self.assertEqual(len(node["value"]), VALUE_PREVIEW_MAX_CHARS)

    def test_details_no_iface_fields_absent(self):
        plain = FakeAccessible(name="Plain", role="label")
        self.frame._children = [plain]
        res = self.read_tree(self.d, details=True)
        node = self.node_by_name(res, "Plain")
        self.assertNotIn("extents", node)
        self.assertNotIn("actions", node)


# --------------------------------------------------------------------------
# _lookup（经 getExtents 暴露）：格式校验 / NOT_FOUND / ELEMENT_GONE
# --------------------------------------------------------------------------
class TestLookup(BridgeTestBase):
    def setUp(self):
        self.ok_comp = FakeComponentIface(FakeRect(1, 2, 3, 4))
        self.ok_btn = FakeAccessible(
            name="OK", role="push button", component=self.ok_comp
        )
        self.dead_btn = FakeAccessible(
            name="Dead",
            role="push button",
            states=("SHOWING", "VISIBLE", "DEFUNCT"),
            component=FakeComponentIface(FakeRect(0, 0, 1, 1)),
        )
        self.frame = make_frame(children=[self.ok_btn, self.dead_btn])
        self.d = make_driver([make_app(frames=[self.frame])])
        self.res = self.read_tree(self.d)
        self.read_id = self.res["readId"]

    def el(self, name):
        return "%s:%d" % (self.read_id, self.node_by_name(self.res, name)["n"])

    def test_non_string_element(self):
        self.assertCode("INVALID_ARGUMENT", self.d.handle, "getExtents", {"element": 123})

    def test_missing_colon(self):
        self.assertCode("INVALID_ARGUMENT", self.d.handle, "getExtents", {"element": "r1"})

    def test_non_integer_index(self):
        self.assertCode("INVALID_ARGUMENT", self.d.handle, "getExtents", {"element": "r1:abc"})

    def test_unregistered_read(self):
        self.assertCode("NOT_FOUND", self.d.handle, "getExtents", {"element": "rX:1"})

    def test_index_not_in_read(self):
        self.assertCode("NOT_FOUND", self.d.handle, "getExtents", {"element": "%s:999" % self.read_id})

    def test_defunct_element_gone(self):
        self.assertCode("ELEMENT_GONE", self.d.handle, "getExtents", {"element": self.el("Dead")})

    def test_stale_element_gone(self):
        stale = FakeAccessible(
            name="Stale",
            role="label",
            states=("SHOWING", "VISIBLE", "STALE"),
            component=FakeComponentIface(FakeRect(0, 0, 1, 1)),
        )
        self.frame._children = [stale]
        res = self.read_tree(self.d)
        el = "%s:%d" % (res["readId"], self.node_by_name(res, "Stale")["n"])
        self.assertCode("ELEMENT_GONE", self.d.handle, "getExtents", {"element": el})

    def test_valid_extents(self):
        ext = self.d.handle("getExtents", {"element": self.el("OK")})
        # x/y 语义 = 窗口相对（CoordType.WINDOW），不是全局屏幕坐标。
        self.assertEqual(ext, {"x": 1, "y": 2, "w": 3, "h": 4})

    def test_get_extents_uses_window_coord_type(self):
        """桥必须向 Component.get_extents 传 CoordType.WINDOW：Wayland 下
        SCREEN 拿不到全局坐标（GTK4/zenity 恒 (0,0)；Firefox SCREEN==WINDOW）。"""
        self.d.handle("getExtents", {"element": self.el("OK")})
        self.assertEqual(self.ok_comp.coords, ["WINDOW"])


# --------------------------------------------------------------------------
# 注册表 FIFO 淘汰
# --------------------------------------------------------------------------
class TestRegistryFifo(BridgeTestBase):
    def test_eviction_after_max_reads(self):
        frame = make_frame(children=[], component=FakeComponentIface(FakeRect(0, 0, 100, 100)))
        d = make_driver([make_app(frames=[frame])])
        last = None
        for _ in range(ATSPI_REGISTRY_MAX_READS + 1):
            last = self.read_tree(d)["readId"]
        self.assertEqual(last, "r%d" % (ATSPI_REGISTRY_MAX_READS + 1))
        # 最旧 read 被弹出 → NOT_FOUND
        self.assertCode("NOT_FOUND", d.handle, "getExtents", {"element": "r1:1"})
        # 最新 read 仍存活
        ext = d.handle("getExtents", {"element": "%s:1" % last})
        self.assertEqual(ext, {"x": 0, "y": 0, "w": 100, "h": 100})


# --------------------------------------------------------------------------
# releaseRead
# --------------------------------------------------------------------------
class TestReleaseRead(BridgeTestBase):
    def test_release_makes_lookup_not_found(self):
        d = make_driver([make_app(frames=[make_frame()])])
        res = self.read_tree(d)
        rid = res["readId"]
        out = d.handle("releaseRead", {"readId": rid})
        self.assertEqual(out, {})
        self.assertCode("NOT_FOUND", d.handle, "getExtents", {"element": "%s:1" % rid})

    def test_release_invalid_read_id(self):
        d = make_driver([make_app()])
        self.assertCode("INVALID_ARGUMENT", d.handle, "releaseRead", {"readId": ""})
        self.assertCode("INVALID_ARGUMENT", d.handle, "releaseRead", {"readId": 5})

    def test_release_unknown_read_is_noop(self):
        d = make_driver([make_app()])
        self.assertEqual(d.handle("releaseRead", {"readId": "rX"}), {})


# --------------------------------------------------------------------------
# listActions
# --------------------------------------------------------------------------
class TestListActions(BridgeTestBase):
    def setUp(self):
        self.btn = FakeAccessible(
            name="OK", role="push button", action=FakeActionIface(names=["Click", "Press"])
        )
        self.frame = make_frame(children=[self.btn])
        self.d = make_driver([make_app(frames=[self.frame])])
        self.res = self.read_tree(self.d)
        self.el = "%s:%d" % (self.res["readId"], self.node_by_name(self.res, "OK")["n"])

    def test_action_names(self):
        res = self.d.handle("listActions", {"element": self.el})
        self.assertEqual(res["actions"], ["Click", "Press"])

    def test_no_action_iface_empty(self):
        plain = FakeAccessible(name="Plain", role="label")
        self.frame._children = [plain]
        res = self.read_tree(self.d)
        el = "%s:%d" % (res["readId"], self.node_by_name(res, "Plain")["n"])
        out = self.d.handle("listActions", {"element": el})
        self.assertEqual(out["actions"], [])

    def test_empty_name_falls_back_to_localized_then_index(self):
        act = FakeActionIface(names=["", ""], localized=["Klik", None])
        btn = FakeAccessible(name="B", role="push button", action=act)
        self.frame._children = [btn]
        res = self.read_tree(self.d)
        el = "%s:%d" % (res["readId"], self.node_by_name(res, "B")["n"])
        out = self.d.handle("listActions", {"element": el})
        self.assertEqual(out["actions"], ["Klik", "action1"])


# --------------------------------------------------------------------------
# doAction：name→index 解析 + argument setter 链
# --------------------------------------------------------------------------
class TestDoAction(BridgeTestBase):
    def _driver_with(self, acc):
        frame = make_frame(children=[acc])
        d = make_driver([make_app(frames=[frame])])
        res = self.read_tree(d)
        el = "%s:%d" % (res["readId"], res["nodes"][-1]["n"])
        return d, el

    def test_no_action_iface(self):
        plain = FakeAccessible(name="P", role="label")
        d, el = self._driver_with(plain)
        out = d.handle("doAction", {"element": el})
        self.assertEqual(out, {"dispatched": False, "message": "element does not implement AtspiAction"})

    def test_zero_actions(self):
        btn = FakeAccessible(name="B", role="push button", action=FakeActionIface(names=[]))
        d, el = self._driver_with(btn)
        out = d.handle("doAction", {"element": el})
        self.assertEqual(out, {"dispatched": False, "message": "element exposes no actions"})

    def test_action_none_uses_index_zero(self):
        act = FakeActionIface(names=["Click", "Press"])
        btn = FakeAccessible(name="B", role="push button", action=act)
        d, el = self._driver_with(btn)
        out = d.handle("doAction", {"element": el})
        self.assertEqual(out, {"dispatched": True})
        self.assertEqual(act.calls, [0])

    def test_resolution_exact_localized_caseinsensitive(self):
        act = FakeActionIface(names=["Click", "Press"], localized=["Klik", None])
        btn = FakeAccessible(name="B", role="push button", action=act)
        d, el = self._driver_with(btn)
        # 精确 name
        d.handle("doAction", {"element": el, "action": "Press"})
        self.assertEqual(act.calls[-1], 1)
        # 精确 localized
        d.handle("doAction", {"element": el, "action": "Klik"})
        self.assertEqual(act.calls[-1], 0)
        # 忽略大小写 name
        d.handle("doAction", {"element": el, "action": "click"})
        self.assertEqual(act.calls[-1], 0)
        # 忽略大小写 localized
        d.handle("doAction", {"element": el, "action": "KLik"})
        self.assertEqual(act.calls[-1], 0)

    def test_action_not_found(self):
        act = FakeActionIface(names=["Click"])
        btn = FakeAccessible(name="B", role="push button", action=act)
        d, el = self._driver_with(btn)
        self.assertCode("ACTION_NOT_FOUND", d.handle, "doAction", {"element": el, "action": "Nope"})
        self.assertEqual(act.calls, [])

    def test_action_empty_or_nonstring_invalid(self):
        act = FakeActionIface(names=["Click"])
        btn = FakeAccessible(name="B", role="push button", action=act)
        d, el = self._driver_with(btn)
        self.assertCode("INVALID_ARGUMENT", d.handle, "doAction", {"element": el, "action": ""})
        self.assertCode("INVALID_ARGUMENT", d.handle, "doAction", {"element": el, "action": 5})

    def test_do_action_returns_false(self):
        act = FakeActionIface(names=["Click"], result=False)
        btn = FakeAccessible(name="B", role="push button", action=act)
        d, el = self._driver_with(btn)
        out = d.handle("doAction", {"element": el})
        self.assertEqual(out, {"dispatched": False})

    def test_do_action_raises_bridge_internal(self):
        act = FakeActionIface(names=["Click"], raises=True)
        btn = FakeAccessible(name="B", role="push button", action=act)
        d, el = self._driver_with(btn)
        self.assertCode("BRIDGE_INTERNAL", d.handle, "doAction", {"element": el})

    def test_argument_string_uses_editable(self):
        act = FakeActionIface(names=["Set"])
        ed = FakeEditableIface("old")
        btn = FakeAccessible(name="B", role="push button", action=act, editable=ed)
        d, el = self._driver_with(btn)
        out = d.handle("doAction", {"element": el, "action": "Set", "argument": "new"})
        self.assertEqual(out, {"dispatched": True})
        self.assertEqual(ed.calls, ["new"])
        self.assertEqual(act.calls, [0])

    def test_argument_numeric_uses_value(self):
        act = FakeActionIface(names=["Set"])
        val = FakeValueIface(0)
        btn = FakeAccessible(name="B", role="push button", action=act, value=val)
        d, el = self._driver_with(btn)
        out = d.handle("doAction", {"element": el, "argument": 5})
        self.assertEqual(out, {"dispatched": True})
        self.assertEqual(val.calls, [5.0])

    def test_argument_bool_rejected(self):
        act = FakeActionIface(names=["Set"])
        btn = FakeAccessible(name="B", role="push button", action=act)
        d, el = self._driver_with(btn)
        out = d.handle("doAction", {"element": el, "argument": True})
        self.assertEqual(out["dispatched"], False)
        self.assertIn("boolean", out["message"])
        self.assertEqual(act.calls, [])  # do_action 未被调用

    def test_argument_string_without_editable(self):
        act = FakeActionIface(names=["Set"])
        btn = FakeAccessible(name="B", role="push button", action=act)
        d, el = self._driver_with(btn)
        out = d.handle("doAction", {"element": el, "argument": "str"})
        self.assertEqual(out["dispatched"], False)
        self.assertIn("AtspiEditableText", out["message"])


# --------------------------------------------------------------------------
# getExtents 错误路径
# --------------------------------------------------------------------------
class TestGetExtents(BridgeTestBase):
    def _el(self, acc):
        frame = make_frame(children=[acc])
        d = make_driver([make_app(frames=[frame])])
        res = self.read_tree(d)
        return d, "%s:%d" % (res["readId"], res["nodes"][-1]["n"])

    def test_no_component(self):
        plain = FakeAccessible(name="P", role="label")
        d, el = self._el(plain)
        self.assertCode("UNSUPPORTED_INTERFACE", d.handle, "getExtents", {"element": el})

    def test_get_extents_raises(self):
        acc = FakeAccessible(name="B", role="button", component=FakeComponentIface(raises=True))
        d, el = self._el(acc)
        self.assertCode("UNSUPPORTED_INTERFACE", d.handle, "getExtents", {"element": el})

    def test_get_extents_none(self):
        acc = FakeAccessible(name="B", role="button", component=FakeComponentIface(rect=None))
        d, el = self._el(acc)
        self.assertCode("UNSUPPORTED_INTERFACE", d.handle, "getExtents", {"element": el})


# --------------------------------------------------------------------------
# setValue
# --------------------------------------------------------------------------
class TestSetValue(BridgeTestBase):
    def _el(self, acc):
        frame = make_frame(children=[acc])
        d = make_driver([make_app(frames=[frame])])
        res = self.read_tree(d)
        return d, "%s:%d" % (res["readId"], res["nodes"][-1]["n"])

    def test_non_string_value(self):
        ed = FakeEditableIface("old")
        acc = FakeAccessible(name="E", role="text", editable=ed)
        d, el = self._el(acc)
        self.assertCode("INVALID_ARGUMENT", d.handle, "setValue", {"element": el, "value": 5})

    def test_editable_set(self):
        ed = FakeEditableIface("old")
        acc = FakeAccessible(name="E", role="text", editable=ed)
        d, el = self._el(acc)
        out = d.handle("setValue", {"element": el, "value": "new"})
        self.assertEqual(out, {"dispatched": True})
        self.assertEqual(ed.calls, ["new"])

    def test_editable_raises(self):
        ed = FakeEditableIface("old", raises=True)
        acc = FakeAccessible(name="E", role="text", editable=ed)
        d, el = self._el(acc)
        self.assertCode("BRIDGE_INTERNAL", d.handle, "setValue", {"element": el, "value": "x"})

    def test_value_only_invalid_argument(self):
        acc = FakeAccessible(name="E", role="slider", value=FakeValueIface(0))
        d, el = self._el(acc)
        self.assertCode("INVALID_ARGUMENT", d.handle, "setValue", {"element": el, "value": "x"})

    def test_neither_iface_dispatched_false(self):
        acc = FakeAccessible(name="E", role="label")
        d, el = self._el(acc)
        out = d.handle("setValue", {"element": el, "value": "x"})
        self.assertEqual(out, {"dispatched": False})


# --------------------------------------------------------------------------
# selectText：定位 + prefix/suffix + 校验
# --------------------------------------------------------------------------
class TestSelectText(BridgeTestBase):
    def _el(self, text_iface):
        acc = FakeAccessible(name="T", role="text", text=text_iface)
        frame = make_frame(children=[acc])
        d = make_driver([make_app(frames=[frame])])
        res = self.read_tree(d)
        return d, "%s:%d" % (res["readId"], res["nodes"][-1]["n"])

    def test_text_selection_success(self):
        iface = FakeTextIface("hello world")
        d, el = self._el(iface)
        out = d.handle("selectText", {"element": el, "text": "world"})
        self.assertEqual(out, {"dispatched": True})
        self.assertEqual(iface.last_selection, (6, 11))

    def test_prefix_disambiguates(self):
        iface = FakeTextIface("hello world")
        d, el = self._el(iface)
        out = d.handle("selectText", {"element": el, "text": "world", "prefix": "hello "})
        self.assertEqual(out, {"dispatched": True})

    def test_text_not_found(self):
        iface = FakeTextIface("hello world")
        d, el = self._el(iface)
        self.assertCode("INVALID_ARGUMENT", d.handle, "selectText", {"element": el, "text": "nope"})

    def test_prefix_mismatch_not_found(self):
        iface = FakeTextIface("hello world")
        d, el = self._el(iface)
        self.assertCode(
            "INVALID_ARGUMENT", d.handle, "selectText", {"element": el, "text": "world", "prefix": "zzz"}
        )

    def test_cursor_before(self):
        iface = FakeTextIface("hello world")
        d, el = self._el(iface)
        out = d.handle(
            "selectText", {"element": el, "text": "world", "selectionType": "cursor_before"}
        )
        self.assertEqual(out, {"dispatched": True})
        self.assertEqual(iface.last_selection, (6, 6))

    def test_cursor_after(self):
        iface = FakeTextIface("hello world")
        d, el = self._el(iface)
        out = d.handle(
            "selectText", {"element": el, "text": "world", "selectionType": "cursor_after"}
        )
        self.assertEqual(out, {"dispatched": True})
        self.assertEqual(iface.last_selection, (11, 11))

    def test_selection_verification_failure(self):
        iface = FakeTextIface("hello world")
        iface.selection_result = FakeSelection(0, 0)  # 回读不符
        d, el = self._el(iface)
        self.assertCode("INVALID_ARGUMENT", d.handle, "selectText", {"element": el, "text": "world"})

    def test_caret_verification_failure(self):
        iface = FakeTextIface("hello world")
        iface.caret_result = 999
        d, el = self._el(iface)
        self.assertCode(
            "INVALID_ARGUMENT",
            d.handle,
            "selectText",
            {"element": el, "text": "world", "selectionType": "cursor_before"},
        )

    def test_no_text_iface(self):
        acc = FakeAccessible(name="T", role="label")
        frame = make_frame(children=[acc])
        d = make_driver([make_app(frames=[frame])])
        res = self.read_tree(d)
        el = "%s:%d" % (res["readId"], res["nodes"][-1]["n"])
        self.assertCode("UNSUPPORTED_INTERFACE", d.handle, "selectText", {"element": el, "text": "x"})

    def test_empty_text_invalid(self):
        iface = FakeTextIface("hello")
        d, el = self._el(iface)
        self.assertCode("INVALID_ARGUMENT", d.handle, "selectText", {"element": el, "text": ""})

    def test_bad_selection_type(self):
        iface = FakeTextIface("hello")
        d, el = self._el(iface)
        self.assertCode(
            "INVALID_ARGUMENT",
            d.handle,
            "selectText",
            {"element": el, "text": "hello", "selectionType": "bogus"},
        )

    def test_read_text_raises(self):
        iface = FakeTextIface("hello")
        iface.text_raises = True
        d, el = self._el(iface)
        self.assertCode("BRIDGE_INTERNAL", d.handle, "selectText", {"element": el, "text": "hello"})


# --------------------------------------------------------------------------
# AtspiText.get_text 绑定遮蔽兼容（M4 live 失败根因回归）
# --------------------------------------------------------------------------
class ShadowedIfaceMixin:
    """模拟 at-spi2 2.62 gi 绑定遮蔽：实例绑定 get_text(start, count) 被 deprecated
    AtspiAccessible.get_text（1 参）抢占而抛 TypeError；真实文本只能经模块级
    Text.get_text(iface, start, end) 读到。"""

    def get_text(self, start, count):
        raise TypeError("Atspi.Accessible.get_text() takes exactly 1 argument (3 given)")


class ShadowedEditableIface(ShadowedIfaceMixin, FakeEditableIface):
    pass


class ShadowedTextIface(ShadowedIfaceMixin, FakeTextIface):
    pass


class FakeTextClass:
    """仿 Atspi.Text 接口类：非绑定 get_text(iface, start, end) 直接读 fake 内部
    _text（绕过实例属性遮蔽）。"""

    @staticmethod
    def get_text(iface, start, end):
        return iface._text[start : start + end]


class FakeAtspiModuleWithText(FakeAtspiModule):
    Text = FakeTextClass


class TestTextReadShadowCompat(BridgeTestBase):
    """回归：at-spi2 2.62 绑定下绑定调用 iface.get_text(0, n) 抛 TypeError，桥必须
    经接口类非绑定调用读文本；duck-type fake（无 Text 类）与非绑定调用抛 TypeError
    时回退绑定调用，保持旧绑定兼容。"""

    def _driver_with_text_class(self, apps):
        return AtspiDriver(atspi=FakeAtspiModuleWithText(make_desktop(apps)))

    def test_tree_value_via_unbound_text_class(self):
        entry = FakeAccessible(
            name="Entry", role="text", editable=ShadowedEditableIface("hello entry")
        )
        frame = make_frame(children=[entry])
        d = self._driver_with_text_class([make_app(frames=[frame])])
        res = self.read_tree(d, details=True)
        node = self.node_by_name(res, "Entry")
        self.assertEqual(node["value"], "hello entry")

    def test_select_text_via_unbound_text_class(self):
        iface = ShadowedTextIface("hello world")
        acc = FakeAccessible(name="T", role="text", text=iface)
        frame = make_frame(children=[acc])
        d = self._driver_with_text_class([make_app(frames=[frame])])
        res = self.read_tree(d)
        el = "%s:%d" % (res["readId"], res["nodes"][-1]["n"])
        out = d.handle("selectText", {"element": el, "text": "world"})
        self.assertEqual(out, {"dispatched": True})
        self.assertEqual(iface.last_selection, (6, 11))

    def test_falls_back_to_bound_when_unbound_raises(self):
        class BoundOnlyTextClass:
            @staticmethod
            def get_text(iface, start, end):
                raise TypeError("expected Atspi.Text instance")

        entry = FakeAccessible(
            name="Entry", role="text", editable=FakeEditableIface("bound text")
        )
        frame = make_frame(children=[entry])
        mod = FakeAtspiModule(make_desktop([make_app(frames=[frame])]))
        mod.Text = BoundOnlyTextClass
        d = AtspiDriver(atspi=mod)
        res = self.read_tree(d, details=True)
        node = self.node_by_name(res, "Entry")
        self.assertEqual(node["value"], "bound text")


# --------------------------------------------------------------------------
# handle 分派
# --------------------------------------------------------------------------
class TestHandleDispatch(unittest.TestCase):
    def test_unknown_command(self):
        d = make_driver([make_app()])
        with self.assertRaises(BridgeError) as cm:
            d.handle("nope", {})
        self.assertEqual(cm.exception.code, "INVALID_ARGUMENT")

    def test_all_commands_routed(self):
        d = make_driver([make_app(frames=[make_frame()])])
        # 每个已知命令都可路由（ping 最简）
        self.assertIn("atspiVersion", d.handle("ping", {}))


# --------------------------------------------------------------------------
# 可选 wire 测试：spawn 真 bridge.py（本机有 gi 才跑）
# --------------------------------------------------------------------------
class TestRealBridgeWire(unittest.TestCase):
    @staticmethod
    def _read_json(q, timeout=10.0):
        try:
            line = q.get(timeout=timeout)
        except queue.Empty:
            return None
        if line is None:
            return None
        try:
            return json.loads(line)
        except Exception:
            return None

    @unittest.skipUnless(HAS_GI, "gi.repository.Atspi unavailable (headless / no a11y)")
    def test_ready_ping_listapps_shutdown(self):
        bridge_path = os.path.join(BRIDGE_DIR, "bridge.py")
        proc = subprocess.Popen(
            [sys.executable, bridge_path],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
        )
        q = queue.Queue()

        def reader():
            try:
                for line in proc.stdout:
                    q.put(line)
            except Exception:
                q.put(None)

        threading.Thread(target=reader, daemon=True).start()
        try:
            ready = self._read_json(q)
            if not ready or ready.get("event") != "ready":
                self.skipTest(
                    "bridge did not emit ready frame within timeout "
                    "(locked session / a11y bus unavailable)"
                )
            self.assertIsInstance(ready.get("atspiVersion"), list)

            proc.stdin.write(json.dumps({"id": "1", "command": "ping", "params": {}}) + "\n")
            proc.stdin.flush()
            ping = self._read_json(q)
            self.assertTrue(ping and ping.get("ok"), "ping failed: %r" % (ping,))
            self.assertIsInstance(ping["result"].get("atspiVersion"), list)
            self.assertEqual(ping["result"].get("pid"), proc.pid)

            proc.stdin.write(json.dumps({"id": "2", "command": "listApps", "params": {}}) + "\n")
            proc.stdin.flush()
            apps = self._read_json(q)
            self.assertTrue(apps and apps.get("ok"), "listApps failed: %r" % (apps,))
            self.assertIsInstance(apps["result"].get("apps"), list)

            proc.stdin.write(json.dumps({"id": "3", "command": "shutdown", "params": {}}) + "\n")
            proc.stdin.flush()
            shut = self._read_json(q)
            self.assertTrue(shut and shut.get("ok"), "shutdown failed: %r" % (shut,))
            proc.wait(timeout=5)
        finally:
            if proc.poll() is None:
                proc.kill()
                try:
                    proc.wait(timeout=5)
                except Exception:
                    pass
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                try:
                    if stream is not None:
                        stream.close()
                except Exception:
                    pass


if __name__ == "__main__":
    unittest.main()
