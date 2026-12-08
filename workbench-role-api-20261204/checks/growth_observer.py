"""Product Firefox observer and the real task clock; all page traffic is loopback."""
from contextlib import contextmanager, ExitStack
from datetime import datetime, timedelta
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from http.client import HTTPConnection
import json
from pathlib import Path
import sqlite3
import subprocess
from tempfile import mkdtemp
from threading import Event, Thread
import time
from urllib.parse import urlsplit

from firefox_draft import FIREFOX, listener, wait_for
from operations import ASSETS, BIN, CN, ROOT, port, request

ROOT_POST="/themepost/status/2126000000000000000"
REPLY="/fixturegrow/status/2126000000000000001"
PROFILE="/fixturegrow/with_replies"
NEXT_POST="/freshpost/status/2126000000000000010"
NEXT_PROFILE="/fixturenext/with_replies"
UNKNOWN_POST="/unknownpost/status/2126000000000000020"
ACCOUNT="@ymtuanlive"
TASK="/api/task-admin/relationship_follow"


def fixture(root):
    root.mkdir()
    reader=root/"reader"
    scratch=reader/".scratch"
    scratch.mkdir(parents=True)
    with sqlite3.connect(scratch/"x_executor.sqlite3") as c:
        c.executescript("CREATE TABLE follow_action(id INTEGER PRIMARY KEY, handle TEXT, pressed_at REAL, verdict TEXT); CREATE TABLE meta(key TEXT,value TEXT);")
    profile=root/"fixture-profile"
    profile.mkdir()
    (profile/"prefs.js").write_text("",encoding="utf-8")
    prefs={"network.proxy.type":1,"network.proxy.http":"127.0.0.1","network.proxy.http_port":1,
        "network.proxy.ssl":"127.0.0.1","network.proxy.ssl_port":1,"network.proxy.no_proxies_on":"localhost,127.0.0.1",
        "browser.aboutwelcome.enabled":False,"browser.startup.homepage_override.mstone":"ignore","browser.startup.page":0}
    (profile/"user.js").write_text("".join(f"user_pref({json.dumps(k)}, {json.dumps(v)});\n" for k,v in prefs.items()),encoding="utf-8")
    db=root/"work.sqlite3"
    subprocess.run([BIN,"browser-work","configure","--lane","x-follow","--account",ACCOUNT,
        "--profile",profile,"--db",db],cwd=ROOT,capture_output=True,check=True,timeout=12)
    return db,reader


@contextmanager
def serve(db,reader,origin):
    n=port()
    with subprocess.Popen([BIN,"serve","--daily","--port",str(n),"--db",db,"--reader",reader,"--assets",ASSETS,
        "--growth-live-observer","--firefox-observer",FIREFOX,"--firefox-fixture-origin",origin],
        cwd=ROOT,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,creationflags=subprocess.CREATE_NO_WINDOW) as proc:
        try:
            wait_for(lambda: listener(n) or proc.poll() is not None)
            assert proc.poll() is None,proc.stderr.read().decode() if proc.poll() is not None else ""
            normal=request(n)
            def call(method,path,*args,**kwargs):
                if method=="POST" and "/growth-observation" in path:
                    con=HTTPConnection("127.0.0.1",n,timeout=45)
                    try:
                        body=json.dumps(args[0],ensure_ascii=False).encode() if args else None
                        con.request(method,path,body,{"Content-Type":"application/json"})
                        response=con.getresponse()
                        data=json.loads(response.read())
                        assert response.status==200,data
                        return data
                    finally:
                        con.close()
                return normal(method,path,*args,**kwargs)
            call.process=proc
            yield call
        finally:
            proc.terminate()
            proc.wait(timeout=8)


def main():
    folder=Path(mkdtemp(prefix="growth-browser-observer-",dir=ROOT/"state"))
    selections={mode:fixture(folder/mode) for mode in ("valid","missing_sort","wrong_page","forbidden","hold")}
    db,_=selections["hold"]
    real=ROOT/"state/ops.sqlite3"
    with sqlite3.connect(real.as_uri()+"?mode=ro",uri=True) as original:
        row=original.execute("SELECT * FROM firefox_account_stops WHERE number=1 AND cleared_at IS NULL").fetchone()
    assert row and row[1]==ACCOUNT and row[3]=="rate_limit"
    with sqlite3.connect(db) as c:
        c.execute("INSERT INTO firefox_account_stops VALUES(?,?,?,?,?,?,?,?,?)",row)
    state={"mode":"valid","paths":[]}
    release_unknown=Event()
    activity=datetime.now(CN)-timedelta(hours=2)

    def article(handle,path,body,verified=False,peer=None,at=activity):
        badge='<span data-testid="icon-verified">已认证</span>' if verified else ""
        relation=f'<div data-testid="replyingTo">Replying to <a href="/{peer}">@{peer}</a></div>' if peer else ""
        return f"""<article><div data-testid="User-Name">@{handle} {badge}
            <a href="{path}"><time datetime="{at.isoformat()}">Now</time></a></div>
            {relation}<div data-testid="tweetText">{body}</div></article>"""

    class Page(BaseHTTPRequestHandler):
        def do_GET(self):
            path=urlsplit(self.path).path
            if path=="/favicon.ico":
                self.send_response(204)
                self.end_headers()
                return
            state["paths"].append(path)
            if path==UNKNOWN_POST:
                release_unknown.wait(30)
                return
            if path==ROOT_POST and state["mode"]=="forbidden":
                self.send_response(403)
                self.end_headers()
                return
            if path==ROOT_POST and state["mode"]=="wrong_page":
                self.send_response(302)
                self.send_header("Location","/other")
                self.end_headers()
                return
            root=article("themepost",ROOT_POST,"AI 新模型测试")
            second=article("freshpost",NEXT_POST,"AI 新模型工具")
            if path=="/home":
                main=root+second
                if state["mode"]=="lose_receipt":
                    main+=article("unknownpost",UNKNOWN_POST,"AI 未决线程测试")
            elif path in (ROOT_POST,NEXT_POST):
                sorting=("""
                    <button aria-haspopup="menu" onclick="document.querySelector('[role=menu]').hidden=false">Relevant</button>
                    <div role="menu" hidden><button role="menuitemradio" onclick="this.parentElement.hidden=true;
                     document.querySelector('[aria-haspopup]').setAttribute('aria-pressed','true');
                     document.querySelector('[aria-haspopup]').textContent='Latest'">Latest</button></div>
                    """ if state["mode"]=="valid" else "")
                if path==ROOT_POST:
                    main=sorting+root+article("fixturegrow",REPLY,"好文",True,"themepost")
                    main+=article("fixtureextra","/fixtureextra/status/2126000000000000002","另帖摘要",True)
                else:
                    main=sorting+second+article("fixturegrow","/fixturegrow/status/2126000000000000011","重复候选",True,"freshpost")
                    main+=article("fixturenext","/fixturenext/status/2126000000000000012","另一位候选",True,"freshpost")
            elif path in (PROFILE,NEXT_PROFILE):
                handle=path.split("/")[1]
                uid=987001 if path==PROFILE else 987002
                main=f"""<header><div data-testid="UserName"><span dir="ltr">@{handle}</span></div>
                    <a href="/{handle}/following">Following</a><a href="/{handle}/followers">Followers</a>
                    <button data-testid="{uid}-follow" onclick="fetch('/unexpected-follow',{{method:'POST'}})">Follow</button></header>"""
                main+="".join(article(handle,f"/{handle}/status/{2126000000000001000+i}",
                    "Activity",True,f"peer{i%3}") for i in range(6))
            else:
                main="<p>Different page</p>"
            out=(f"""<!doctype html><meta charset="utf-8">
                <button data-testid="SideNav_AccountSwitcher_Button">{ACCOUNT}</button>
                <main data-testid="primaryColumn">{main}</main>""").encode()
            self.send_response(200)
            self.send_header("Content-Type","text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(out)
        def do_POST(self):
            state["paths"].append("POST "+self.path)
            self.send_response(500)
            self.end_headers()
        def log_message(self,*args): pass

    n=datetime.now(CN); due=(n+timedelta(seconds=35)).replace(second=0,microsecond=0)
    if due<=n+timedelta(seconds=15): due+=timedelta(minutes=1)
    assert due.date()==n.date()
    day=due.date().isoformat()
    observe=f"/api/days/{day}/growth-observation"
    proof={}
    first_paths=["/home",ROOT_POST,PROFILE]
    second_paths=first_paths+["/home",NEXT_POST,NEXT_PROFILE]

    def batch_rows(db):
        with sqlite3.connect(db.resolve().as_uri()+"?mode=ro",uri=True) as c:
            return [json.loads(raw) for raw, in c.execute("SELECT body FROM growth_browser_batches ORDER BY rowid")]

    def no_navigation(paths,db,count=0,seconds=4):
        end=time.monotonic()+seconds
        while time.monotonic()<end:
            assert state["paths"]==paths and len(batch_rows(db))==count,state
            time.sleep(.25)

    def wait_cooldown(receipt):
        barrier=datetime.fromisoformat(receipt["finished_at"])+timedelta(seconds=24)
        time.sleep(max(0,(barrier-datetime.now(CN)).total_seconds())+.2)
        return barrier

    with ExitStack() as cleanup:
        peer=cleanup.enter_context(ThreadingHTTPServer(("127.0.0.1",0),Page))
        t=Thread(target=peer.serve_forever,daemon=True); t.start()
        cleanup.callback(t.join,5); cleanup.callback(peer.shutdown)
        origin=f"http://127.0.0.1:{peer.server_port}"
        db,reader=selections["valid"]
        with serve(db,reader,origin) as call:
            admin=call("GET","/api/task-admin")
            version=next(x["version"] for x in admin["tasks"] if x["id"]=="relationship_follow")
            p=call("POST",TASK,{"action":"set_schedule","at":due.strftime("%H:%M"),"weekday":None,"expected_version":version})
            call("POST",TASK,{"action":"set_enabled","enabled":True,"expected_version":p["version"]})
            def done():
                a=call("GET",TASK+f"/runs?date={day}")
                return a[0] if a and a[0]["finished_at"] else None
            end=time.monotonic()+(due-datetime.now(CN)).total_seconds()+45
            while (run:=done()) is None:
                assert time.monotonic()<end,state["paths"]
                time.sleep(.3)
            obs=run["result"]["browser_observation"]
            assert obs["status"]=="captured" and obs["navigations"]==3,(obs,run)
            assert obs["gaps"]==[{"reason":"reply_context_unconfirmed","count":1}],obs
            assert call("POST",observe)==obs
            assert state["paths"]==["/home",ROOT_POST,PROFILE],state
            raw=(reader/".scratch/workbench-growth-capture.json").read_bytes()
            assert obs["sha256"]==sha256(raw).hexdigest()==run["result"]["growth_evidence"]["sha256"]
            record=json.loads(raw)
            assert record["thread"]["sort"]=="latest_confirmed" and record["replies"][0]["verified"]
            assert record["profiles"]["fixturegrow"]["uid"]=="987001"
            assert len(record["profiles"]["fixturegrow"]["rows"])==6 and run["result"]["counts"]["assigned"]==1,run
            work,=run["result"]["task_ids"]
            path=f"/api/days/{day}/role-work"
            call("POST",path,{"action":"claim","id":work,"actor":"采集"})
            assert call("GET",f"{path}/{work}")["task"]["state"]=="claimed"
            proof["valid"]={"run":run,"observation":obs,"paths":state["paths"].copy(),"claimed_task":work}
            next_path=observe+"/next"
            wait_cooldown(obs)
            no_navigation(first_paths,db,seconds=3)
            call("POST",path,{"action":"record_relationship","id":work,"actor":"采集",
                "observation":{"key":"local-no-action","outcome":"no_action","evidence":"隔离验收，本轮未做账号动作"}})
            call("POST",path,{"action":"deliver","id":work,"actor":"采集","result":"已复核，本轮不新增关注"})
            with sqlite3.connect(reader/".scratch/x_executor.sqlite3") as old:
                old.executemany("INSERT INTO follow_action(handle,pressed_at,verdict) VALUES(?,?,'followed')",
                    [(f"budget{i}",time.time()-i-30) for i in range(20)])
            call("POST",path,{"action":"receive","id":work,"actor":"统筹"})
            no_navigation(first_paths,db,seconds=4)
            with sqlite3.connect(reader/".scratch/x_executor.sqlite3") as old:
                old.execute("DELETE FROM follow_action")
            observed=wait_for(lambda:next((r for r in batch_rows(db) if r["status"]=="captured"),None))
            assert observed["status"]=="captured" and observed["thread"]=="https://x.com"+NEXT_POST,observed
            assert observed["trigger"]=="wall_clock" and observed["previous_capture_sha256"]==obs["sha256"]
            assert str(observed["parent_run"])==run["run_id"],(run,observed)
            assert observed["sha256"]!=obs["sha256"] and observed["policy_version"]==obs["policy_version"]
            assert state["paths"]==second_paths,state
            updated=wait_for(lambda: (v if (v:=done()) and v["result"]["growth_evidence"]["sha256"]==observed["sha256"] else None))
            # Wait for the original clock to consume the new file, without calling a second scheduler.
            assert updated["run_id"]==run["run_id"] and len(updated["result"]["new_task_ids"])==1,updated
            second_task,=updated["result"]["new_task_ids"]
            assert second_task!=work and call("GET",f"{path}/{second_task}")["task"]["relationship"]["target"]=="fixturenext"
            next_key={"actor":"采集","batch_key":observed["batch_key"]}
            assert call("POST",next_path,next_key)==observed
            with sqlite3.connect(db) as c:
                previous=c.execute("SELECT body FROM growth_browser_artifacts WHERE sha256=?",(obs["sha256"],)).fetchone()
                assert previous == (raw,)
            proof["next"]={"active_clock_without_signature_requests":0,"active_clock_at_hourly_quota_requests":0,
                "manual_start_calls_before_second_batch":0,"observation":observed,
                "same_round":updated,"paths":state["paths"].copy(),"prior_raw_preserved":True}
        with serve(db,reader,origin) as call:
            assert call("POST",next_path,next_key)==observed and len(state["paths"])==6
            with sqlite3.connect(db) as c:
                c.execute("INSERT INTO firefox_account_stops VALUES(?,?,?,?,?,?,?,?,?)",row)
            call("POST",path,{"action":"claim","id":second_task,"actor":"采集"})
            call("POST",path,{"action":"deliver","id":second_task,"actor":"采集","result":"已复核，本轮不新增关注"})
            call("POST",path,{"action":"receive","id":second_task,"actor":"统筹"})
            wait_cooldown(observed)
            no_navigation(second_paths,db,count=1)
            blocked=call("POST",next_path,{"actor":"采集","batch_key":"hold-test"})
            assert blocked["status"]=="account_stop" and blocked["navigations"]==0,blocked
            state["mode"]="lose_receipt"
            with sqlite3.connect(db) as c:
                c.execute("DELETE FROM firefox_account_stops WHERE number=1")
            try:
                wait_for(lambda: UNKNOWN_POST in state["paths"])
                pending,=batch_rows(db)[1:]
                assert pending["status"]=="observation_pending" and pending["retry"] is False and pending["trigger"]=="wall_clock",pending
                unknown_key={"actor":"采集","batch_key":pending["batch_key"]}
                call.process.terminate()
                call.process.wait(timeout=8)
            finally:
                release_unknown.set()
            assert state["paths"][-2:]==["/home",UNKNOWN_POST],state
        with serve(db,reader,origin) as call:
            assert call("POST",next_path,unknown_key)==pending and len(state["paths"])==8
            after_loss=call("POST",next_path,{"actor":"采集","batch_key":"after-loss-test"})
            assert after_loss["reason"]=="prior_observation_needs_reconciliation" and len(state["paths"])==8,after_loss
            no_navigation(second_paths+["/home",UNKNOWN_POST],db,count=2)
            assert call("POST",next_path,next_key)==observed
            proof["next"].update(restart_replayed_same_receipt=True,active_hold=blocked,
                lost_receipt={"pending":pending,"next_deferred":after_loss,"paths":state["paths"].copy()})
        for mode,status,paths in [("missing_sort","latest_sort_unconfirmed",["/home",ROOT_POST]),
            ("wrong_page","wrong_page",["/home",ROOT_POST,"/other"]),("forbidden","forbidden",["/home",ROOT_POST]),
            ("hold","account_stop",[])]:
            state.update(mode=mode,paths=[])
            db,reader=selections[mode]
            with serve(db,reader,origin) as call:
                result=call("POST",observe)
                assert result["status"]==status and state["paths"]==paths,(result,state)
                assert not (reader/".scratch/workbench-growth-capture.json").exists()
                assert not call("GET",f"/api/days/{day}/role-work")["tasks"]
                if mode=="hold": assert result["stop"]["id"]==1 and result["navigations"]==0
                if mode=="forbidden":
                    stopped=call("POST",observe)
                    assert stopped["status"]=="account_stop" and stopped["navigations"]==0 and state["paths"]==paths,stopped
                proof[mode]={"result":result,"paths":state["paths"].copy()}
    receipt=folder/"verification.json"
    receipt.write_text(json.dumps({"binary_sha256":sha256(BIN.read_bytes()).hexdigest(),
        "scope":"Firefox via product, ordinary loopback pages, no real X requests",**proof},
        ensure_ascii=False,indent=2),encoding="utf-8")
    print(receipt)


if __name__=="__main__":
    main()
