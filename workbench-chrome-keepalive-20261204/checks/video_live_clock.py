"""The workbench clock, one actual receipt, isolated Firefox at two near-time slots."""
from contextlib import contextmanager, ExitStack
from datetime import datetime, timedelta
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sqlite3
import subprocess
from tempfile import mkdtemp
from threading import Thread
import time

from firefox_draft import FIREFOX, listener, wait_for
from operations import ASSETS, BIN, CN, ROOT, port, request

UID = "3747586991197374"
BV = "BV1841tztEE3"
URL = f"https://www.bilibili.com/video/{BV}"
RECEIPT = Path("G:/Yangmao-Media/video/2026-11-27-daily/delivery/daily-r2/发布记录.json")
TASKS = "/api/task-admin"
BACKEND = "/platform/upload-manager/article"


@contextmanager
def serve(db, number, origin, armed=True):
    flags=["--video-live-clock","--firefox-observer",str(FIREFOX),
           "--firefox-fixture-origin",origin] if armed else []
    with subprocess.Popen([BIN,"serve","--daily","--db",str(db),"--port",str(number),
                           "--assets",str(ASSETS),*flags],cwd=ROOT,stdout=subprocess.DEVNULL,
                           stderr=subprocess.PIPE,creationflags=subprocess.CREATE_NO_WINDOW) as proc:
        try:
            wait_for(lambda: listener(number) or proc.poll() is not None)
            assert proc.poll() is None,proc.stderr.read().decode() if proc.poll() is not None else ""
            yield request(number)
        finally:
            proc.terminate()
            proc.wait(timeout=8)


def configure(db, profile):
    profile.mkdir()
    (profile/"prefs.js").write_text("",encoding="utf-8")
    prefs={"network.proxy.type":1,"network.proxy.http":"127.0.0.1","network.proxy.http_port":1,
           "network.proxy.ssl":"127.0.0.1","network.proxy.ssl_port":1,"network.proxy.no_proxies_on":"localhost,127.0.0.1",
           "browser.aboutwelcome.enabled":False,"browser.startup.homepage_override.mstone":"ignore","browser.startup.page":0}
    (profile/"user.js").write_text("".join(f"user_pref({json.dumps(k)}, {json.dumps(v)});\n" for k,v in prefs.items()),encoding="utf-8")
    subprocess.run([BIN,"browser-work","configure","--lane","bilibili-metrics","--account",UID,
                    "--profile",profile,"--db",db],cwd=ROOT,capture_output=True,check=True,timeout=12)


def main():
    folder=Path(mkdtemp(prefix="video-live-clock-",dir=ROOT/"state"))
    jobs=folder/"enabled.sqlite3"
    disabled=folder/"disabled.sqlite3"
    configure(jobs,folder/"fixture-profile")
    visits=[]

    class Page(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path!=BACKEND:
                self.send_error(404)
                return
            visits.append(datetime.now(CN).isoformat())
            if len(visits)>1:
                self.send_response(429)
                self.end_headers()
                return
            html=f"""<!doctype html><meta charset="utf-8">
            <header><a href="https://space.bilibili.com/{UID}">创作者</a></header>
            <main><article data-bvid="{BV}"><a href="{URL}">TypingMind</a>
            <span>播放量</span><span>1248</span></article></main>""".encode()
            self.send_response(200)
            self.send_header("Content-Type","text/html; charset=utf-8")
            self.send_header("Cache-Control","no-store")
            self.send_header("Content-Length",str(len(html)))
            self.end_headers()
            self.wfile.write(html)
        def log_message(self,*args): pass

    with ExitStack() as cleanup:
        peer=cleanup.enter_context(ThreadingHTTPServer(("127.0.0.1",0),Page))
        peer_thread=Thread(target=peer.serve_forever,daemon=True)
        peer_thread.start()
        cleanup.callback(peer_thread.join, 5)
        cleanup.callback(peer.shutdown)
        origin=f"http://127.0.0.1:{peer.server_port}"
        pn,pd=port(),port()
        night=folder/"enabled.sqlite3"
        with serve(night,pn,origin,False) as frozen:
            listed={t["id"]:t for t in frozen("GET",TASKS)["tasks"]}
            assert not listed["video_evening"]["controllable"] and not listed["video_late"]["controllable"]
            assert listed["video_evening"]["schedule"]["at"]=="19:00" and listed["video_late"]["schedule"]["at"]=="23:45"
            frozen("POST",TASKS+"/video_evening",{"action":"set_enabled","enabled":True,"expected_version":0},409)
        with serve(night,pn,origin) as clock, serve(disabled,pd,origin) as parked:
            clock("POST","/api/browser-routing",{"lane":"bilibili-metrics","engine":"auto","strategy":"shared",
                "profile_lane":"bilibili-metrics","group":"yangmao-work"})
            now=datetime.now(CN)
            at=(now+timedelta(seconds=35)).replace(second=0,microsecond=0)
            if at <= now+timedelta(seconds=12):
                at += timedelta(minutes=1)
            day=at.date().isoformat()
            assert at.date()==now.date(),"联调不跨北京零点"
            route=f"/api/days/{day}/video-metrics/bilibili/targets/"
            bind={"episode":"2026-11-27","url":URL,"delivery_receipt":str(RECEIPT)}
            for slot in ("evening","late"):
                endpoint=TASKS+"/video_"+slot
                assert clock("GET",route+slot)["target"] is None
                clock("PUT",route+slot,{**bind,"url":URL.replace(BV,"BV1zzzzzzzzz")},409)
                for instance in (clock,parked):
                    c=instance("POST",endpoint,{"action":"set_schedule","at":at.strftime("%H:%M"),
                                               "weekday":None,"expected_version":0})
                    c=instance("POST",endpoint,{"action":"set_enabled","enabled":True,"expected_version":c["version"]})
                    if instance==parked:
                        off=instance("POST",endpoint,{"action":"set_enabled","enabled":False,"expected_version":c["version"]})
                        assert off["schedule"]["next_at"] is None
            assert not visits
            def latest(call,slot):
                rows=call("GET",f"{TASKS}/video_{slot}/runs?date={day}")
                return rows[0] if rows and rows[0]["finished_at"] is not None else None
            due=time.monotonic()+(at-datetime.now(CN)).total_seconds()+45
            while True:
                even,late,off,off_late=[latest(instance,slot) for instance,slot in (
                    (clock,"evening"),(clock,"late"),(parked,"evening"),(parked,"late"))]
                if all([even,late,off,off_late]): break
                assert time.monotonic()<due,(even,late,off,off_late,visits)
                time.sleep(.35)
            assert len(visits)==2,visits
            assert all(datetime.fromisoformat(v)>=at for v in visits),visits
            assert even["planned_at"]==late["planned_at"]==at.isoformat()
            e,l=[r["result"]["platforms"][1] for r in (even,late)]
            assert e["samples"][0]["value"]==1248 and e["samples"][0]["work_id"]==BV,e
            assert l["samples"]==[] and l["probe_status"]=="rate_limit",l
            assert all(p["status"]=="not_integrated" for p in even["result"]["platforms"] if p["platform"]!="bilibili")
            assert off["reason"]=="disabled" and off["started_at"] is None,off
            assert off_late["reason"]=="disabled" and off_late["started_at"] is None,off_late
            evidence=clock("GET",f"/api/days/{day}")["video_metrics"]["jobs"]
            assert {j["slot"] for j in evidence}=={"scheduled-bili-evening","scheduled-bili-late"}
            assert all(j["scheduled_for"]==at.isoformat() for j in evidence)
            tabs={j["slot"]:j["result"]["result"]["managed_tab"] for j in evidence}
            assert tabs["scheduled-bili-evening"]["context"]==tabs["scheduled-bili-late"]["context"]
            assert tabs["scheduled-bili-evening"]["reused"] is False and tabs["scheduled-bili-late"]["reused"] is True
            selection=[clock("GET",route+slot)["target"] for slot in ("evening","late")]
            assert selection[0]==selection[1],selection
            assert (selection[0]["episode"],selection[0]["work_id"],selection[0]["account"],selection[0]["selection"])==(
                "2026-11-27",BV,UID,"publisher_auto"),selection
            assert selection[0]["receipt_sha256"]==sha256(RECEIPT.read_bytes()).hexdigest(),selection
            clock("PUT",route+"evening",bind,409)
        # Simulate the persisted boundary after the child sample committed but
        # before the parent run saved its result. The restart must read the child.
        with sqlite3.connect(night) as c:
            c.execute("UPDATE task_runs SET status='running',finished=NULL,reason='',body='{}' WHERE id=?",
                      (int(even["run_id"]),))
        with serve(night,pn,origin) as restarted, serve(disabled,pd,origin) as parked:
            recovered=latest(restarted,"evening")
            assert recovered["run_id"]==even["run_id"] and recovered["result"]["replayed"] is False,recovered
            assert recovered["result"]["platforms"][1]["samples"]==e["samples"],recovered
            assert latest(restarted,"late")==late
            cards={t["id"]:t for t in parked("GET",TASKS)["tasks"]}
            assert cards["video_evening"]["enabled"] is False
            time.sleep(2)
        assert len(visits)==2
        result=folder/"verification.json"
        result.write_text(json.dumps({"binary_sha256":sha256(BIN.read_bytes()).hexdigest(),
            "scope":"isolated real wall clock / loopback Firefox / original delivery receipt read-only",
            "wall_clock_due":at.isoformat(),"backend_visits":visits,"tabs":tabs,"evening":even,"late":late,
            "disabled":off,"disabled_late":off_late,"automatically_selected":selection,
            "successful_target_puts":0,"reconciled":recovered},ensure_ascii=False,indent=2),encoding="utf-8")
        print(result)


if __name__=="__main__":
    main()
