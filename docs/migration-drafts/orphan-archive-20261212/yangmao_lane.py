# -*- coding: utf-8 -*-
"""lane context 帮助库(item 250,sync 版):单实例多 context 契约的客户端实现。

契约:受管 Chrome 单实例(默认 9368),每 lane 一个独立 browser context,
sentinel 标签页 about:blank#yangmao-lane-<lane> 承载 lane 身份。
find-or-create 幂等;批结束调用方负责关闭 lane 窗口页(关 target 不毁存储)。

不拉浏览器:实例不在即抛 LaneAttachError,保活看门狗是唯一拉起者。
"""

SENTINEL_PREFIX = "about:blank#yangmao-lane-"


class LaneAttachError(RuntimeError):
    pass


def sentinel_url(lane: str) -> str:
    return f"{SENTINEL_PREFIX}{lane}"


def lane_of_url(url: str):
    if url and url.startswith(SENTINEL_PREFIX):
        return url[len(SENTINEL_PREFIX):]
    return None


def find_sentinel(context):
    for page in context.pages:
        if lane_of_url(page.url):
            return page
    return None


def acquire_lane(browser, lane: str):
    """在已连接的 sync playwright browser 上按 lane 取专属 context。不存在则创建并放 sentinel。"""
    for context in browser.contexts:
        sentinel = find_sentinel(context)
        if sentinel and lane_of_url(sentinel.url) == lane:
            return context, sentinel, False
    context = browser.new_context(viewport={"width": 1280, "height": 900})
    sentinel = context.new_page()
    try:
        sentinel.goto(sentinel_url(lane), wait_until="commit", timeout=10000)
    except Exception:
        pass  # about:blank commit 语义在部分版本抛错,URL 已设定即可
    return context, sentinel, True


def connect_lane(pw, endpoint: str, lane: str):
    """连接实例并 acquire lane。实例不在抛 LaneAttachError,绝不自拉浏览器。"""
    try:
        browser = pw.chromium.connect_over_cdp(endpoint, timeout=8000)
    except Exception as exc:
        raise LaneAttachError(
            f"受管 Chrome 不在 {endpoint}({exc.__class__.__name__}):由保活看门狗负责拉起,脚本不自拉浏览器"
        ) from exc
    context, sentinel, created = acquire_lane(browser, lane)
    return browser, context, sentinel, created
