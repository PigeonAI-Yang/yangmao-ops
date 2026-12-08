"""Replay #1 against a private copy of 8774."""
import json
from pathlib import Path
import sqlite3
from tempfile import mkdtemp

from playwright.sync_api import expect, sync_playwright
from operations import API, DAY, ROOT, isolated_browser, port, request
from role_versions import local_server


def main():
    sample = Path(mkdtemp(prefix="material-handoff-", dir=ROOT / "state"))
    work = sample / "verification.sqlite3"
    with sqlite3.connect((ROOT / "state/ops.sqlite3").as_uri()+"?mode=ro", uri=True) as before, sqlite3.connect(work) as after:
        before.backup(after)
    number = port()
    call = request(number)
    path = f"{API}/role-work"
    with local_server(work, number):
        old = {r["id"]:r for r in call("GET",path)["tasks"] if r["id"]<=6}
        source=old[1]
        assert source["kind"]=="short" and source["state"]=="received"
        refused=[]
        for kind in ("short","article","image","publish","material"):
            response=call("POST",path,{"action":"assign","request_key":"material-check-"+kind,
                "title":source["title"],"kind":kind,"brief":source["brief"],"fact":source["fact"],
                "actor":source["dispatcher"],"assignee":source["assignee"],"recipient":source["recipient"]})
            task_id=max(t["id"] for t in response["tasks"])
            call("POST",path,{"action":"claim","id":task_id,"actor":source["assignee"]})
            if kind!="material":
                detail=call("POST",path,{"action":"deliver","id":task_id,"actor":source["assignee"],
                            "result":source["result"],"artifact":source["artifact"]},409)
                assert "稿件版本" in detail["error"]
                refused.append(kind)
        with sync_playwright() as pw:
            browser,page,base=isolated_browser(pw,number)
            try:
                page.goto(base+f"?date={DAY}&view=work")
                row=page.locator("article").filter(has=page.get_by_role("heading",name=f"#{task_id} · {source['title']}",exact=True))
                expect(row.get_by_text("采集材料",exact=False)).to_be_visible()
                page.get_by_role("textbox",name="我使用的角色名").fill(source["assignee"])
                row.get_by_role("button",name="交付产物").click()
                expect(row.get_by_role("combobox",name="绑定已保存稿版")).to_have_count(0)
                row.get_by_role("textbox",name="核验结果与出处").fill(source["result"])
                if source["artifact"]:
                    row.get_by_role("textbox",name="原件编号或路径").fill(source["artifact"])
                row.get_by_role("button",name=f"交给 {source['recipient']}").click()
                expect(row.get_by_text("待签收",exact=False)).to_be_visible()
                page.get_by_role("textbox",name="我使用的角色名").fill(source["recipient"])
                row.get_by_role("button",name="签收",exact=True).click()
                expect(row.get_by_text("已签收",exact=False)).to_be_visible()
            finally: browser.close()
        rows={t["id"]:t for t in call("GET",path)["tasks"]}
        final=rows[task_id]
        assert final["state"]=="received" and final["kind"]=="material" and final["packages"]==[]
        assert final["result"]==source["result"] and final["artifact"]==source["artifact"]
        assert all(rows[k]==v for k,v in old.items())
        assert call("GET",f"{API}/drafts/{source['fact']}/x/workflow")["versions"]==[]
        assert call("GET",f"{API}/calendar")["entries"]==[]
    report={"original_task":1,"original_kind":"short","replay_kind":"material","replay_task":task_id,
            "result":final["state"],"same_evidence_and_artifact":True,
            "no_draft_or_schedule":True,"legacy_tasks_unchanged":sorted(old),"draft_guards_returning_409":refused,"edge":True}
    receipt=sample/"verification.json"
    receipt.write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf-8")
    print(receipt)
    print(json.dumps(report,ensure_ascii=False))


if __name__=="__main__":
    main()
