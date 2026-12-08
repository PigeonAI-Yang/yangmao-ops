"""Current approved draft and verified receipt flow; all writes in an SQLite copy."""
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import mkdtemp
import json
import sqlite3
import time

from playwright.sync_api import expect, sync_playwright
from operations import ROOT, DAY, API, SECOND, request, port, isolated_browser, create, review, png
from role_versions import local_server


def main():
    sample=Path(mkdtemp(prefix="manual-x-handoff-",dir=ROOT/"state"))
    db=sample/"ops.sqlite3"
    # This name in an isolated directory is not the actual daily database.
    with sqlite3.connect((ROOT/"state/ops.sqlite3").as_uri()+"?mode=ro",uri=True) as source, sqlite3.connect(db) as copy:
        source.backup(copy)
    number=port()
    call=request(number)
    endpoint=lambda channel:f"{API}/drafts/{SECOND}/{channel}/x-handoff/1"
    with local_server(db,number):
        short=endpoint("x")
        article=endpoint("x_article")
        pack=call("GET",f"{API}/drafts/{SECOND}/x/prefill/1")
        assert pack["body"] and pack["title"].startswith("Raycast")
        assert call("GET",short)["editor"]=="https://x.com/compose/post"
        assert call("GET",article)["editor"]=="https://x.com/compose/articles"
        a=call("POST",short,{"action":"prepare"})
        assert a==call("POST",short,{"action":"prepare"})
        assert a["receipt"]["approved_fingerprint"]==pack["fingerprint"]
        due=(datetime.now(timezone.utc)+timedelta(seconds=4)).isoformat()
        call("POST",short,{"action":"schedule","at":due,"platform_evidence":"没有放行"},status=409)
        call("POST",short,{"action":"report","url":"https://x.com/ymtuanlive/status/2126999999999999991"},status=409)
        work=f"{API}/role-work"
        case="隔离短帖放行验收"
        tasks=call("POST",work,{"action":"assign","kind":"short","request_key":"short:release-fixture","title":case,
            "brief":"回放，不尝试真实排期","actor":"统筹","assignee":"夹具写手","recipient":"夹具负责人","fact":SECOND})["tasks"]
        task=next(t["id"] for t in tasks if t["title"]==case)
        call("POST",work,{"action":"claim","actor":"夹具写手","id":task})
        call("POST",work,{"action":"deliver","actor":"夹具写手","id":task,"result":"已审定的隔离样本","binding":{
            "fact":SECOND,"channel":"x","revision":1}})
        call("POST",work,{"action":"receive","actor":"夹具负责人","id":task,"package":1})
        authorize={"action":"authorize_schedule","at":due,"actor":"夹具负责人","evidence":"仅测试的明确授权"}
        call("POST",short,{**authorize,"actor":"错人"},status=409)
        gate=call("POST",short,authorize)["receipt"]["schedule_authorization"]
        assert gate["role_task"]==task and gate["target_at"]==due
        call("POST",short,authorize,status=409)
        call("POST",short,{"action":"schedule","at":due,"platform_evidence":"尚未开始"},status=409)
        pending=call("POST",short,{"action":"begin_schedule"})
        assert pending["receipt"]["state"]=="schedule_reconciliation_required"
        assert call("GET",short)==pending
        call("POST",short,{"action":"begin_schedule"},status=409)
        unknown=call("POST",short,{"action":"schedule_unknown","evidence":"隔离：原生排期回执未见"})
        assert unknown["receipt"]["state"]=="schedule_reconciliation_required" and call("GET",short)==unknown
        call("POST",short,{**authorize,"at":(datetime.now(timezone.utc)+timedelta(minutes=2)).isoformat()},status=409)
        call("POST",short,{"action":"schedule","at":due},status=409)
        call("POST",short,{"action":"schedule","at":(datetime.now(timezone.utc)+timedelta(minutes=2)).isoformat(),
                          "platform_evidence":"时刻不符"},status=409)
        p=call("POST",short,{"action":"schedule","at":due,"platform_evidence":"隔离：原生排期列表读回同一稿及目标时刻"})
        assert p["receipt"]["state"]=="platform_schedule_reported" and p["receipt"]["published_at"] is None
        assert p["receipt"]["planned_at"]==due
        url="https://x.com/ymtuanlive/status/2126999999999999991"
        call("POST",short,{"action":"report","url":url.replace("ymtuanlive","other")},status=400)
        p=call("POST",short,{"action":"report","url":url+"?s=20"})
        assert p==call("POST",short,{"action":"report","url":url})
        assert p["receipt"]["url"]==url and p["receipt"]["state"]=="reported"
        assert not any(e["url"]==url for day in call("GET","/api/timeline") for e in day["publications"])
        current=datetime.now(timezone.utc).isoformat()
        proof={"schema_version":"pyaireader.read_result.v1","url":url,"final_url":url,"success":True,
            "author":"@ymtuanlive","published_at_utc":current,"fetched_at":current,"title":pack["title"],
            "clean_text":pack["body"]}
        call("POST",short,{"action":"readback","observation":{**proof,"clean_text":"wrong draft"}},status=409)
        call("POST",short,{"action":"readback","observation":{**proof,"clean_text":pack["body"]+" 另一篇"}},status=409)
        call("POST",short,{"action":"readback","observation":{**proof,"published_at_utc":
            (datetime.fromisoformat(due)-timedelta(seconds=2)).isoformat()}},status=409)
        time.sleep(max(0,(datetime.fromisoformat(due)-datetime.now(timezone.utc)).total_seconds())+.05)
        current=datetime.now(timezone.utc).isoformat()
        proof.update(published_at_utc=current,fetched_at=current)
        verified=call("POST",short,{"action":"readback","observation":proof})
        assert verified["receipt"]["state"]=="verified" and verified["receipt"]["published_at"]==current
        assert verified["receipt"]["planned_at"]==due
        assert len([e for day in call("GET","/api/timeline") for e in day["publications"] if e["url"]==url])==1

        cover,opening,ending=[call("POST",f"{API}/media/{SECOND}",png(color),mime="image/png")["id"]
            for color in ((255,0,0),(0,255,0),(0,0,255))]
        create(call,SECOND,"x_article","隔离长文",layout={"cover":cover,"images":[
            {"media":opening,"after":0,"alt":"开头"},
            {"media":ending,"after":2,"alt":"第二段后"}]})
        review(call,SECOND,"x_article","approve")
        call("POST",article,{"action":"prepare"},status=409)
        review(call,SECOND,"x_article","approve_layout")
        assert call("POST",article,{"action":"prepare"})["receipt"]["state"]=="prepared"
        call("POST",article,{"action":"report","url":url},status=409)
        article_url=url[:-1]+"2"
        call("POST",article,{"action":"report","url":article_url})
        article_pack=call("GET",f"{API}/drafts/{SECOND}/x_article/prefill/1")
        current=datetime.now(timezone.utc).isoformat()
        article_proof={**proof,"url":article_url,"final_url":article_url,"title":article_pack["title"],
            "clean_text":article_pack["body"],"published_at_utc":current,"fetched_at":current}
        partial=call("POST",article,{"action":"readback","observation":article_proof})["receipt"]
        assert partial["state"]=="text_verified_media_pending" and partial["text_verified"] is True
        event=next(e for day in call("GET","/api/timeline") for e in day["publications"] if e["url"]==article_url)
        assert event["media_check"]=="pending" and "平台配图待核" in event["excerpt"]
        with sync_playwright() as pw:
            browser,page,base=isolated_browser(pw,number)
            try:
                page.goto(f"{base}?date={DAY}&fact={SECOND}&channel=x&view=handoff&revision=1")
                section=page.get_by_label("专用 Firefox 人工交接")
                expect(section.get_by_text("实发已核",exact=True)).to_be_visible()
                expect(section.get_by_role("link",name="打开 X 编辑器",exact=False)).to_have_count(0)
                expect(section.get_by_role("link",name="查看原帖",exact=False)).to_have_attribute("href",url)
            finally:
                browser.close()
    out={"scope":"copied real approved short post; local synthetic readback; no platform call",
        "short_editor":a["editor"],"article_editor":"https://x.com/compose/articles",
        "same_version_idempotent":True,"wrong_account_rejected":True,"wrong_copy_rejected":True,
        "article_review_required":True,"unique_platform_post_id":True,"receipt":verified["receipt"],
        "illustrated_article_without_media_evidence":partial["state"],"edge":True}
    proof_path=sample/"verification.json"
    proof_path.write_text(json.dumps(out,ensure_ascii=False,indent=2),encoding="utf-8")
    print(proof_path)


if __name__=="__main__":
    main()
