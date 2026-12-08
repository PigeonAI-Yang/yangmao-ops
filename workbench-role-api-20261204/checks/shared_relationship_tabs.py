"""Open a live fixture draft and statistics tab, then observe both relationships."""
from datetime import datetime, timedelta
from hashlib import sha256
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import mkdtemp
from threading import Thread
from urllib.parse import urlsplit
import json
import sqlite3
import subprocess

from firefox_draft import FIREFOX, listener, wait_for
from operations import ASSETS, BIN, CN, DAY, ROOT, port, request
from video_live_clock import BACKEND, BV, RECEIPT, UID, URL
from growth_observer import ROOT_POST, REPLY, PROFILE

ACCOUNT = "@ymtuanlive"
EDIT = "/compose/articles/edit/382"
WORK = f"/api/days/{DAY}/role-work"
LANES = ("x-article", "bilibili-metrics", "x-follow", "x-unfollow")
COLLECTOR = "采集"


def cli(db,*args):
    proc=subprocess.run([BIN,*map(str,args),"--db",db],cwd=ROOT,capture_output=True,timeout=30)
    assert proc.returncode==0,proc.stderr.decode("utf-8",errors="replace")
    return proc.stdout


def profiles(root):
    root.mkdir()
    db=root/"isolated.sqlite3"
    reader=root/"reader"
    (reader/".scratch").mkdir(parents=True)
    cli(db,"import","--date",DAY)
    for lane in LANES:
        profile=root/lane
        profile.mkdir()
        (profile/"prefs.js").touch()
        prefs={"network.proxy.type":1,"network.proxy.http":"127.0.0.1","network.proxy.http_port":1,
            "network.proxy.ssl":"127.0.0.1","network.proxy.ssl_port":1,"network.proxy.no_proxies_on":"localhost,127.0.0.1",
            "browser.startup.page":0,"browser.startup.homepage_override.mstone":"ignore","browser.aboutwelcome.enabled":False}
        (profile/"user.js").write_text("".join(f"user_pref({json.dumps(k)}, {json.dumps(v)});\n" for k,v in prefs.items()),encoding="utf-8")
        cli(db,"browser-work","configure","--lane",lane,"--profile",profile,
            "--account",UID if lane=="bilibili-metrics" else ACCOUNT)
    return db,reader


def boot(db,reader,origin):
    number=port()
    proc=subprocess.Popen([BIN,"serve","--daily","--db",db,"--reader",reader,"--port",str(number),
        "--assets",ASSETS,"--firefox-observer",FIREFOX,"--firefox-fixture-origin",origin,"--growth-live-observer"],
        cwd=ROOT,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,creationflags=subprocess.CREATE_NO_WINDOW)
    wait_for(lambda:listener(number) or proc.poll() is not None)
    assert proc.poll() is None, proc.stderr.read().decode("utf-8",errors="replace")
    return proc,number


def stop(proc):
    proc.terminate()
    proc.wait(timeout=12)


def configure(call,lane,expected=200):
    return call("POST","/api/browser-routing",{"lane":lane,"engine":"auto","strategy":"shared",
        "profile_lane":"x-article","group":"yangmao-work"},expected)


def task(call,label,kind="publish",mode=None,handle=None):
    actor="统筹" if kind=="publish" else COLLECTOR
    args={"action":"assign","request_key":"shared-relations-"+label,"title":label,"kind":kind,
          "brief":"隔离测试","actor":"统筹","assignee":actor,"recipient":"隔离验收" if kind=="publish" else "统筹"}
    if mode:
        args["relationship"]={"intent":mode,"target":f"https://x.com/{handle}",
                              "source":f"https://x.com/{handle}","rationale":"只读隔离验收"}
    rows=call("POST",WORK,args)["tasks"]
    id=next(r["id"] for r in rows if r["title"]==label)
    call("POST",WORK,{"action":"claim","id":id,"actor":actor})
    return f"{WORK}/{id}",id


def reserve(call,path,lane,handle,code=200):
    return call("POST",path+"/browser",{"action":"reserve","actor":COLLECTOR,
        "lane":lane,"object":"https://x.com/"+handle},code)


def examine(call,path,code=200,actor=COLLECTOR):
    return call("POST",path+"/browser/relationship",{"actor":actor},code)


def observe_growth(number,path):
    con=HTTPConnection("127.0.0.1",number,timeout=40)
    try:
        con.request("POST",path)
        resp=con.getresponse()
        data=json.loads(resp.read())
        assert resp.status==200,data
        return data
    finally:
        con.close()


def main():
    folder=Path(mkdtemp(prefix="shared-relationship-tabs-",dir=ROOT/"state"))
    db,reader=profiles(folder/"active")
    held_db,held_reader=profiles(folder/"held")
    stop_row=None
    with sqlite3.connect((ROOT/"state/ops.sqlite3").as_uri()+"?mode=ro",uri=True) as current:
        stop_row=current.execute("SELECT * FROM firefox_account_stops WHERE number=1 AND cleared_at IS NULL").fetchone()
    assert stop_row and stop_row[1]==ACCOUNT
    seen={"traffic":[],"writes":[],"draft_reads":0,"cookie_readbacks":[]}
    when=(datetime.now(CN)-timedelta(hours=2)).isoformat()

    def article(handle,link,body,peer=None,verified=False):
        badge='<span data-testid="icon-verified">已认证</span>' if verified else ""
        context=f'<div data-testid="replyingTo">Replying to <a href="/{peer}">@{peer}</a></div>' if peer else ""
        return f'<article><div data-testid="User-Name">@{handle} {badge} <a href="{link}"><time datetime="{when}">now</time></a></div>{context}<div data-testid="tweetText">{body}</div></article>'

    def profile(handle,uid,relation,followback=False):
        flag='<span data-testid="userFollowIndicator">Follows you</span>' if followback else ""
        return f"""<header><div data-testid="UserName"><span dir="ltr">@{handle}</span>{flag}</div>
                <a href="/{handle}/following">Following</a><a href="/{handle}/followers">Followers</a>
                <button data-testid="{uid}-{relation}" onclick="fetch('/unexpected-relationship',{{
                  method:'POST'}})">{relation}</button></header>"""

    class Page(BaseHTTPRequestHandler):
        def do_GET(self):
            path=urlsplit(self.path).path
            if path=="/favicon.ico":
                self.send_response(204)
                self.end_headers()
                return
            seen["traffic"].append({"path":path,"at":datetime.now(CN).isoformat()})
            if path in ("/home",ROOT_POST,PROFILE,"/fixturegrow","/fixturereview","/unverifieduser","/uidmismatch"):
                matched = "fixture_login=shared-workbench-only" in self.headers.get("Cookie","")
                seen["cookie_readbacks"].append({"path":path,"matched":matched})
                if not matched:
                    self.send_error(401)
                    return
            if path==EDIT:
                seen["draft_reads"]+=1
                inner=f"""<textarea data-draft-title>Original draft</textarea>
                <div data-draft-body contenteditable="true"><p>守住这行草稿</p></div>
                <div data-draft-cover style="min-height:15px"></div>
                <script>document.querySelector('[data-draft-title]').value='未保存的原标题（加载 {seen["draft_reads"]}）'</script>"""
            elif path==BACKEND:
                inner=f"""<header><a href="https://space.bilibili.com/{UID}">B creator</a></header>
                   <article data-bvid="{BV}"><a href="{URL}">TypingMind</a>
                   <span>播放量</span><span>1248</span></article>"""
            elif path=="/home":
                inner=article("themepost",ROOT_POST,"AI 新模型讨论")
            elif path==ROOT_POST:
                inner='<button aria-pressed="true">Latest</button>'+article("themepost",ROOT_POST,"AI 新模型讨论")
                inner+=article("fixturegrow",REPLY,"好文",peer="themepost",verified=True)
            elif path==PROFILE:
                inner=profile("fixturegrow","987001","follow")
                inner+="".join(article("fixturegrow",f"/fixturegrow/status/{2126000000000001000+i}",
                          "Activity",peer=f"peer{i%3}",verified=True) for i in range(6))
            elif path=="/fixturegrow":
                inner=profile("fixturegrow","987001","follow")
            elif path=="/fixturereview":
                inner=profile("fixturereview","987002","unfollow",True)
            elif path=="/unverifieduser":
                inner=profile("otherhandle","987004","follow")
            elif path=="/uidmismatch":
                inner=profile("uidmismatch","987010","unfollow",True)
            else:
                self.send_error(404)
                return
            out=(f'<!doctype html><meta charset="utf-8"><button data-testid="SideNav_AccountSwitcher_Button">{ACCOUNT}</button>'
                 f'<main data-testid="primaryColumn">{inner}</main>').encode()
            self.send_response(200)
            if path==EDIT:
                self.send_header("Set-Cookie","fixture_login=shared-workbench-only; Path=/; HttpOnly; SameSite=Strict")
            self.send_header("Content-Type","text/html; charset=utf-8")
            self.send_header("Content-Length",str(len(out)))
            self.end_headers()
            self.wfile.write(out)
        def do_POST(self):
            seen["writes"].append(self.path)
            self.send_error(500)
        def log_message(self,*_): pass

    with ThreadingHTTPServer(("127.0.0.1",0),Page) as host:
        process=Thread(target=host.serve_forever,daemon=True)
        process.start()
        try:
            origin=f"http://127.0.0.1:{host.server_port}"
            proc,num=boot(db,reader,origin)
            call=request(num)
            try:
                for lane in LANES[:2]:
                    configure(call,lane)
                draft,_=task(call,"并行期间在编辑的原稿")
                call("POST",draft+"/browser",{"action":"reserve","actor":"统筹","lane":"x-article","object":origin+EDIT})
                assert call("POST",draft+"/browser/draft",{"action":"start","actor":"统筹"})["connected"]
                starting=call("POST",draft+"/browser/draft",{"action":"open","actor":"统筹"})
                assert starting["page"]["type"]=="existing_draft",starting
                assert "未保存的原标题（加载 1）"==starting["page"]["title"],starting
                saved_route=call("GET","/api/browser-routing")
                assert next(r for r in saved_route["routes"] if r["lane"]=="x-article")["active_original_slot"]
                bili=call("POST",f"/api/days/{DAY}/video-metrics/bilibili",{"episode":"2026-11-27","url":URL,
                    "run_key":"with-relations","delivery_receipt":str(RECEIPT)})["receipt"]
                assert bili["platforms"][0]["samples"][0]["value"]==1248,bili
                # Exercise the reported 409 while the group already holds both original tabs.
                for lane in LANES[2:]:
                    after=configure(call,lane)
                    entry=next(r for r in after["routes"] if r["lane"]==lane)
                    assert entry["operational_status"]=="shared_relationship_read_only" and entry["relationship_actions"]=="manual_receipts_only"
                day_today=datetime.now(CN).date().isoformat()
                growth_path=f"/api/days/{day_today}/growth-observation"
                new=observe_growth(num,growth_path)
                assert new["status"]=="captured" and new["navigations"]==3,new
                assert new["platform_actions"]==0 and len(seen["writes"])==0,new
                capture=reader/".scratch/workbench-growth-capture.json"
                assert new["sha256"]==sha256(capture.read_bytes()).hexdigest()

                follow,follow_id=task(call,"候选只读","interaction","follow_candidate","fixturegrow")
                review,review_id=task(call,"关系复核","interaction","unfollow_review","fixturereview")
                reserve(call,follow,"x-follow","fixturereview",409)
                reserve(call,follow,"x-unfollow","fixturegrow",409)
                reserve(call,follow,"x-follow","fixturegrow")
                reserve(call,review,"x-unfollow","fixturereview")
                initial_requests=len(seen["traffic"])
                examine(call,follow,409,actor="外部角色")
                assert len(seen["traffic"])==initial_requests

                follow_result=examine(call,follow)
                review_result=examine(call,review)
                assert follow_result["status"]==review_result["status"]=="observed",(follow_result,review_result)
                assert follow_result["uid"]=="987001" and follow_result["followback"]=="unknown",follow_result
                assert review_result["uid"]=="987002" and review_result["viewer_relationship"]=="following",review_result
                assert review_result["followback"]=="confirmed" and review_result["manual_receipt_required"],review_result
                assert follow_result["managed_tab"]["context"]==new["managed_tab"]["context"],(follow_result,new)
                assert set(t["window"] for t in (starting["managed_tab"],bili["result"]["managed_tab"],
                    follow_result["managed_tab"],review_result["managed_tab"]))=={starting["managed_tab"]["window"]}
                assert len({t["context"] for t in (starting["managed_tab"],bili["result"]["managed_tab"],
                    follow_result["managed_tab"],review_result["managed_tab"])})==4
                follow_again=examine(call,follow)
                assert follow_again["navigations"]==0 and follow_again["managed_tab"]["reused"],follow_again
                assert len(seen["traffic"])==initial_requests+2
                with sqlite3.connect(db) as con:
                    assert con.execute("SELECT COUNT(*) FROM relationship_observations").fetchone()[0]==0
                    assert con.execute("SELECT COUNT(*) FROM relationship_browser_reads").fetchone()[0]==2
                ledger=call("GET",review)["task"]["relationship"]
                assert ledger["browser_observation"]==review_result and ledger["followback"]=="unknown" and ledger["operation"]=="human_only",ledger

                end_draft=call("POST",draft+"/browser/draft",{"action":"observe","actor":"统筹"})
                assert end_draft["page"]["title"]==starting["page"]["title"] and seen["draft_reads"]==1,end_draft
                assert end_draft["managed_tab"]["context"]==starting["managed_tab"]["context"]
                assert call("GET",draft+"/browser")["reservation"]["state"]=="attached"
                visited=[r for r in seen["traffic"] if r["path"] in (PROFILE,"/fixturegrow","/fixturereview")]
                assert all((datetime.fromisoformat(b["at"])-datetime.fromisoformat(a["at"])).total_seconds()>3.8
                          for a,b in zip(visited,visited[1:])),visited

                # Release the earlier candidate’s logical reservation, then
                # verify that reusing its owned tab is still bound to the next case.
                call("POST",follow+"/browser",{"action":"release","actor":COLLECTOR,"result":"no_action","evidence":"隔离只读完成"})
                wrong,_=task(call,"错页反例","interaction","follow_candidate","unverifieduser")
                reserve(call,wrong,"x-follow","unverifieduser")
                wrong_result=examine(call,wrong)
                assert wrong_result["status"]=="profile_unconfirmed" and "viewer_relationship" not in wrong_result,wrong_result
                assert call("GET",wrong)["task"]["relationship"]["browser_observation"] is None
                call("POST",wrong+"/browser",{"action":"release","actor":COLLECTOR,"result":"no_action","evidence":"隔离错页停止"})
                uid_case,uid_id=task(call,"同名UID变更反例","interaction","follow_candidate","uidmismatch")
                with sqlite3.connect(db) as con:
                    con.execute("INSERT INTO relationship_rounds VALUES(?,?,?,?,?,?)",
                        (DAY,"follow_candidate","fixture-reviewed-uid",0,"partial",
                         json.dumps({"assigned":[{"target":"uidmismatch","uid":"987009","task":uid_id}]})))
                reserve(call,uid_case,"x-follow","uidmismatch")
                wrong_uid=examine(call,uid_case)
                assert wrong_uid["status"]=="uid_mismatch" and wrong_uid["expected_uid"]=="987009",wrong_uid
                assert "followback" not in wrong_uid and call("GET",uid_case)["task"]["relationship"]["browser_observation"] is None
                assert not seen["writes"] and seen["draft_reads"]==1
                assert seen["cookie_readbacks"] and all(r["matched"] for r in seen["cookie_readbacks"])
            finally:
                stop(proc)

            proc,num=boot(held_db,held_reader,origin)
            call=request(num)
            try:
                for lane in ("x-article","x-follow","x-unfollow"):
                    configure(call,lane)
                cases=[]
                for label,mode,handle,lane in (("候选被停","follow_candidate","fixturegrow","x-follow"),
                                               ("复核被停","unfollow_review","fixturereview","x-unfollow")):
                    path,_=task(call,label,"interaction",mode,handle)
                    reserve(call,path,lane,handle)
                    cases.append(path)
                with sqlite3.connect(held_db) as con:
                    con.execute("INSERT INTO firefox_account_stops VALUES(?,?,?,?,?,?,?,?,?)",stop_row)
                before_hold=list(seen["traffic"])
                holds=[examine(call,path) for path in cases]+[observe_growth(num,growth_path)]
                assert all(r["status"]=="account_stop" and r["stop"]["id"]==1 and r["navigations"]==0
                           and not r["tab_opened"] and "managed_tab" not in r for r in holds),holds
                assert seen["traffic"]==before_hold and not (held_db.parent/"x-article/yangmao-shared-window.lock").exists()
                assert not (held_reader/".scratch/workbench-growth-capture.json").exists()
            finally:
                stop(proc)
        finally:
            host.shutdown()
            process.join(timeout=5)

    evidence=folder/"verification.json"
    evidence.write_text(json.dumps({"binary_sha256":sha256(BIN.read_bytes()).hexdigest(),
        "scope":"isolated Firefox window; approved same-origin read-only pages; zero actual platform requests",
        "draft_before":starting,"draft_after":end_draft,"other_business_bilibili":bili,
        "growth":new,"follow_case":follow_result,"review_case":review_result,"follow_reuse":follow_again,
        "wrong_page":wrong_result,"wrong_uid":wrong_uid,"same_account_hold":holds,"human_records_added":0,
        "paths":seen["traffic"],"shared_cookie_readbacks":seen["cookie_readbacks"],"write_requests":seen["writes"]},ensure_ascii=False,indent=2),encoding="utf-8")
    print(evidence)


if __name__=="__main__":
    main()
