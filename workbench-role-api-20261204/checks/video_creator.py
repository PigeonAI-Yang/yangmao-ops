"""Same scheduler/shared Firefox as production, with loopback creator pages only."""
from contextlib import contextmanager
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
from operations import ASSETS, BIN, CN, ROOT, isolated_browser, port, request
from playwright.sync_api import expect, sync_playwright

YT="UC" + "A"*22
OTHER="UC" + "B"*22
WX="finder_fixture123"
YID="videoTest01"
WID="post_fixture01"
EPISODE="2026-11-27"
TASK="/api/task-admin"
LIST=f"/channel/{YT}/videos/upload"
EDIT=f"/video/{YID}/edit"
METRICS=f"/video/{YID}/analytics/tab-overview/period-default"
WX_LIST="/platform/post/list"
PUBLISH=Path("G:/Yangmao-Media/video/2026-11-27-daily/delivery/daily-r2/发布记录.json")


@contextmanager
def server(db,n,origin,*,armed=True):
    flags=["--video-creator-live","--video-live-clock"] if armed else []
    with subprocess.Popen([BIN,"serve","--daily","--db",db,"--port",str(n),"--assets",ASSETS,
        "--firefox-observer",FIREFOX,"--firefox-fixture-origin",origin,*flags],cwd=ROOT,
        stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,creationflags=subprocess.CREATE_NO_WINDOW) as proc:
        try:
            wait_for(lambda:listener(n) or proc.poll() is not None)
            assert proc.poll() is None, proc.stderr.read().decode("utf-8")
            yield request(n)
        finally:
            proc.terminate()
            proc.wait(timeout=8)


def cli(db,*args):
    return json.loads(subprocess.run([BIN,"browser-work",*args,"--db",db],cwd=ROOT,
        capture_output=True,check=True,timeout=15).stdout)


def profiles(db,folder):
    for lane,account in (("youtube-metrics",YT),("wechat-video-metrics",WX)):
        path=folder/lane
        path.mkdir()
        (path/"prefs.js").touch()
        prefs={"network.proxy.type":1,"network.proxy.http":"127.0.0.1","network.proxy.http_port":1,
            "network.proxy.ssl":"127.0.0.1","network.proxy.ssl_port":1,
            "network.proxy.no_proxies_on":"localhost,127.0.0.1","browser.startup.page":0,
            "browser.aboutwelcome.enabled":False,"browser.startup.homepage_override.mstone":"ignore"}
        (path/"user.js").write_text("".join(f"user_pref({json.dumps(k)},{json.dumps(v)});\n" for k,v in prefs.items()),encoding="utf-8")
        cli(db,"configure","--lane",lane,"--account",account,"--profile",path)
    for lane in ("youtube-metrics","wechat-video-metrics"):
        cli(db,"set-route","--lane",lane,"--engine","auto","--strategy","shared",
            "--group","yangmao-work","--profile-lane","youtube-metrics")


def main():
    folder=Path(mkdtemp(prefix="video-creator-fixture-",dir=ROOT/"state"))
    db=folder/"work.sqlite3"
    day=datetime.now(CN).date().isoformat()
    receipt=PUBLISH.read_bytes()
    source=json.loads(receipt)
    assert all(source["platforms"][p]["status"]=="未找到" and not source["platforms"][p]["url"] for p in ("youtube","channels"))
    traffic=[]
    mode={"case":"wrong_account","value":"1,234"}
    class Page(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path=="/favicon.ico":
                self.send_response(204);self.end_headers();return
            traffic.append(self.path)
            account=OTHER if mode["case"]=="wrong_account" else YT
            owner=f'<nav aria-label="Studio"><a href="/channel/{account}/videos/upload">Content</a></nav>'
            if self.path==LIST and mode["case"]=="hold":
                self.send_response(429)
                self.end_headers()
                return
            if self.path==LIST:
                video=YID if mode["case"]!="wrong_work" else "wrongID0001"
                body=owner+f'<ytcp-video-row><a href="/video/{video}/edit">影片</a>'
                body+=f'<a href="/video/{video}/analytics/tab-overview/period-default">Analytics</a></ytcp-video-row>'
            elif self.path==EDIT:
                body=owner+"<main>Editor exists, but does not show an analytics link</main>"
            elif self.path==METRICS:
                period="Last 28 days" if mode["case"]=="wrong_period" else "Since published"
                body=owner+f'<main><a href="{EDIT}">Back to video details</a><button data-period>{period}</button>'
                body+=f'<dl><dt>Views</dt><dd>{mode["value"]}</dd><dt>Impressions</dt><dd>0</dd>'
                body+='<dt>Unique viewers</dt><dd>1.2K</dd></dl></main>'
            elif self.path==WX_LIST:
                matched=WID if mode["case"]!="wx_wrong_work" else "wrong_wechat_post"
                body=f"""<wujie-app></wujie-app><script>
                document.querySelector("wujie-app").attachShadow({{mode:"open"}}).innerHTML=`
                <header><strong data-finder-account="{WX}">统计账号</strong></header>
                <article class="post-feed-item" data-post-id="{matched}"><span data-period>发布至今</span>
                <dl><dt>播放量</dt><dd>23</dd><dt>点赞数</dt><dd>0</dd></dl></article>
                <article class="post-feed-item" data-post-id="different_post"><dl><dt>播放量</dt><dd>999</dd></dl></article>`;
                </script>"""
            else:
                body="<h1>Unexpected page</h1>"
            data=('<!doctype html><meta charset="utf-8">'+body).encode()
            self.send_response(200)
            self.send_header("Content-Type","text/html; charset=utf-8")
            self.send_header("Cache-Control","no-store")
            self.send_header("Content-Length",str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        def log_message(self,*args): pass
    with ThreadingHTTPServer(("127.0.0.1",0),Page) as peer:
        thread=Thread(target=peer.serve_forever,daemon=True);thread.start()
        origin=f"http://127.0.0.1:{peer.server_port}"
        n=port()
        d=f"/api/days/{day}/video-metrics"
        work=f"/api/days/{EPISODE}/video-metrics"
        def read(call,p,key):
            return call("POST",f"{d}/{p}",{"episode":EPISODE,"run_key":key})
        with server(db,n,origin) as call:
            assert all(read(call,p,"no-account")["status"]=="account_unconfigured" for p in ("youtube","wechat"))
        profiles(db,folder)
        try:
            with server(db,n,origin) as call:
                assert all(read(call,p,"no-work")["status"]=="no_bound_work" for p in ("youtube","wechat"))
                assert not traffic
                targets={}
                for p,account,id,ref in (("youtube",YT,YID,"https://studio.youtube.com"+EDIT),
                    ("wechat",WX,WID,"https://channels.weixin.qq.com"+WX_LIST)):
                    body={"account":account,"work_id":id,"published_at":EPISODE+"T22:30:00+08:00",
                        "title":"隔离页作品","studio_reference":ref,
                        "evidence":"回环样页，非该期真实作品","actor":"统筹","confirmed":True}
                    call("PUT",f"{work}/{p}/target",{**body,"work_id":""},409)
                    targets[p]=call("PUT",f"{work}/{p}/target",body)
                    assert call("GET",f"{work}/{p}/target")==targets[p]
                wrong=read(call,"youtube","wrong-account")["receipt"]
                assert wrong["result"]["status"]=="account_mismatch" and traffic==[LIST],(wrong,traffic)
                mode["case"]="wrong_work"
                badwork=read(call,"youtube","wrong-work")["receipt"]
                assert badwork["result"]["status"]=="analytics_entry_unconfirmed" and traffic[-2:]==[LIST,EDIT],(badwork,traffic)
                mode["case"]="wrong_period"
                badperiod=read(call,"youtube","wrong-period")["receipt"]
                assert badperiod["result"]["status"]=="metric_period_unconfirmed" and not badperiod["platforms"][0]["samples"],badperiod
                mode["case"]="wx_wrong_work"
                wx_wrong=read(call,"wechat","wrong-work")["receipt"]
                assert wx_wrong["result"]["status"]=="work_identity_unconfirmed" and not wx_wrong["platforms"][0]["samples"],wx_wrong
                mode["case"]="ok"
                ok=read(call,"youtube","normal")["receipt"]
                w=read(call,"wechat","normal")["receipt"]
                assert ok["scope"]=="youtube_creator_fixture_storage" and w["scope"]=="wechat_creator_fixture_storage"
                ytab=ok["result"]["managed_tab"]
                wtab=w["result"]["managed_tab"]
                assert ytab["window"]==wtab["window"] and ytab["context"]!=wtab["context"],(ytab,wtab)
                assert {s["metric"]:s["value"] for s in ok["platforms"][0]["samples"]}=={"video_views":1234,"thumbnail_impressions":0},ok
                assert {s["metric"]:s["value"] for s in w["platforms"][0]["samples"]}=={"video_views":23,"likes":0},w
                assert ok["platforms"][0]["missing_metrics"]==[{"metric":"unique_viewers","reason":"not_an_exact_count"}]
                for sample in (*ok["platforms"][0]["samples"],*w["platforms"][0]["samples"]):
                    raw=json.loads(call("GET",sample["original_url"]))
                    assert raw["scope"].endswith("fixture_storage") and raw["observation"]["period"]=="since_published",raw
                current=len(traffic)
                assert read(call,"youtube","normal")["deduplicated"] and len(traffic)==current
                mode["value"]="1,254"
                now=datetime.now(CN); due=(now+timedelta(seconds=35)).replace(second=0,microsecond=0)
                if due<=now+timedelta(seconds=12): due+=timedelta(minutes=1)
                assert due.date().isoformat()==day
                # Both original slot IDs use the same near-time test schedule.
                for slot in ("evening","late"):
                    task=f"{TASK}/video_{slot}"
                    cfg=call("POST",task,{"action":"set_schedule","at":due.strftime("%H:%M"),"weekday":None,"expected_version":0})
                    call("POST",task,{"action":"set_enabled","enabled":True,"expected_version":cfg["version"]})
                def done(call,slot):
                    rows=call("GET",f"{TASK}/video_{slot}/runs?date={day}")
                    return rows[0] if rows and rows[0]["finished_at"] else None
                end=time.monotonic()+50+(due-datetime.now(CN)).total_seconds()
                while not ((even:=done(call,"evening")) and (late:=done(call,"late"))):
                    assert time.monotonic()<end,traffic
                    time.sleep(.25)
                e=even["result"]["platforms"]
                l=late["result"]["platforms"]
                # An unrelated Bilibili test lane is unregistered; the two new lanes still run.
                assert len(e[2]["samples"])==len(e[3]["samples"])==len(l[2]["samples"])==len(l[3]["samples"])==2,(even,late)
                assert traffic[current:]==[LIST,METRICS,WX_LIST]*2,traffic
                view=call("GET",f"/api/days/{day}")["video_metrics"]
                assert all(not p["live_verified"] for p in view["platforms"] if p["platform"] in ("youtube","wechat"))
                assert any(s["metric"]=="video_views" and s["platform"]=="youtube" and s["delta"]==20 and s["period"]=="since_published" for s in view["samples"])
                overview=call("GET","/api/social-overview")
                for p in ("youtube","wechat"):
                    platform=next(row for row in overview["platforms"] if row["id"]==p)
                    assert platform["works"]["state"]=="unknown" and not platform["work_metrics"]["observations"],platform
                with sync_playwright() as pw:
                    browser,page,base=isolated_browser(pw,n)
                    try:
                        page.goto(base+f"?date={day}&view=insights")
                        pane=page.get_by_role("region",name="视频指标",exact=True)
                        expect(pane).to_contain_text("YouTube · 19:00 班")
                        expect(pane).to_contain_text("微信视频号 · 23:45 晚班")
                        expect(pane).to_contain_text("Views 1,254次 · 发布至今 · 隔离样页")
                        expect(pane).to_contain_text("Impressions 0次")
                    finally: browser.close()
                mode["case"]="hold"
                stopped=read(call,"youtube","hit-stop")["receipt"]
                assert stopped["result"]["status"]=="rate_limit" and stopped["result"]["http_status"]==429,stopped
                stop_count=len(traffic)
                held=read(call,"youtube","held")["receipt"]
                assert held["result"]["status"]=="account_stop" and held["result"]["navigation_sent"] is False and len(traffic)==stop_count
                assert read(call,"wechat","unaffected")["receipt"]["result"]["status"]=="observed" and traffic[stop_count:]==[WX_LIST]
                stop_count=len(traffic)
                assert PUBLISH.read_bytes()==receipt
            with sqlite3.connect(db) as c:
                c.execute("UPDATE task_runs SET status='running',finished=NULL WHERE id=?",(int(even["run_id"]),))
            with server(db,n,origin) as call:
                recovered=done(call,"evening")
                assert recovered["result"]["replayed"] is False
                assert recovered["result"]["platforms"][2]["samples"]==e[2]["samples"]
                assert recovered["result"]["platforms"][3]["samples"]==e[3]["samples"]
                assert len(traffic)==stop_count
            out=folder/"verification.json"
            out.write_text(json.dumps({"binary_sha256":sha256(BIN.read_bytes()).hexdigest(),"scope":"isolated creator DOM samples, no real sites",
                "original_receipt_sha256":sha256(receipt).hexdigest(),"original_target_status":{p:source["platforms"][p]["status"] for p in ("youtube","channels")},
                "targets":targets,"youtube":ok,"wechat":w,"wrong_account":wrong,"wrong_work":badwork,"wrong_period":badperiod,
                "wechat_wrong_work":wx_wrong,"evening":even,"late":late,"ui_verified":True,"recovered":recovered,
                "observed_429":stopped,"hold":held,"requests":traffic},
                ensure_ascii=False,indent=2),encoding="utf-8")
            print(out)
        finally:
            peer.shutdown();thread.join(timeout=5)

if __name__=="__main__":
    main()
