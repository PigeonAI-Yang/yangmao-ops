# -*- coding: utf-8 -*-
"""复验：新首屏文案 + x-article 加入共享组（核对 shared profile_lane 口径）。"""
import json
from pathlib import Path
from playwright.sync_api import sync_playwright

BASE = "http://127.0.0.1:8796/?view=browser-routing"
OUT = Path("state") / "br-coo-fix-verify.json"
SHOT = Path(r"J:\Users\yangda01\Temp\br-coo-fix.png")

def main():
    checks = []
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)
        ctx = browser.new_context(viewport={"width": 1280, "height": 1000})
        page = ctx.new_page()
        page.goto(BASE, wait_until="networkidle", timeout=20000)
        page.wait_for_selector("[data-lane='x-article']", timeout=10000)

        body = page.inner_text("body")
        # 新首屏文案：统计与发稿共用同一业务窗、按平台与稿件分标签并行
        checks.append(["hero new copy 共用同一业务窗", "共用同一业务窗" in body])
        checks.append(["hero new copy 分标签并行", "分标签并行" in body])
        checks.append(["hero no stale 发布独占隔离", "发布独占隔离" not in body])
        checks.append(["hero no stale 统计共窗复用", "统计共窗复用" not in body])

        row = page.locator("[data-lane='x-article']")
        # 选中共享窗口 + 填 video-metrics
        row.locator(".br-seg button", has_text="共享窗口").click()
        row.locator("input").fill("video-metrics")
        page.wait_for_timeout(300)
        hint = row.locator(".br-group-hint").inner_text() if row.locator(".br-group-hint").count() else ""
        checks.append(["group hint owner bilibili-metrics", "bilibili-metrics" in hint])

        row.locator("button.br-save").click()
        page.wait_for_selector("[data-lane='x-article'] .br-msg", timeout=10000)
        msg = row.locator(".br-msg").inner_text()
        checks.append(["save success msg 一致", "已保存" in msg and "一致" in msg])
        checks.append(["msg ok kind", row.locator(".br-msg--ok").count() > 0])

        page.screenshot(path=str(SHOT), full_page=False)
        browser.close()

    import urllib.request
    with urllib.request.urlopen("http://127.0.0.1:8789/api/browser-routing", timeout=8) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    xa = next(r for r in data["routes"] if r["lane"] == "x-article")
    cfg = xa.get("configured") or {}
    checks.append(["server strategy shared", cfg.get("strategy") == "shared"])
    checks.append(["server group video-metrics", cfg.get("group") == "video-metrics"])
    checks.append(["server profile_lane owner bilibili-metrics", cfg.get("profile_lane") == "bilibili-metrics"])
    checks.append(["server op swc", xa.get("operational_status") == "shared_workbench_candidate"])

    result = {"checks": checks, "passed": all(c[1] for c in checks),
              "server_xarticle": cfg, "save_msg": msg, "group_hint": hint}
    OUT.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    print("SHOT:", SHOT)

main()