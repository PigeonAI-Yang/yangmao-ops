"""Read real operations in an isolated copy and exercise policy editing in Edge."""
from pathlib import Path
from tempfile import mkdtemp
import json
import sqlite3

from playwright.sync_api import expect, sync_playwright
from operations import ROOT, port, request, isolated_browser
from role_versions import local_server


def main():
    folder=Path(mkdtemp(prefix="workbench-policy-ui-",dir=ROOT/"state"))
    db=folder/"copy.sqlite3"
    with sqlite3.connect((ROOT/"state/ops.sqlite3").as_uri()+"?mode=ro",uri=True) as a,sqlite3.connect(db) as b:
        a.backup(b)
    n=port()
    call=request(n)
    with local_server(db,n):
        tasks={t["id"]:t for t in call("GET","/api/task-admin")["tasks"]}
        for slot in ("video_evening","video_late"):
            rows={p["id"]:p for p in tasks[slot]["platforms"]}
            assert all(rows[p]["configured"] and not rows[p]["live_verified"] for p in ("x","bilibili"))
            assert all(not rows[p]["configured"] and not rows[p]["live_verified"] for p in ("youtube","wechat"))
        api="/api/task-admin/relationship-growth-policy"
        with sync_playwright() as pw:
            browser,page,base=isolated_browser(pw,n)
            try:
                page.goto(base+"?date=2026-11-28")
                expect(page.get_by_role("heading",name="今日业务进展")).to_be_visible()
                expect(page.get_by_text("原台账可见样本",exact=False)).to_be_visible()
                expect(page.get_by_text("取关数据未知",exact=False)).to_be_visible()
                page.get_by_role("button",name="任务管理",exact=True).click()
                expect(page.get_by_text("原作业失败",exact=True).first).to_be_visible()
                panel=page.get_by_role("region",name="增长规则",exact=True)
                panel.get_by_role("button",name="展开编辑").click()
                ratio=panel.get_by_label("最小回复占比",exact=False)
                expect(ratio).to_have_value("60")
                ratio.fill("58")
                panel.get_by_role("button",name="保存规则").click()
                expect(panel.get_by_text("增长规则已保存",exact=False)).to_be_visible()
                assert call("GET",api)["policy"]["min_reply_percent"]==58
                panel.get_by_role("button",name="恢复旧 Bot 初始值").click()
                expect(ratio).to_have_value("60")
                assert call("GET",api)["version"]==2
            finally:
                browser.close()
    out=folder/"verification.json"
    out.write_text(json.dumps({"scope":"Edge preview of a private copy, no platform requests",
        "today_progress_verified":True,"original_artifact_badge_verified":True,"ratio_saved_and_restored":True,
        "correct_metric_registration":rows},ensure_ascii=False,indent=2),encoding="utf-8")
    print(out)


if __name__=="__main__":
    main()
