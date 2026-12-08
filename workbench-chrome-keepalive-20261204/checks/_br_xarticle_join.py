# -*- coding: utf-8 -*-
"""真实页面办理：x-article 加入既有 video-metrics 组（B 组）。
验证①发布行实际状态文案、②shared profile_lane 自动取组 owner。"""
import json
from pathlib import Path
from playwright.sync_api import sync_playwright

BASE = "http://127.0.0.1:8796/?view=browser-routing"
OUT = Path("state") / "br-xarticle-join-verify.json"
SHOT = Path(r"J:\Users\yangda01\Temp\br-xarticle-join.png")

def main():
    checks = []
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)
        ctx = browser.new_context(viewport={"width": 1280, "height": 1000})
        page = ctx.new_page()
        page.goto(BASE, wait_until="networkidle", timeout=20000)
        page.wait_for_selector("[data-lane='x-article']", timeout=10000)

        row = page.locator("[data-lane='x-article']")

        # ①发布行：x-article 当前为 exclusive_policy + active_slot False → 「当前：独占专窗」
        note = row.locator(".br-publish-note").inner_text()
        checks.append(["publish note present", True])
        checks.append(["current shows 独占专窗 (not fixed 专窗)", "独占专窗" in note])
        checks.append(["target marked 推荐未生效", "推荐" in note and "未生效" in note])
        # 不应再出现旧的固定「当前：专窗／尚未接入」
        checks.append(["no stale 尚未接入 in current", "当前：**专窗" not in note and "只锁本稿标签，尚未接入" not in note.split("目标")[0]])

        # 分组标题不再是「发布独占窗口」
        body = page.inner_text("body")
        checks.append(["group title 发布类业务", "发布类业务" in body])
        checks.append(["no stale 发布独占窗口 title", "发布独占窗口" not in body])

        # ②共享组：选「共享窗口」，填 video-metrics → 提示绑定 owner bilibili-metrics
        seg_shared = row.locator(".br-seg button", has_text="共享窗口")
        seg_shared.click()
        group_input = row.locator("input")
        group_input.fill("video-metrics")
        page.wait_for_timeout(300)
        hint = row.locator(".br-group-hint").inner_text() if row.locator(".br-group-hint").count() else ""
        checks.append(["group hint shows owner bilibili-metrics", "bilibili-metrics" in hint])

        # 保存（真实写入）
        save_btn = row.locator("button.br-save")
        save_btn.click()
        # 等待行内反馈
        page.wait_for_selector("[data-lane='x-article'] .br-msg", timeout=10000)
        msg = row.locator(".br-msg").inner_text()
        msg_ok = row.locator(".br-msg--ok").count() > 0
        checks.append(["save success msg", "已保存" in msg and "一致" in msg])
        checks.append(["msg is ok kind", msg_ok])

        # 回读该行当前配置文案含共享窗口/组
        cur = row.locator(".br-current").inner_text() if row.locator(".br-current").count() else ""
        checks.append(["current config shows 共享窗口", "共享窗口" in cur])
        checks.append(["current config shows 组 video-metrics", "video-metrics" in cur])

        page.screenshot(path=str(SHOT), full_page=True)
        browser.close()

    # 服务端权威回读：x-article 必须 shared/video-metrics/owner=bilibili-metrics
    import urllib.request
    with urllib.request.urlopen("http://127.0.0.1:8789/api/browser-routing", timeout=8) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    xa = next(r for r in data["routes"] if r["lane"] == "x-article")
    cfg = xa.get("configured") or {}
    checks.append(["server strategy shared", cfg.get("strategy") == "shared"])
    checks.append(["server group video-metrics", cfg.get("group") == "video-metrics"])
    checks.append(["server profile_lane is OWNER bilibili-metrics (not x-article)", cfg.get("profile_lane") == "bilibili-metrics"])
    checks.append(["server op shared_workbench_candidate", xa.get("operational_status") == "shared_workbench_candidate"])

    result = {"checks": checks, "passed": all(c[1] for c in checks),
              "server_xarticle": cfg, "op": xa.get("operational_status"),
              "publish_note": note, "group_hint": hint, "save_msg": msg}
    OUT.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    print("SHOT:", SHOT)

main()