"""Verify workbench browser policy and managed tab reuse using loopback only."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import mkdtemp
from threading import Thread
from hashlib import sha256
import json
import sqlite3
import subprocess

from operations import ROOT, BIN, port, request, server


def main():
    root = Path(mkdtemp(prefix="browser-routing-", dir=ROOT/"state"))
    db = root/"fixture.sqlite3"

    def cli(*args):
        run=subprocess.run([BIN,*map(str,args),"--db",db],cwd=ROOT,text=True,encoding="utf-8",
                           capture_output=True,timeout=40)
        assert run.returncode==0,run.stderr
        return json.loads(run.stdout)

    def profile(name):
        folder=root/name
        folder.mkdir()
        (folder/"prefs.js").write_text("",encoding="utf-8")
        prefs={"network.proxy.type":1,"network.proxy.http":"127.0.0.1","network.proxy.http_port":1,
            "network.proxy.ssl":"127.0.0.1","network.proxy.ssl_port":1,"network.proxy.no_proxies_on":"localhost,127.0.0.1",
            "browser.aboutwelcome.enabled":False,"browser.startup.homepage_override.mstone":"ignore","browser.startup.page":0}
        (folder/"user.js").write_text("".join(f"user_pref({json.dumps(k)}, {json.dumps(v)});\n" for k,v in prefs.items()),encoding="utf-8")
        return folder

    discovered=cli("browser-work","discover")
    assert next(d for d in discovered if d["engine"]=="firefox")["can_launch_managed"]
    assert not any(d["can_launch_managed"] for d in discovered if d["engine"]!="firefox")
    cli("browser-work","configure","--lane","bilibili-metrics","--profile",profile("metrics"),"--account","3747586991197374")
    cli("browser-work","configure","--lane","x-article","--profile",profile("editor"),"--account","@ymtuanlive")
    targets=("bilibili-metrics","x-metrics","youtube-metrics","wechat-video-metrics")
    number=port()
    path="/api/browser-routing"
    call=request(number)
    with server(db,number):
        baseline=call("GET",path)
        assert all(r["recommended"]["strategy"]=="shared" for r in baseline["routes"] if r["lane"] in targets)
        for lane in targets:
            call("POST",path,{"lane":lane,"engine":"auto","strategy":"shared",
                             "profile_lane":"bilibili-metrics","group":"video-metrics"})
        call("POST",path,{"lane":"x-article","engine":"auto","strategy":"exclusive"})
        call("POST",path,{"lane":"x-intake","engine":"auto","strategy":"shared",
                         "profile_lane":"bilibili-metrics","group":"video-metrics"},status=409)
        call("POST",path,{"lane":"wechat-video-metrics","engine":"edge","strategy":"exclusive"},status=409)
        saved=call("GET",path)
    with server(db,number):
        restarted=call("GET",path)
        assert saved==restarted
        with sqlite3.connect(db) as conn:
            conn.execute("INSERT INTO firefox_slots(task,lane,actor,object,state,created_at,updated_at) VALUES (901,'x-article','统筹','draft','reserved','fixture','fixture')")
        refused=call("POST",path,{"lane":"x-article","engine":"firefox","strategy":"exclusive"},status=409)
        assert "原占用" in refused["error"],refused
        assert next(r for r in call("GET",path)["routes"] if r["lane"]=="x-article")["configured"]["engine"]=="auto"

    navigations=[]
    class Page(BaseHTTPRequestHandler):
        def do_GET(self):
            lane=self.path.removeprefix("/metrics/")
            if lane not in targets and self.path!="/wrong":
                self.send_error(404)
                return
            navigations.append(self.path)
            body=f"<!doctype html><main data-metrics-lane='{lane}'>Fixture</main>".encode()
            self.send_response(200)
            self.send_header("Content-Type","text/html; charset=utf-8")
            self.send_header("Content-Length",str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        def log_message(self,*_): pass

    with ThreadingHTTPServer(("127.0.0.1",0),Page) as host:
        runner=Thread(target=host.serve_forever,daemon=True)
        runner.start()
        try:
            flags=("browser-work","verify-tabs","--group","video-metrics","--firefox-fixture-origin",f"http://127.0.0.1:{host.server_port}")
            shared=cli(*flags)
            assert len(set(shared["tabs"].values()))==4
            assert len([r for r in shared["observations"] if r.get("status")=="reused"])==8
            assert len(navigations)==4 and shared["platform_writes"]==0
            wrong=cli(*flags,"--wrong-page","x-metrics")
            assert wrong["pid"]!=shared["pid"] and set(wrong["tabs"].values()).isdisjoint(shared["tabs"].values())
            blocked=[r for r in wrong["observations"] if r.get("status")=="wrong_page_blocked"]
            assert len(blocked)==2 and all(r["input_actions"]==0 for r in blocked)
            assert navigations.count("/wrong")==1 and all(navigations.count("/metrics/"+lane)==2 for lane in targets)
        finally:
            host.shutdown()
            runner.join(timeout=5)
    result={"binary_sha256":sha256(BIN.read_bytes()).hexdigest(),"discovered":discovered,
        "reloaded_policies":restarted,"shared":shared,"wrong_page":wrong,"loopback_requests":navigations,
        "active_original_change_refused":True}
    (root/"verification.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf-8")
    print(root/"verification.json")


if __name__=="__main__":
    main()
