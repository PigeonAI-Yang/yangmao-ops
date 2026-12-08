"""Run the actual publish-role editor/upload/reopen path against original OCRia assets."""
from base64 import b64decode
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from html.parser import HTMLParser
from pathlib import Path
from tempfile import mkdtemp
from threading import Event
import json
import re
import sqlite3
import subprocess
import sys
import time

from playwright.sync_api import expect, sync_playwright
from article_delivery import ASSETS, BIN, EDIT, FIREFOX, PREVIEW, SHORT, listener, platform, wait_for
from firefox_draft import close_fixture_window
from operations import CN, DAY, ROOT, isolated_browser, port, request


def digest(payload):
    return sha256(payload).hexdigest()


def normalized(text):
    return text.replace("\xa0", " ").replace("\u202f", " ").strip()


def read_source(source):
    title, body = source.split("\n", 1)
    rows = []
    token = re.compile(r"\[([^\]]+)\]\((https?://[^)]+)\)|\*\*(.+?)\*\*|" + chr(96) + "([^" + chr(96) + "]+)" + chr(96) + r"|\*([^*]+)\*")
    for block in re.split(r"\n\s*\n", body.strip()):
        lines = block.splitlines()
        if all(line.startswith("- ") for line in lines):
            items = [("ul", line[2:]) for line in lines]
        elif block.startswith("### "):
            items = [("h3", block[4:])]
        elif block.startswith("## "):
            items = [("h2", block[3:])]
        elif block=="---":
            items = [("hr", "")]
        else:
            items = [("p", block)]
        for kind, value in items:
            marks = []
            def visible(match):
                label, href, bold, code, em = match.groups()
                if label is not None:
                    marks.append(("link", label, href))
                    return label
                kind, piece = ("strong",bold) if bold is not None else ("code",code) if code is not None else ("em",em)
                marks.append((kind, piece, None))
                return piece
            rows.append({"kind":kind,"text":normalized(token.sub(visible,value)),"marks":marks})
    return title.removeprefix("# "), body.strip(), rows


class Rendered(HTMLParser):
    def __init__(self):
        super().__init__()
        self.rows, self.images, self.lists = [], [], []
        self.row = self.mark = None

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag in ("ul", "ol"):
            self.lists.append(tag)
        if tag in ("h2","h3","p","li"):
            assert self.row is None, (tag, self.row)
            self.row = {"kind":self.lists[-1] if tag=="li" else tag,"text":"","marks":[]}
        if tag=="hr":
            self.rows.append({"kind":"hr","text":"","marks":[]})
        if tag in ("a","strong","b","code","em","i") and self.row is not None:
            assert self.mark is None
            self.mark = ["link" if tag=="a" else "strong" if tag in ("b","strong") else "code" if tag=="code" else "em", "", attrs.get("href")]
        if tag=="img" and "data-fixture-inline-id" in attrs:
            data = b64decode(attrs["src"].split(",",1)[1],validate=True)
            assert attrs["data-fixture-inline-id"] == digest(data)
            self.images.append({"after":len(self.rows),"id":digest(data)})

    def handle_data(self, data):
        if self.row is not None:
            self.row["text"] += data
        if self.mark is not None:
            self.mark[1] += data

    def handle_endtag(self, tag):
        if tag in ("a","strong","b","code","em","i") and self.mark is not None:
            self.row["marks"].append(tuple(self.mark))
            self.mark = None
        if tag in ("h2","h3","p","li") and self.row is not None:
            self.row["text"] = normalized(self.row["text"])
            if self.row["text"]:
                self.rows.append(self.row)
            self.row = None
        if tag in ("ul","ol"):
            assert self.lists.pop() == tag


def until(check, seconds):
    limit=time.monotonic()+seconds
    while time.monotonic()<limit:
        if result:=check():
            return result
        time.sleep(.2)
    raise AssertionError("到点/对账未在测试窗口内完成")


DISPATCH_TASKS={"x":"x_short_local_dispatch","x_article":"x_article_local_dispatch"}


def channel_switch(call, channel, value):
    key=DISPATCH_TASKS[channel]
    before=next(t for t in call("GET","/api/task-admin")["tasks"] if t["id"]==key)
    assert before["controllable"] and before["schedule"]["editable"] is False
    result=call("POST",f"/api/task-admin/{key}",{"action":"set_enabled",
        "expected_version":before["version"],"enabled":value})
    assert result["enabled"] is value
    return result


def prepared_short(call, api, origin, fixture):
    work=api+"/role-work"
    fact="P-20261128-02"
    write=f"{api}/drafts/{fact}/x"
    title="隔离待发短帖"
    rev=call("PUT",write,{"title":title,"body":"等候开关的本机样帖。","expected_revision":0})["revision"]
    call("POST",write+"/workflow",{"action":"approve","revision":rev})
    def assign(kind, assignee, recipient):
        r=call("POST",work,{"action":"assign","actor":"统筹","kind":kind,"fact":fact,
            "request_key":"dispatch-channel-switch-"+kind,"title":title,"brief":"隔离开关验收","assignee":assignee,"recipient":recipient})
        return max(i["id"] for i in r["tasks"])
    writer=assign("short","隔离短帖写手","统筹")
    task=assign("publish","统筹","隔离验收")
    call("POST",work,{"action":"claim","id":writer,"actor":"隔离短帖写手"})
    call("POST",work,{"action":"deliver","id":writer,"actor":"隔离短帖写手","result":"隔离稿",
        "binding":{"fact":fact,"channel":"x","revision":rev}})
    call("POST",work,{"action":"receive","id":writer,"actor":"统筹","package":1})
    call("POST",work,{"action":"claim","id":task,"actor":"统筹"})
    route=f"{work}/{task}/browser"
    fixture["short_key"]=f"short:{task}"
    call("POST",route,{"action":"reserve","actor":"统筹","lane":"x-short","object":origin+SHORT})
    def cmd(name):
        return call("POST",route+"/draft",{"action":name,"actor":"统筹"})
    assert cmd("start")["connected"]
    assert cmd("open")["page"]["type"]=="short_composer"
    for _ in range(15):
        progress=cmd("fill_short")
        if progress["short_prefill"]!="continue_text":
            break
    assert progress["short_prefill"]=="body_verified",progress
    return route,rev


def timed_dispatch(call, route, version, db, fixture, process, argv, number, mode, write, title, body, layout,
                   channel="x_article", short=None):
    endpoint=route.removesuffix("/browser")+"/x-dispatch"
    task=int(route.split("/")[-2])
    channel_switch(call,channel,True)
    if short:
        channel_switch(call,"x",True)
    now=datetime.now(CN)
    due=(now+timedelta(seconds=5)).isoformat(timespec="milliseconds")
    grant={"action":"grant","actor":"统筹","account":"@ymtuanlive","channel":channel,
        "revision":version,"due_at":due,"confirmed":True}
    explicit_window=mode in ("dispatch_catchup","dispatch_hour_missed","dispatch_restart_expired")
    regular=now+timedelta(seconds=10)
    catchup=now+timedelta(seconds=28)
    if explicit_window:
        grant["deadline_at"]=regular.isoformat(timespec="milliseconds")
    if mode=="dispatch_catchup":
        grant["catchup_until"]=catchup.isoformat(timespec="milliseconds")
        call("POST",endpoint,grant,409)
        grant["catchup_confirmed"]=True
    call("POST",endpoint,{**grant,"confirmed":False},409)
    call("POST",endpoint,{**grant,"actor":"隔离执笔"},409)
    assert call("GET",endpoint) is None and not fixture["submits"]
    if mode=="dispatch_no_grant":
        time.sleep(5.5)
        assert call("GET",endpoint) is None and not fixture["submits"]
        return {"no_clock_dispatch_without_grant":True,"elapsed_due":due}
    before=call("POST",endpoint,grant)
    assert before["state"]=="queued" and before["intent_at"] is None
    assert call("POST",endpoint,grant)==before
    assert fixture["submits"]==0
    short_off=None; switch_proof=None
    if short:
        short_route,short_version=short
        short_endpoint=short_route.removesuffix("/browser")+"/x-dispatch"
        short_due=now+timedelta(seconds=4)
        short_close=now+timedelta(seconds=20)
        queued_short=call("POST",short_endpoint,{"action":"grant","actor":"统筹","account":"@ymtuanlive",
            "channel":"x","revision":short_version,"due_at":short_due.isoformat(),"deadline_at":short_close.isoformat(),"confirmed":True})
        assert queued_short["state"]=="queued"
        short_off=channel_switch(call,"x",False)
    older_task=0-task
    if mode in ("dispatch_catchup","dispatch_hour_missed"):
        previous_intent=now-timedelta(hours=2) if mode=="dispatch_catchup" else now-timedelta(minutes=40)
        previous_state="awaiting_reconciliation" if mode=="dispatch_catchup" else "published"
        with sqlite3.connect(db) as copy:
            copy.execute("""INSERT INTO x_local_dispatch(task,day,fact,channel,rev,digest,actor,account,
                object,profile,origin,due,granted,state,intent,updated)
                SELECT ?,day,'isolated-prior-article',channel,rev,digest,actor,account,object,profile,
                origin,?,?,?, ?,? FROM x_local_dispatch WHERE task=?""",
                (older_task,previous_intent.isoformat(),previous_intent.isoformat(),previous_state,
                 previous_intent.isoformat(),previous_intent.isoformat(),task))
    if mode=="dispatch_changed":
        call("PUT",write,{"title":title+"（改版）","body":body,"layout":layout,"expected_revision":version})
    if mode=="dispatch_held":
        with sqlite3.connect(db) as copy:
            copy.execute("INSERT INTO firefox_account_stops(account,task,reason,evidence,at) VALUES(?,?,?,?,?)",
                ("@ymtuanlive",task,"rate_limit","隔离库已生效停点",datetime.now(timezone.utc).isoformat()))
    if mode in ("dispatch_changed","dispatch_held"):
        requests=list(fixture["document_requests"])
        result=until(lambda:(row if (row:=call("GET",endpoint))["state"]=="blocked" else None),seconds=15)
        assert result["outcome"]["reason"]==("account_stop" if mode=="dispatch_held" else "approved_revision_changed")
        assert not fixture["submits"] and result["intent_at"] is None and requests==fixture["document_requests"]
        return {"grant":before,"blocked":result,"submit_requests":0}

    def received_intent():
        with sqlite3.connect(db) as reader:
            return reader.execute("SELECT state,intent,rev,digest FROM x_local_dispatch WHERE task=?",(task,)).fetchone()
    fixture["intent_reader"]=received_intent
    pids=[process.pid]
    restored=None
    after_restart_hold=None
    wait_guard=None
    if mode in ("dispatch_catchup","dispatch_hour_missed"):
        reason="article_unresolved" if mode=="dispatch_catchup" else "article_last_hour"
        wait_guard=until(lambda:(row if (row:=call("GET",endpoint)).get("wait_reason")==reason else None),seconds=12)
        assert wait_guard["state"]=="queued" and wait_guard["intent_at"] is None and not fixture["submits"]
        if mode=="dispatch_hour_missed":
            missed=until(lambda:(row if (row:=call("GET",endpoint))["state"]=="missed" else None),seconds=15)
            assert not fixture["submits"] and missed["intent_at"] is None and missed["outcome"]["reason"]=="window_elapsed_before_submit"
            return {"grant":before,"fixture_older_submitted_at":previous_intent.isoformat(),"wait_guard":wait_guard,
                    "missed":missed,"submit_requests":0}
        while datetime.now(CN)<=regular:
            time.sleep(.1)
        assert fixture["submits"]==0
        with sqlite3.connect(db) as copy:
            copy.execute("UPDATE x_local_dispatch SET state='published' WHERE task=?",(older_task,))
    try:
        restarted=mode in ("dispatch_restart","dispatch_restart_expired","dispatch_restart_disabled")
        if restarted:
            original_window=call("GET",route)["reservation"]
            until(lambda:fixture["submits"]==1,seconds=15)
            before_reboot=call("GET",endpoint)
            assert before_reboot["state"]=="intent" and before_reboot["outcome"] is None,before_reboot
            if mode=="dispatch_restart_disabled":
                short_off=channel_switch(call,channel,False)
            process.terminate()
            process.wait(timeout=8)
            if mode=="dispatch_restart_expired":
                while datetime.now(CN)<=regular:
                    time.sleep(.1)
            fixture["block_feed"]=False
            fixture["feed_release"].set()
            restored=subprocess.Popen(argv,cwd=ROOT,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,
                creationflags=subprocess.CREATE_NO_WINDOW)
            pids.append(restored.pid)
            wait_for(lambda:listener(number))
            if mode=="dispatch_restart_disabled":
                stored=next(t for t in call("GET","/api/task-admin")["tasks"] if t["id"]==DISPATCH_TASKS[channel])
                assert stored["enabled"] is False and stored["version"]==short_off["version"]
            after_start=until(lambda:(row if (row:=call("GET",endpoint))["state"] in
                              ("published","awaiting_reconciliation") else None),seconds=30)
            if after_start["state"]=="awaiting_reconciliation":
                assert after_start["outcome"]["reason"]=="original_window_not_released",after_start
                assert fixture["submits"]==1
                after_restart_hold=after_start
                close_fixture_window(original_window)
                call("POST",endpoint,{"action":"reconcile","actor":"统筹"})
        result=until(lambda:(row if (row:=call("GET",endpoint))["state"]=="published" else None),seconds=30)
        if short:
            held=call("GET",short_endpoint)
            assert held["state"]=="queued" and held["wait_reason"]=="channel_disabled" and held["intent_at"] is None,held
            missed=until(lambda:(row if (row:=call("GET",short_endpoint))["state"]=="missed" else None),seconds=25)
            assert missed["intent_at"] is None and missed["outcome"]=={"reason":"window_elapsed_before_submit","channel_enabled":False}
            reenabled=channel_switch(call,"x",True)
            time.sleep(2)
            assert call("GET",short_endpoint)==missed and fixture["submits"]==1 and not fixture.get("unexpected_submits")
            switch_proof={"after_short_due":held,"only_article_sent":result,"short_expired":missed,
                "reenabled":reenabled,"after_reenable":call("GET",short_endpoint)}
        assert result["outcome"]["text_matched"] and result["outcome"]["author"]=="ymtuanlive"
        assert result["outcome"]["media"]["status"]=="matched",result
        if channel=="x":
            assert result["outcome"]["media"]["observed_id"]==layout["cover"]
            assert fixture["public_short_body"]==body
        else:
            assert result["outcome"]["media"]["observed_inline"]==[
                {"id":row["media"],"after":row["after"]} for row in layout["images"]]
        assert (datetime.fromisoformat(result["outcome"]["published_at"])>=datetime.fromisoformat(result["intent_at"])>=
                datetime.fromisoformat(due)),result
        if mode=="dispatch_catchup":
            assert result["outcome"]["window"]=="catchup" and result["catchup_approved_at"] and regular<=datetime.fromisoformat(result["intent_at"])<catchup,result
        if mode=="dispatch_restart_expired":
            assert datetime.fromisoformat(result["intent_at"])<regular<datetime.fromisoformat(result["outcome"]["observed_at"]),result
        assert fixture["received_intent"]==("intent",result["intent_at"],version,result["fingerprint"])
        url=result["public_url"]
        original=fixture["public_html"]
        def refresh(new_html, expected):
            fixture["public_html"]=new_html
            call("POST",endpoint,{"action":"reconcile","actor":"统筹"})
            new=until(lambda:(row if (row:=call("GET",endpoint))["state"]=="published" and row["updated_at"]!=result["updated_at"] else None),
                         seconds=15)
            assert new["public_url"]==url and new["outcome"]["media"]["status"]==expected,new
            assert fixture["submits"]==1 and fixture.get("unexpected_submits",0)==0
            return new
        wrong=None
        if channel=="x":
            original_cover=fixture["public_cover"]
            fixture["public_cover"]=""
            missing=refresh(original,"missing")
            fixture["public_cover"]=original_cover
        else:
            images=re.findall(r"<figure>.*?</figure>",original)
            assert len(images)==6
            missing=refresh(original.replace(images[2],"",1),"missing")
            wrong=refresh(original.replace(images[0],"<!--swapped-->",1).replace(images[1],images[0],1).replace("<!--swapped-->",images[1],1),"mismatch")
        restored_read=refresh(original,"matched")
        with sqlite3.connect(db) as reader:
            intent_events=reader.execute("SELECT count(*) FROM firefox_slot_events WHERE task=? AND action='x-dispatch-submit-intent'",(task,)).fetchone()[0]
        assert intent_events==1
        return {"grant":before,"service_pids":pids,"pre_restart":before_reboot if restarted else None,
            "wait_guard":wait_guard,
            "original_window_held":after_restart_hold,
            "intent_seen_at_server":fixture["received_intent"],"published":result,"known_link_missing":missing,
            "known_link_reordered":wrong,"known_link_restored":restored_read,
            "short_switch":short_off,"channel_isolation":switch_proof,
            "intent_events":intent_events,"submit_requests":fixture["submits"],"unexpected_submits":0}
    finally:
        if restored:
            restored.terminate()
            restored.wait(timeout=8)


def main(mode="normal"):
    pending=mode=="pending"
    clock=mode.startswith("dispatch")
    day=datetime.now(CN).date().isoformat() if clock else DAY
    api=f"/api/days/{day}"
    reference = json.loads((ROOT/"state/coo-ui-handoff-20261129/article-original-ocria.json").read_text(encoding="utf-8"))
    manifest = Path(reference["manifest"])
    archive = json.loads(Path(reference["archived_preview"]).read_text(encoding="utf-8"))
    pointer = json.loads(manifest.read_text(encoding="utf-8"))
    source = (manifest.parent/pointer["markdown"]).resolve()
    assert source.samefile(reference["source"])
    title, body, rows = read_source(source.read_text(encoding="utf-8"))
    after = [6,11,15,17,21,51]
    assert archive["preview_verified"] and archive["handoff"]["title"] == title
    assert archive["handoff"]["block_count"] == reference["blocks"] == len(rows) == 62
    assert archive["handoff"]["blocks_sha256"] == reference["blocks_sha256"]
    assert [entry["after"] for entry in archive["handoff"]["inline"]] == after
    mark_counts = {name:sum(any(mark[0]==name for mark in row["marks"]) for row in rows)
                   for name in ("link","strong","code")}
    assert mark_counts == {"link":6,"strong":17,"code":7}, mark_counts
    media = reference["image_order"]
    assert archive["handoff"]["image_hashes"] == [entry["sha256"] for entry in media]
    for entry in media:
        target = (manifest.parent/(pointer["cover"] if entry["after"] is None else pointer["images"][entry["section"]])).resolve()
        assert target.samefile(entry["file"])
        assert digest(target.read_bytes()) == entry["sha256"]

    folder = Path(mkdtemp(prefix="ocria-article-loopback-",dir=ROOT/"state"))
    db = folder/"work.sqlite3"
    profile = folder/"firefox"
    profile.mkdir()
    (profile/"prefs.js").write_text("", encoding="utf-8")
    prefs = {"network.proxy.type":1,"network.proxy.http":"127.0.0.1","network.proxy.http_port":1,
        "network.proxy.ssl":"127.0.0.1","network.proxy.ssl_port":1,"network.proxy.no_proxies_on":"localhost,127.0.0.1",
        "browser.aboutwelcome.enabled":False,"browser.startup.homepage_override.mstone":"ignore","browser.startup.page":0}
    (profile/"user.js").write_text("".join(f"user_pref({json.dumps(k)}, {json.dumps(v)});\n" for k,v in prefs.items()),encoding="utf-8")
    two_channels=mode=="dispatch_channel_switch"
    if two_channels:
        short_profile=folder/"firefox-short"
        short_profile.mkdir()
        (short_profile/"prefs.js").touch()
        (short_profile/"user.js").write_bytes((profile/"user.js").read_bytes())
    with sqlite3.connect((ROOT/"state/ops.sqlite3").as_uri()+"?mode=ro",uri=True) as original, sqlite3.connect(db) as copy:
        original.backup(copy)
        copy.execute("DELETE FROM firefox_account_stops")  # Fixture database alone; production stop is untouched.
        copy.execute("DELETE FROM firefox_slots")
        copy.execute("UPDATE firefox_profiles SET profile=? WHERE lane='x-article'", (str(profile),))
        copy.execute("DELETE FROM browser_route_policy WHERE lane='x-article'")
        if two_channels:
            copy.execute("UPDATE firefox_profiles SET profile=? WHERE lane='x-short'",(str(short_profile),))
            copy.execute("DELETE FROM browser_route_policy WHERE lane='x-short'")
        if clock and day!=DAY:
            old,=copy.execute("SELECT body FROM snapshots WHERE day=?",(DAY,)).fetchone()
            copy.execute("INSERT OR REPLACE INTO snapshots VALUES(?,?,1)",(day,old))

    with platform() as (origin, fixture):
        fixture.update(ocria=True, route=EDIT, hide_inline_readback=pending, clock_publish=clock,
            coexist_editors=two_channels,
            block_feed=mode in ("dispatch_restart","dispatch_restart_expired"),feed_release=Event())
        number = port()
        call = request(number)
        args=[BIN,"serve","--daily","--port",str(number),"--db",db,"--assets",ASSETS,
              "--firefox-observer",FIREFOX,"--firefox-fixture-origin",origin]
        if clock:
            args.append("--x-dispatch-fixture")
        with subprocess.Popen(args,cwd=ROOT,stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,creationflags=subprocess.CREATE_NO_WINDOW) as service:
            route=None; short=None
            try:
                wait_for(lambda:listener(number))
                work = api+"/role-work"
                if two_channels:
                    short=prepared_short(call,api,origin,fixture)
                fact = "P-20261128-07"
                write = f"{api}/drafts/{fact}/x_article"
                version = 1
                for entry in media:
                    path = Path(entry["file"])
                    data = path.read_bytes()
                    assert call("POST",f"{api}/media/{fact}",data,mime="image/png" if path.suffix==".png" else "image/jpeg")["id"]==entry["sha256"]
                ids = [{"media":m["sha256"],"after":m["after"],"alt":m["section"]} for m in media[1:]]
                layout={"cover":media[0]["sha256"],"images":ids}
                assert call("PUT",write,{"title":title,"body":body,"expected_revision":version-1,
                    "layout":layout})["revision"]==version
                for stage in ("approve","approve_layout"):
                    call("POST",write+"/workflow",{"action":stage,"revision":version})

                def new_task(kind, assignee, recipient):
                    result=call("POST",work,{"action":"assign","actor":"统筹","kind":kind,
                        "request_key":"ocria-loopback-"+kind,"title":title,"brief":"OCRia original pack, loopback only",
                        "assignee":assignee,"recipient":recipient,"fact":fact})
                    return max(row["id"] for row in result["tasks"])

                author=new_task("article","隔离执笔","统筹")
                task=new_task("publish","统筹","隔离验收")
                call("POST",work,{"action":"claim","id":author,"actor":"隔离执笔"})
                call("POST",work,{"action":"deliver","id":author,"actor":"隔离执笔",
                    "result":"原始 OCRia 稿图","binding":{"fact":fact,"channel":"x_article","revision":version}})
                call("POST",work,{"action":"receive","id":author,"actor":"统筹","package":1})
                call("POST",work,{"action":"claim","id":task,"actor":"统筹"})
                route=f"{work}/{task}/browser"
                call("POST",route,{"action":"reserve","actor":"统筹","lane":"x-article","object":origin+EDIT})
                def action(name, status=200):
                    return call("POST",route+"/draft",{"action":name,"actor":"统筹"},status)

                assert action("start")["connected"]
                opened=action("open")
                assert opened["page"]["draft_id"]=="382", opened
                if pending:
                    assert action("layout")["layout"]=="resume_available"
                    unknown=action("resume_layout")
                    assert unknown["inline_upload"]=={"status":"outcome_unknown","after":6},unknown
                    assert action("check_layout")["layout"]=="partial"
                    denied=action("resume_layout",409)
                    assert "不能重复上传" in denied["error"],denied
                    assert len(fixture["inline_uploads"])==1 and fixture["uploads"]==fixture["submits"]==0
                    with sqlite3.connect(db) as copy:
                        intent=copy.execute("SELECT ordinal,media,after_block,platform_id FROM firefox_article_inline_attempt WHERE task=?",(task,)).fetchall()
                    assert intent==[(0,media[1]["sha256"],6,None)],intent
                    (folder/"verification.json").write_text(json.dumps({"binary_sha256":digest(BIN.read_bytes()),
                        "mode":"file received once, no evidence it was applied",
                        "unknown":unknown["inline_upload"],"durable_intent":intent,
                        "duplicate":denied,"uploads":fixture["inline_uploads"]},
                        ensure_ascii=False,indent=2),encoding="utf-8")
                    print(folder/"verification.json")
                    return

                progress=[]
                with sync_playwright() as pw:
                    browser,page,url=isolated_browser(pw,number)
                    try:
                        page.goto(url+f"?date={day}&view=work")
                        page.get_by_role("textbox",name="我使用的角色名").fill("统筹")
                        card=page.get_by_role("heading",name=re.compile(f"^#{task} ·")).locator("..")
                        post_url=url.rstrip("/")+route+"/draft"
                        def response_to(response, name):
                            return response.url==post_url and response.request.method=="POST" and response.request.post_data_json["action"]==name
                        page.on("response",lambda response:progress.append(response) if response_to(response,"resume_layout") else None)
                        card.get_by_role("button",name="读取本单草稿").click()
                        expect(card.get_by_text("专窗显示 @ymtuanlive")).to_be_visible()
                        with page.expect_response(lambda r:response_to(r,"layout")) as start:
                            card.get_by_role("button",name="装版审定稿").click()
                        reply=start.value.json()
                        assert reply["layout"]=="resume_available" and reply["page"]["text_matches"] is True, reply
                        cover_button=card.get_by_role("button",name="上传审定封面")
                        expect(cover_button).to_be_enabled(timeout=45000)
                        with page.expect_response(lambda r:response_to(r,"apply_cover")) as cover_response:
                            cover_button.click()
                        assert cover_response.value.json()["layout"]=="page_matches"
                        with page.expect_response(lambda r:response_to(r,"preview_layout")) as private:
                            card.get_by_role("button",name="核对私有预览与保存").click()
                        preview=private.value.json()
                        expect(card.get_by_text("私有预览与重新打开的原稿一致，已确认保存。")).to_be_visible()
                        card.screenshot(path=folder/"publish-role.png")
                        progress=[response.json()["inline_upload"] for response in progress]
                    finally:
                        browser.close()
                assert progress==[{"status":"verified","after":m["after"],"platform_id":m["sha256"]} for m in media[1:]]
                action("layout",409)
                action("apply_cover",409)
                assert preview["layout_steps"]["saved_confirmed"] is True,preview
                assert fixture["document_requests"].count(PREVIEW)==1 and fixture["document_requests"].count(EDIT)==2
                assert preview["page"]["draft_id"]=="382"
                assert preview["layout_steps"]["preview_readback"]["blocks"]==62, preview
                stored = Rendered()
                stored.feed(fixture["html"])
                assert fixture["title"]==title
                for i,(actual,expected) in enumerate(zip(stored.rows,rows,strict=True),1):
                    assert actual==expected,(i,actual,expected)
                assert stored.images == [{"after":row["after"],"id":row["sha256"]} for row in media[1:]]
                assert preview["layout_steps"]["preview_readback"]["inline_images"]==stored.images
                assert fixture["paste_count"]==fixture["uploads"]==1
                assert not fixture["created"] and not fixture["submits"] and fixture["cover_trusted"]
                assert digest(b64decode(fixture["cover"].split(",",1)[1],validate=True))==media[0]["sha256"]
                assert fixture["inline_uploads"]==[{"sha256":m["sha256"],"trusted":True,
                    "bytes":Path(m["file"]).stat().st_size} for m in media[1:]]
                passed={"scope":"product publish-role UI and API, isolated registry, actual Firefox editing and uploads, loopback private preview",
                    "task":task,"author_task":author,"revision":version,"binary_sha256":digest(BIN.read_bytes()),
                    "original":{"manifest":str(manifest),"markdown_sha256":digest(source.read_bytes()),"markdown_marked_blocks":mark_counts},
                    "historical_preview":{"file":reference["archived_preview"],"matched_blocks":62,
                        "archived_block_sha256":reference["blocks_sha256"],"formatting_not_certified":True,
                        "inline_after":after,"ordered_media_sha256":archive["handoff"]["image_hashes"]},
                    "new_preview":preview["layout_steps"]["preview_readback"],"current_editor_after_reopen":preview["page"]["draft_id"],
                    "row_checks":[{"block":i,"kind":r["kind"],"text_sha256":digest(r["text"].encode()),"marks":r["marks"]}
                        for i,r in enumerate(stored.rows,1)],
                    "cover_sha256":media[0]["sha256"],"body_uploads":fixture["inline_uploads"],"image_readback":progress,
                    "duplicate_layout_and_cover_rejected":True,"title_matched":True,
                    "document_requests":fixture["document_requests"],"create_requests":fixture["created"],"submit_requests":fixture["submits"]}
                if clock:
                    passed["clock_publish"]=timed_dispatch(call,route,version,db,fixture,service,args,number,mode,write,title,body,layout,short=short)
                (folder/"verification.json").write_text(json.dumps(passed,ensure_ascii=False,indent=2),encoding="utf-8")
                print(folder/"verification.json")
            finally:
                if short and service.poll() is None:
                    call("POST",short[0],{"action":"release","actor":"统筹","result":"no_action","evidence":"隔离短帖开关测试结束"})
                if route and service.poll() is None:
                    try:
                        call("POST",route,{"action":"release","actor":"统筹","result":"no_action",
                            "evidence":"隔离 OCRia 发布岗回放结束"})
                    except (AssertionError, OSError):
                        pass
                if service.poll() is None:
                    service.terminate()
                service.wait(timeout=8)


if __name__=="__main__":
    main(sys.argv[1] if len(sys.argv)>1 else "normal")
