"""Exercise the actual Rust morning entrance against a disposable local Edge."""
from ctypes import byref, windll, wintypes
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import mkdtemp
from urllib.request import urlopen
import json
import os
import sqlite3
import subprocess
import threading
import time

from playwright.sync_api import expect, sync_playwright
from operations import ROOT, DAY, isolated_browser, port, request
from role_versions import local_server

EXE = Path(os.environ.get("YANGMAO_OPS_TEST_BIN",ROOT/"target/native-x/debug/yangmao-ops.exe"))
EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
LIST = "2082851520417255750"
DAY_END = datetime.fromisoformat(DAY+"T07:30:00+08:00")


def wait(fn, seconds=15):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            if result := fn():
                return result
        except OSError:
            pass
        time.sleep(0.08)
    raise AssertionError("timeout")


def birth(pid):
    api = windll.kernel32
    api.OpenProcess.restype = wintypes.HANDLE
    handle = api.OpenProcess(0x1000, False, pid)
    try:
        assert handle
        values = [wintypes.FILETIME() for _ in range(4)]
        assert api.GetProcessTimes(wintypes.HANDLE(handle), *(byref(x) for x in values))
        return str(values[0].dwHighDateTime * 2**32 + values[0].dwLowDateTime)
    finally:
        api.CloseHandle(wintypes.HANDLE(handle))


def markup(scenario):
    times = [(DAY_END-timedelta(hours=n)).isoformat() for n in [2,4,6,8,25,26,27,28,29,30,31,32]]
    return ("""<!doctype html><title>AI Frontier local fixture</title>
<style>body{min-height:6000px}#pane{position:fixed;top:10px;left:10px;width:500px}
article{display:block;min-height:36px}</style>
<main id=pane><button data-testid="SideNav_AccountSwitcher_Button">Account</button><div id=feed></div></main>
<script>
const times=TIMES, mode="SCENARIO";
let statusRequested=false;
function render(){
    const step=Math.min(480,Math.trunc(innerHeight*.5));
    const batch=Math.min(Math.floor((scrollY+.1)/step),4);
    const start=mode==='gap' && batch>0?7:batch*2;
    feed.innerHTML=times.slice(start,start+4).map((t,i)=>{
      const n=start+i;
      const id=String(2126310000000000000n+BigInt(n));
      return `<article data-testid="tweet"><a href="/sample/status/${id}"><time datetime="${t}">${t}</time></a>
            <div data-testid="tweetText">原文 ${n}（提及验证码）</div></article>`;
    }).join('');
    if(mode==='limited' && batch>0 && !statusRequested){
      statusRequested=true; fetch('/list-response').catch(()=>{});
    }
}
window.addEventListener('scroll', render);
render();
if(mode==='recovered'){
  history.replaceState(null,'','/temporary-state');
  setTimeout(()=>history.replaceState(null,'','/list'),600);
}
</script>""".replace("TIMES",json.dumps(times)).replace("SCENARIO",scenario)).encode()


def run(sample, scenario, cdp, host, proc, calls):
    db=sample/"morning.sqlite3"
    sqlite3.connect(db).close()
    web=f"http://127.0.0.1:{host}/list"
    targets=wait(lambda: json.load(urlopen(f"http://127.0.0.1:{cdp}/json/list", timeout=0.75)))
    blank = scenario in ("positive","nav_limited","recovered")
    page=next(t for t in targets if t["url"]==("about:blank" if blank else web))
    plan=sample/"plan.json"
    plan.write_text(json.dumps({"date":DAY,"list":LIST,"port":cdp,"browser_pid":proc.pid,
        "browser_birth":birth(proc.pid),"target":page["id"],"profile":"isolated-fixture","fixture_url":web,
        "start_blank":blank}),
        encoding="utf-8")

    def cli(action, n=None):
        args=[str(EXE),"morning",action,"--db",str(db),"--date",DAY]
        if action in ("start","resume","recover-x-start"):
            args+=["--x-plan",str(plan),"--x-fixture"]
            if n is not None:
                args+=["--x-batch-fixture",str(n)]
        return json.loads(subprocess.check_output(args,cwd=ROOT,encoding="utf-8",timeout=30))

    def finished(n):
        def get():
            state=cli("status")
            if state.get("state")=="reconcile":
                raise AssertionError((state,Path(state["evidence"]).with_name(f"{n}.log").read_text(encoding="utf-8")))
            return state if state.get("state")=="partial" and state.get("attempt")==n else None
        return wait(get)

    assert cli("start",1)["attempt"]==1
    first=finished(1)
    if scenario=="nav_limited":
        r=first["x_receipt"]
        assert r["status"]["http_status"]==429 and r["pending_action"],r
        assert cli("resume")["attempt"]==1 and calls.count("/list")==1
        return {"scenario":scenario,"first":first["evidence"],"stop":r["status"],
            "requests":calls,"no_second_navigation":True}
    final_attempt=2
    if scenario=="recovered":
        assert first["x_receipt"]["status"]["reason"]=="tab_changed" and first["x_receipt"]["pending_action"], first
        assert cli("resume")["attempt"]==1
        wait(lambda:next((t for t in json.load(urlopen(f"http://127.0.0.1:{cdp}/json/list",timeout=1)) if t["url"]==web),None))
        assert cli("recover-x-start")["attempt"]==2
        recovered=finished(2)["x_receipt"]
        assert recovered["status"]["recovered_initial_navigation"] and recovered["viewports"]==1,recovered
        assert recovered["status"]["nav_http_status"]==200 and not recovered["pending_action"]
        final_attempt=3
    else:
        assert first["x_receipt"]["status"]["reason"]=="slice_budget",first["x_receipt"]
        assert first["x_receipt"]["viewports"]==1
        assert cli("start")["attempt"]==1
    assert cli("resume")["attempt"]==final_attempt
    assert calls.count("/list")==1
    end=finished(final_attempt)
    assert cli("resume")["attempt"]==final_attempt
    r=end["x_receipt"]
    assert not r["complete"] and r["window_unique"]==4
    if scenario in ("positive","recovered"):
        assert r["list_complete"] is True and r["viewports"]>2, r
        assert r["status"]["reason"]=="boundary_reached"
    elif scenario=="gap":
        assert r["list_complete"] is False and r["status"]["reason"]=="timeline_gap",r
    else:
        assert r["list_complete"] is False and r["status"]["http_status"]==429, r
        assert r["status"]["retry_after"]=="7200"
        assert datetime.fromisoformat(r["status"]["not_before"]) > datetime.now(timezone.utc)+timedelta(minutes=119)
        assert calls.count("/list-response")==1,calls

    api=port()
    with local_server(db,api):
        day=request(api)("GET",f"/api/days/{DAY}")
        item=day["native_material"][0]
        assert day["complete"] is False and item["kind"]=="x-list" and item["fixture"] is True
        url=f"http://127.0.0.1:{api}/api/days/{DAY}/native-material/{item['id']}"
        with urlopen(url,timeout=4) as f:
            raw=f.read()
        assert sha256(raw).hexdigest()==r["raw_sha256"]==item["sha256"]
        data=json.loads(raw)
        assert data["window_unique"]==4 and data["boundary"]["complete"]==r["list_complete"]
        if scenario=="positive":
            with sync_playwright() as pw:
                browser,p,base=isolated_browser(pw,api)
                try:
                    p.goto(base)
                    p.get_by_role("button",name="收件箱",exact=True).click()
                    expect(p.get_by_text("X · AI 前沿",exact=True)).to_be_visible()
                    expect(p.get_by_role("link",name="查看名单原件",exact=False)).to_have_attribute("href", f"/api/days/{DAY}/native-material/{item['id']}")
                finally:
                    browser.close()
    return {"scenario":scenario,"started_from_blank":blank,"plan":str(plan),"first":first["evidence"],"final":end["evidence"],
        "recovered_initial_navigation":scenario=="recovered",
        "same_tab_resumed":True,"deduped_count":r["window_unique"],"repeated_starts":2,
        "range_complete":r["list_complete"],"stop":r["status"],"receipt":r["raw_sha256"],"requests":calls}


def main():
    work=Path(mkdtemp(prefix="native-x-local-",dir=ROOT/"state"))
    reports=[]
    for scenario in ("positive","gap","limited","nav_limited","recovered"):
        branch=work/scenario
        branch.mkdir()
        html=markup(scenario)
        calls=[]
        class Handler(BaseHTTPRequestHandler):
            def log_message(self,*_): pass
            def do_GET(self):
                calls.append(self.path)
                if self.path=="/list" and scenario=="nav_limited":
                    self.send_response(429)
                    self.send_header("Retry-After","7200")
                    self.end_headers()
                elif self.path=="/list":
                    self.send_response(200)
                    self.send_header("Content-Type","text/html; charset=utf-8")
                    self.end_headers()
                    self.wfile.write(html)
                elif self.path=="/list-response":
                    self.send_response(429)
                    self.send_header("Retry-After","7200")
                    self.end_headers()
                else:
                    self.send_error(404)
        with ThreadingHTTPServer(("127.0.0.1",0), Handler) as server:
            t=threading.Thread(target=server.serve_forever,daemon=True)
            t.start()
            host=server.server_port
            cdp=port()
            proc=subprocess.Popen([EDGE,"--headless=new","--disable-gpu","--no-first-run",
                "--no-default-browser-check","--disable-background-networking","--disable-sync",
                "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                f"--remote-debugging-port={cdp}",f"--user-data-dir={branch/'edge'}",
                "about:blank" if scenario in ("positive","nav_limited","recovered") else f"http://127.0.0.1:{host}/list"],
                creationflags=subprocess.CREATE_NO_WINDOW,
                stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            try:
                reports.append(run(branch,scenario,cdp,host,proc,calls))
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    proc.wait(8)
                server.shutdown()
    proof=work/"verification.json"
    proof.write_text(json.dumps(reports,ensure_ascii=False,indent=2),encoding="utf-8")
    print(proof)


if __name__=="__main__":
    main()
