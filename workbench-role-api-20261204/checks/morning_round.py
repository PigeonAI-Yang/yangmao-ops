"""Use the real Rust morning start/resume entry with three isolated Firefox profiles."""
from contextlib import contextmanager
from hashlib import sha256
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import mkdtemp
from threading import Thread
from urllib.parse import urlsplit, parse_qs
import json
import os
import sqlite3
import subprocess
import time

from firefox_draft import FIREFOX, listener
from operations import ROOT, port, request

BIN=Path(os.environ.get("YANGMAO_OPS_TEST_BIN",ROOT/"target/morning-round/debug/yangmao-ops.exe"))
DAY="2026-11-28"
SITE=ROOT.parent/"yangmao-web"


@contextmanager
def fixture():
    requested=[]
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            route=urlsplit(self.path)
            name=route.path.rsplit("/",1)[-1]
            requested.append(self.path)
            body=""
            code=200
            if name=="w1a":
                body="<main>official current price marker</main>"
            elif name=="w1hold":
                code=429
            elif name=="w1after":
                body="<main>forbidden test: should not be requested</main>"
            elif name.isdecimal() and len(name)==19:
                body="""<button data-testid="SideNav_AccountSwitcher_Button">@sample</button>
                 <main style="height:6000px"><div id="timeline"></div></main>
                 <script>
                 const rows=(a,b)=>Array.from({length:b-a+1},(_,index)=>{
                    const n=index+a;
                    const time=n<2?'2026-11-28T00:00:00+08:00':'2026-11-26T00:00:00+08:00';
                    return `<article data-testid="tweet"><a href="/fixture/status/${1000000000000000+n}">
                    <time datetime="${time}">time</time></a><p data-testid="tweetText">fixture post ${n}</p></article>`;
                 }).join('');
                 const paint=()=>{document.querySelector('#timeline').innerHTML=scrollY<100?rows(0,3):scrollY<540?rows(2,6):rows(4,8)};
                 addEventListener('scroll',paint);paint();
                 </script>"""
            elif name.startswith("v2ex-") and "/forum-topic/" not in route.path:
                p=int(parse_qs(route.query).get("p",["1"])[0])
                root=f"/round/forum-topic/{name}-{p}"
                tail='<a rel="next" href="?p=2">下一页</a>' if p==1 else '<p data-listing-end="true">末页</p>'
                body=f"""<main><span aria-current="page">{p}</span>
                  <article><a data-intake-topic href="{root}">有回执的题 {p}</a>
                  <time datetime="2026-11-28T03:00:00+08:00">within window</time><span data-reply-count>2</span></article>
                  {tail}</main>"""
            elif "/forum-topic/" in route.path:
                reply="" if name=="v2ex-gemini-2" else '<p data-intake-reply>实际可见回复</p>'
                body=f'<main><article><h1>主题</h1><p data-intake-topic-body>实际首帖正文</p>{reply}</article></main>'
            elif name in ("LocalLLaMA","ClaudeAI","cursor","GoogleGeminiAI") and "/reddit-topic/" not in route.path:
                body=f'<main><shreddit-post post-title="样本" permalink="/round/reddit-topic/{name}">样本</shreddit-post></main>'
            elif "/reddit-topic/" in route.path:
                body="<main><shreddit-post post-title='样本' created-timestamp='2026-11-28T00:10:00Z'><div slot='text-body'>实际正文</div></shreddit-post></main>"
            elif name in ("HN","routine-search"):
                body="<main><h1>固定范围样本</h1><p>只可作为发现线索</p></main>"
            else:
                code=404
            data=("<meta charset='utf-8'><title>Fixture</title>"+body).encode()
            self.send_response(code)
            self.send_header("Content-Type","text/html; charset=utf-8")
            self.send_header("Content-Length",str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        def log_message(self,*args):
            pass
    with ThreadingHTTPServer(("127.0.0.1",0),Handler) as server:
        t=Thread(target=server.serve_forever,daemon=True)
        t.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}",requested
        finally:
            server.shutdown()
            t.join()


def args(*clauses):
    p=subprocess.run([BIN,*map(str,clauses)],cwd=ROOT,capture_output=True,encoding="utf-8",timeout=15)
    assert p.returncode==0,p.stderr
    return json.loads(p.stdout)


def wait_status(db,attempt, seconds=100):
    deadline=time.monotonic()+seconds
    while time.monotonic()<deadline:
        v=args("morning","status","--date",DAY,"--db",db)
        if v["attempt"]==attempt and v["state"]=="partial":
            return v
        assert v["state"]!="reconcile",v
        time.sleep(.3)
    raise AssertionError("morning worker did not settle")


def main():
    folder=Path(mkdtemp(prefix="native-first-pass-",dir=ROOT/"state"))
    db=folder/"round.sqlite3"
    source=folder/"round-plan.json"
    prefs={"network.proxy.type":1,"network.proxy.http":"127.0.0.1","network.proxy.http_port":1,
           "network.proxy.ssl":"127.0.0.1","network.proxy.ssl_port":1,"network.proxy.no_proxies_on":"localhost,127.0.0.1",
           "browser.aboutwelcome.enabled":False,"browser.startup.homepage_override.mstone":"ignore",
           "browser.shell.checkDefaultBrowser":False,"browser.startup.page":0}
    for lane in ["x-intake","forum","reddit"]:
        profile=folder/lane
        profile.mkdir()
        (profile/"prefs.js").write_text("",encoding="utf-8")
        (profile/"user.js").write_text("".join(f"user_pref({json.dumps(k)}, {json.dumps(v)});\n" for k,v in prefs.items()),
                                       encoding="utf-8")
        args("browser-work","configure","--lane",lane,"--profile",profile,
             "--account","@ymtuanlive" if lane=="x-intake" else "fixture","--db",db)
    with fixture() as (origin,seen):
        w1=folder/"w1.json"
        w1.write_text(json.dumps({"date":DAY,"sources":[
            {"id":p,"url":origin+"/round/"+p,"markers":["current price marker"]} for p in ["w1a","w1hold","w1after"]]}),encoding="utf-8")
        source.write_text(json.dumps({"date":DAY,"mode":"fixture","firefox":str(FIREFOX),"loopback":origin,
            "w1_plan":str(w1),"w1_sha256":sha256(w1.read_bytes()).hexdigest(),
            "holds":{"linux-do-welfare":"fixture: an existing Challenge receipt prohibited requests"}}),encoding="utf-8")
        common=["--date",DAY,"--db",db,"--site",SITE,"--round-plan",source]
        started=args("morning","start",*common,"--round-limit","8")
        assert args("morning","start",*common)["attempt"]==started["attempt"]
        first=wait_status(db,1)
        assert first["round"]["settled"]==8
        assert first["round"]["x_proven_lists"]==6,first["round"]["stages"][:6]
        paths_before=[p for p in seen if "/208" in p or "/210" in p]
        args("morning","resume",*common)
        final=wait_status(db,2)
        assert final["round"]["settled"]==18 and final["round"]["native_production_complete"] is False
        rows={r["source"]:r for r in final["round"]["stages"]}
        assert rows["v2ex-create"]["topic_bodies"]==2 and rows["v2ex-create"]["state"]=="fixture_forum_boundary",rows["v2ex-create"]
        assert rows["v2ex-gemini"]["pending_topics"]==1 and rows["v2ex-gemini"]["state"]=="fixture_forum_partial"
        assert rows["linux-do-welfare"]["new_request"] is False
        assert [r["state"] for r in rows["W1"]["dispositions"]]==["captured","denied","protected_stop"],rows["W1"]
        assert rows["GoogleGeminiAI"]["usable_details"]==1 and rows["LocalLLaMA"]["coverage"] is False
        assert rows["HN"]["state"]==rows["routine-search"]["state"]=="fixture_discovery_sample"
        assert all(p not in seen for p in ["/round/linux-do-welfare","/round/w1after"])
        assert [p for p in seen if "/208" in p or "/210" in p]==paths_before
        assert args("morning","resume",*common)["attempt"]==2
        num=port()
        get=request(num)
        with subprocess.Popen([BIN,"serve","--port",str(num),"--db",db,"--site",SITE],cwd=ROOT,
                stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,creationflags=subprocess.CREATE_NO_WINDOW) as app:
            try:
                for _ in range(60):
                    if listener(num): break
                    time.sleep(.1)
                day=get("GET",f"/api/days/{DAY}")
                materials=day["native_material"]
                assert all(m["fixture"] is True for m in materials)
                obj=next(m for m in materials if m["source"]=="v2ex-create" and "/forum-topic/" in m["url"])
                raw=get("GET",f"/api/days/{DAY}/native-material/{obj['id']}")
                assert json.loads(raw)["body"]=="实际首帖正文"
            finally:
                app.terminate()
                app.wait(timeout=8)
        proof={"scope":"loopback, three dedicated Firefox profiles plus the Rust static reader",
            "binary_sha256":sha256(BIN.read_bytes()).hexdigest(),"first":first["round"],
            "resumed":final["round"],"browser_paths":seen,"inbox_items":len(materials),
            "early_stages_not_reread":True,"raw_article_read_back":True}
        target=folder/"verification.json"
        target.write_text(json.dumps(proof,ensure_ascii=False,indent=2),encoding="utf-8")
        print(target)


if __name__=="__main__":
    main()
