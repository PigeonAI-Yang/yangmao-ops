"""Exercise the signed repair workflow on archived WePocketModel bytes and loopback Firefox."""
from contextlib import contextmanager
from hashlib import sha256
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import mkdtemp
from threading import Thread
import json
import sqlite3
import subprocess
from io import BytesIO

from PIL import Image
from playwright.sync_api import expect, sync_playwright
from article_ocria import read_source
from firefox_draft import FIREFOX, listener, wait_for
from operations import ASSETS, BIN, DAY, EDGE, ROOT, SITE, port, request

POST = "2125605711950614593"
DRAFT = "2125598567075303426"
URL = "https://x.com/ymtuanlive/status/" + POST
ACCOUNT = "@ymtuanlive"
ACTOR = "统筹"
PUBLIC = "/ymtuanlive/status/" + POST
EDITOR = "/compose/articles/edit/" + DRAFT
PREVIEW = "/compose/articles/preview/" + DRAFT
SOURCE = ROOT.parent/"docs/publication/wepocketmodel"
ARCHIVE = ROOT.parent/"pyaireader/.scratch/firefox_relationship_receipts/publish/articles"/("edit-"+POST)
NAMES = ("wepm-function.png","wepm-architecture.png","wepm-embedding-crop.png",
         "wepm-generation-crop.png","wepm-decision-crop.png","wepm-memory-vs-quality.png","wepm-hardware.png")


def digest(data):
    return sha256(data).hexdigest()


def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def fixture_bytes(path):
    value = path.read_bytes()
    if len(value) <= 4*1024*1024:
        return value, None
    # The signed media API has a 4 MiB limit. Keep the archived original and
    # use a losslessly re-encoded fixture copy for this otherwise untouched image.
    buf = BytesIO()
    with Image.open(BytesIO(value)) as image:
        image.save(buf, format="PNG", optimize=True)
        alt = buf.getvalue()
        with Image.open(BytesIO(alt)) as check:
            assert check.mode == image.mode and check.size == image.size and check.tobytes() == image.tobytes()
            assert len(alt) <= 4*1024*1024, (path, len(alt))
            return alt, {"file":str(path),"original":digest(value),"fixture":digest(alt),"pixel_sha256":digest(image.tobytes())}


def rows_html(rows, positions, catalog):
    output = []
    for i, row in enumerate(rows, 1):
        kind, raw = row["kind"], row["text"]
        offset = 0
        pieces = []
        for marked, text, href in row["marks"]:
            at = raw.index(text, offset)
            pieces.append(escape(raw[offset:at]))
            pieces.append(f'<a href="{escape(href,quote=True)}">{escape(text)}</a>' if marked=="link"
                          else f"<{marked}>{escape(text)}</{marked}>")
            offset = at+len(text)
        pieces.append(escape(raw[offset:]))
        joined = "".join(pieces)
        output.append(f"<{kind}><li>{joined}</li></{kind}>" if kind in ("ul","ol") else
                      "<hr>" if kind=="hr" else f"<{kind}>{joined}</{kind}>")
        if i in positions:
            slot = positions.index(i)
            key = catalog[slot]
            output.append(f'<figure data-repair-position="{slot+1}"><img style="width:110px;height:auto" '
                          f'data-repair-media="{key}" src="/media/{key}"></figure>')
    return "".join(output)


@contextmanager
def platform(db, title, rows, positions, cover, baseline, target, files):
    status = {"published":True,"current":list(baseline),"requests":[],"writes":[],
              "task":None,"hold_read":None,"corrupt_preview":False,"publish_count":0}

    class Handler(BaseHTTPRequestHandler):
        def send(self, code, data=b"", mime="text/html; charset=utf-8"):
            self.send_response(code)
            self.send_header("Content-Type",mime)
            self.send_header("Cache-Control","no-store")
            self.send_header("Content-Length",str(len(data)))
            self.end_headers()
            try:
                self.wfile.write(data)
            except OSError:
                pass

        def do_GET(self):
            if self.path.startswith("/media/"):
                value=files.get(self.path.removeprefix("/media/"))
                if value:
                    self.send(200,*value)
                    return
            kind = {PUBLIC:"public",EDITOR:"draft",PREVIEW:"preview"}.get(self.path)
            if not kind:
                self.send(404)
                return
            status["requests"].append({"path":self.path,"published":status["published"],"held":status["hold_read"]})
            # A positively identified original URL can report the article withdrawn.
            hidden = status["hold_read"]
            if kind=="public":
                phase = "published" if status["published"] else "withdrawn"
                if hidden=="withdraw": phase="published"
                if hidden=="republish": phase="withdrawn"
            else:
                phase = kind if not status["published"] else "unavailable"
            inline = list(status["current"])
            if hidden=="withdraw" and kind=="public":
                inline = baseline
            if kind=="preview" and status["corrupt_preview"]:
                inline[1],inline[0]=inline[0],inline[1]
            sheet = f'<main data-repair-surface="{kind}" data-post="{POST}" data-draft="{DRAFT}" data-author="{ACCOUNT}" data-state="{phase}">'
            if phase=="withdrawn":
                body = "<p>原帖已撤回草稿</p>"
            else:
                body = f'<h1 data-repair-title>{escape(title)}</h1><img data-repair-cover="{cover}" src="/media/{cover}" style="width:160px">'
                body += '<article data-repair-body>'+rows_html(rows,positions,inline)+"</article>"
                if kind=="public":
                    body += '<button data-repair-action="withdraw">撤回到草稿</button>'
                if kind=="draft":
                    body += '<button data-repair-action="republish">重新发布</button>'
                    body += "".join(f'<input type="file" data-repair-replace="{n}" aria-label="替换图 {n}">' for n in (3,4,5))
            wiring = """<script>
              const root=document.querySelector('main');
              function submit(op, body) {
                fetch('/ops/'+op,{method:'POST',body}).then(r=>{
                  if(r.ok && !['withdraw','republish'].includes(op))
                    root.dataset.repairWriteAck='replace';
                });
              }
              document.querySelectorAll('[data-repair-action]').forEach(el=>
                el.addEventListener('click',()=>submit(el.dataset.repairAction)));
              document.querySelectorAll('[data-repair-replace]').forEach(el=>
                el.addEventListener('change',e=>{
                  if(e.isTrusted && el.files.length===1) submit('replace_'+el.dataset.repairReplace,el.files[0]);
                }));
              </script>"""
            self.send(200,('<!doctype html><meta charset="utf-8">'+sheet+body+'</main>'+wiring).encode())

        def do_POST(self):
            step=self.path.removeprefix("/ops/")
            data=self.rfile.read(int(self.headers.get("Content-Length","0")))
            with sqlite3.connect(db) as con:
                journal=con.execute("SELECT step,kind FROM article_repair_events WHERE task=? ORDER BY seq",
                                    (status["task"],)).fetchall()
            assert journal[-1]==(step,"intent"), (step,journal)
            assert not any(w["step"]==step for w in status["writes"]),status["writes"]
            observed={"step":step,"intent_seen":True}
            if step=="withdraw":
                assert status["published"] and status["current"]==baseline
                status["published"]=False
            elif step=="republish":
                assert not status["published"] and status["current"]==target
                status["published"]=True
                status["publish_count"]+=1
            else:
                assert step.startswith("replace_") and not status["published"]
                i=int(step.split("_")[1])-1
                key=digest(data)
                assert i in (2,3,4) and key==target[i] and data==files[key][0]
                status["current"][i]=key
                observed["sha256"]=key
                observed["bytes"]=len(data)
                observed["position"]=i+1
            status["writes"].append(observed)
            # Withdraw and publication deliberately drop their UI acknowledgement.
            self.send(204,b"")

        def log_message(self,*args):
            pass

    with ThreadingHTTPServer(("127.0.0.1",0),Handler) as peer:
        thread=Thread(target=peer.serve_forever,daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{peer.server_port}",status
        finally:
            peer.shutdown()
            thread.join(timeout=5)


@contextmanager
def workbench(db,number,origin,enabled=True):
    flags=["--x-dispatch-fixture"] if enabled else []
    args=[BIN,"serve","--daily","--db",db,"--port",str(number),"--assets",ASSETS,
          "--firefox-observer",FIREFOX,"--firefox-fixture-origin",origin,*flags]
    with subprocess.Popen(args,cwd=ROOT,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,
                          creationflags=subprocess.CREATE_NO_WINDOW) as service:
        try:
            wait_for(lambda:listener(number) or service.poll() is not None)
            assert service.poll() is None,service.stderr.read().decode("utf-8",errors="replace")
            yield request(number),service.pid
        finally:
            service.terminate()
            service.wait(timeout=10)


def morning(call,number):
    admin=next(t for t in call("GET","/api/task-admin")["tasks"] if t["id"]=="morning")
    outcome=admin["external_result"]
    assert not admin["controllable"] and admin["integration"]=="not_integrated",admin
    assert admin["last_actual_run"] is None and admin["schedule"]["text"]=="07:30",admin
    assert outcome["executor"]=="原资讯采集岗" and outcome["artifact_date"]=="2026-11-29",outcome
    assert outcome["started_at"].startswith("2026-11-29T07:30:03") and outcome["status"]=="partial",outcome
    assert outcome["counts"]["candidates"]==20 and outcome["counts"]["facts"]==4,outcome
    base=SITE/"docs/operations/runs/2026-11-29"
    assert call("GET",outcome["artifact_href"])==(base/"intake.md").read_bytes()
    for name,file in (("start","first-pass-morning-run.log"),("coverage","first-pass-morning-final-status.json"),
                      ("delivery","workbench-readback-morning-final.json")):
        assert call("GET",outcome["evidence"][name])==(base/file).read_bytes()
    call("GET","/api/task-admin/morning-original/2026-11-29/not-a-receipt",status=404)
    url=f"http://127.0.0.1:{number}"
    with sync_playwright() as pw:
        browser=pw.chromium.launch(executable_path=EDGE,headless=True)
        page=browser.new_page()
        page.route("**/*",lambda r:r.continue_() if r.request.url.startswith(url+"/") else r.abort())
        page.goto(url+"/?view=task-admin")
        card=page.get_by_role("region",name="资讯晨采",exact=True)
        expect(card).to_contain_text("原班 07:30")
        expect(card).to_contain_text("工作台未接管此班")
        expect(card).to_contain_text("20 条候选")
        expect(card).to_contain_text("4 张当日事实卡")
        assert card.get_by_role("link",name="查看原资讯晨采回执").get_attribute("href")==outcome["artifact_href"]
        ui=card.inner_text()
        browser.close()
    return {"task":admin,"rendered_card":ui,"report_sha256":digest((base/"intake.md").read_bytes())}


def main():
    folder=Path(mkdtemp(prefix="wepocket-repair-",dir=ROOT/"state"))
    db=folder/"repair.sqlite3"
    profile=folder/"test-firefox"
    profile.mkdir()
    (profile/"prefs.js").touch()
    prefs={"network.proxy.type":1,"network.proxy.http":"127.0.0.1","network.proxy.http_port":1,
           "network.proxy.ssl":"127.0.0.1","network.proxy.ssl_port":1,"network.proxy.no_proxies_on":"localhost,127.0.0.1",
           "browser.startup.page":0,"browser.startup.homepage_override.mstone":"ignore","browser.aboutwelcome.enabled":False}
    (profile/"user.js").write_text("".join(f"user_pref({json.dumps(k)}, {json.dumps(v)});\n" for k,v in prefs.items()),encoding="utf-8")
    with sqlite3.connect((ROOT/"state/ops.sqlite3").as_uri()+"?mode=ro",uri=True) as original, sqlite3.connect(db) as copy:
        original.backup(copy)
        copy.execute("DELETE FROM firefox_account_stops")
        copy.execute("DELETE FROM firefox_slots")
        copy.execute("UPDATE firefox_profiles SET profile=? WHERE lane='x-article'",(str(profile),))
        copy.execute("DELETE FROM browser_route_policy WHERE lane='x-article'")
    stored=read(SOURCE/"evidence/publication.json")
    historic=read(ARCHIVE/"receipt.json")
    assert stored["url"]==historic["url"]==URL and stored["title"]==historic["title"]
    assert stored["body_blocks_verified"]==historic["body_blocks_verified"]==51
    assert [i for i in stored["images"] if stored["images"][i]["url"]!=historic["images"][i]["url"]]==["3","4","5"]
    manuscript=SOURCE/"article-publish.md"
    title,body,rows=read_source(manuscript.read_text(encoding="utf-8-sig"))
    assert title==stored["title"] and len(rows)==51
    sections=[i for i,r in enumerate(rows) if r["kind"]=="h2"]
    positions=sections[1:8]
    assert positions==[5,8,11,13,15,18,23],positions
    files={}
    original_hashes={}
    reduced=[]
    def add(path):
        raw=path.read_bytes()
        original_hashes[path]=digest(raw)
        content,note=fixture_bytes(path)
        if note: reduced.append(note)
        key=digest(content)
        files[key]=(content,"image/jpeg" if path.suffix==".jpg" else "image/png")
        return key
    cover=add(SOURCE/"cover.jpg")
    baseline=[]
    target=[]
    for index,name in enumerate(NAMES,1):
        if index in (3,4,5):
            baseline.append(add(SOURCE/(name.removesuffix(".png")+".OLD-CROP-BACKUP.png")))
            frozen=add(ARCHIVE/f"replacement-{index}.png")
            assert frozen==read(ARCHIVE/f"replacement-{index}.json")["sha256"]
            target.append(frozen)
        else:
            stable=add(SOURCE/name)
            baseline.append(stable)
            target.append(stable)
    assert [i+1 for i,(a,b) in enumerate(zip(baseline,target)) if a!=b]==[3,4,5]

    number=port()
    pids=[]
    with platform(db,title,rows,positions,cover,baseline,target,files) as (origin,seen):
        with workbench(db,number,origin) as (call,pid):
            pids.append(pid)
            fact="P-20261128-07"
            api=f"/api/days/{DAY}"
            work=api+"/role-work"
            mornings=morning(call,number)
            for key in [cover,*target]:
                value,mime=files[key]
                assert call("POST",f"{api}/media/{fact}",value,mime=mime)["id"]==key
            write=f"{api}/drafts/{fact}/x_article"
            layout={"cover":cover,"images":[{"media":k,"after":after,"alt":f"section {i}"}
                    for i,(after,k) in enumerate(zip(positions,target),1)]}
            version=call("PUT",write,{"title":title,"body":body,"expected_revision":0,"layout":layout})["revision"]
            for stage in ("approve","approve_layout"):
                call("POST",write+"/workflow",{"action":stage,"revision":version})
            def assigned(kind,who,next_role):
                answer=call("POST",work,{"action":"assign","actor":ACTOR,"kind":kind,
                    "request_key":"wepocket-loopback-repair-"+kind,"title":title,
                    "brief":"原已发稿定点修图隔离演练","assignee":who,"recipient":next_role,"fact":fact})
                return max(task["id"] for task in answer["tasks"])
            author=assigned("article","隔离作者",ACTOR)
            task=assigned("publish",ACTOR,"隔离验收")
            seen["task"]=task
            call("POST",work,{"action":"claim","id":author,"actor":"隔离作者"})
            call("POST",work,{"action":"deliver","id":author,"actor":"隔离作者","result":"原稿、封面及七个图位",
                               "binding":{"fact":fact,"channel":"x_article","revision":version}})
            call("POST",work,{"action":"receive","id":author,"actor":ACTOR,"package":1})
            call("POST",work,{"action":"claim","id":task,"actor":ACTOR})
            endpoint=f"{work}/{task}/article-repair"
            grant={"action":"grant","actor":ACTOR,"account":ACCOUNT,"original_url":URL,"draft_id":DRAFT,
                   "revision":version,"acknowledgement":"我确认允许这篇文章短时下线",
                   "replacements":[{"position":i,"old_id":baseline[i-1]} for i in (3,4,5)]}
            call("POST",endpoint,{"action":"withdraw","actor":ACTOR},409)
            denied=call("POST",endpoint,{**grant,"acknowledgement":"确认换图"},409)
            assert not seen["requests"] and not seen["writes"]
            release=call("POST",endpoint,grant)
            call("POST",endpoint,grant,409)
            sent=call("POST",endpoint,{"action":"withdraw","actor":ACTOR})
            assert sent["pending"]=="withdraw" and sent["dispatch"]=="unknown",sent
            assert not seen["published"] and len(seen["writes"])==1
            call("POST",endpoint,{"action":"withdraw","actor":ACTOR},409)

        with workbench(db,number,origin) as (call,pid):
            pids.append(pid)
            step=lambda name, code=200:call("POST",endpoint,{"action":name,"actor":ACTOR},code)
            seen["hold_read"]="withdraw"
            assert step("reconcile")["pending"]=="withdraw"
            step("withdraw",409)
            seen["hold_read"]=None
            recalled=step("reconcile")
            assert recalled["stage"]=="editing" and recalled["pending"] is None,recalled
            step("republish",409)
            for count,position in enumerate((3,4,5),1):
                pending=step("replace_next")
                assert pending["pending"]==f"replace_{position}",pending
                step("replace_next",409)
                done=step("reconcile")
                assert done["applied"]==count and done["pending"] is None,done
            seen["corrupt_preview"]=True
            bad_preview=step("verify_preview",409)
            seen["corrupt_preview"]=False
            preview=step("verify_preview")
            assert preview["stage"]=="previewed",preview
            sent=step("republish")
            assert sent["pending"]=="republish" and sent["dispatch"]=="unknown",sent
            step("republish",409)
            assert seen["published"] and seen["publish_count"]==1
        with workbench(db,number,origin) as (call,pid):
            pids.append(pid)
            step=lambda name, code=200:call("POST",endpoint,{"action":name,"actor":ACTOR},code)
            seen["hold_read"]="republish"
            assert step("reconcile")["pending"]=="republish"
            step("republish",409)
            seen["hold_read"]=None
            verified=step("reconcile")
            assert verified["stage"]=="verified" and verified["pending"] is None,verified
            assert call("GET",endpoint)==verified
            step("republish",409)
            step("withdraw",409)
        with workbench(db,number,origin,False) as (call,_):
            blocked=call("POST",endpoint,{"action":"withdraw","actor":ACTOR},409)

    assert len(set(pids))==3
    assert [a["step"] for a in seen["writes"]]==["withdraw","replace_3","replace_4","replace_5","republish"]
    assert [a["sha256"] for a in seen["writes"] if "sha256" in a]==target[2:5]
    events={(e["step"],e["kind"]):e["evidence"] for e in verified["events"]}
    before=events["withdraw","intent"]["before"]
    final=events["republish","observed"]["readback"]
    for key in ("blocks","unchanged_text_markup_sha256","cover"):
        assert before[key]==final[key]==events["preview","observed"][key]
    assert final["blocks"]==51
    assert [i+1 for i,(a,b) in enumerate(zip(before["images"],final["images"])) if a!=b]==[3,4,5]
    assert events["republish","observed"]["original_url"]==URL
    assert all(digest(path.read_bytes())==value for path,value in original_hashes.items())
    report=folder/"verification.json"
    report.write_text(json.dumps({"scope":"real Rust workbench and Firefox, only loopback article and local archive",
        "binary_sha256":digest(BIN.read_bytes()),"original_source":{"manuscript":str(manuscript),"sha256":digest(manuscript.read_bytes()),
        "first_publication_receipt_sha256":digest((SOURCE/"evidence/publication.json").read_bytes()),
        "repair_receipt_sha256":digest((ARCHIVE/"receipt.json").read_bytes()),"image_positions_after_blocks":positions,
        "lossless_fixture_encoding":reduced},"morning":mornings,"workbench_pids":pids,"missing_ack":["withdraw","republish"],
        "denied_without_acknowledgement":denied,"wrong_preview":bad_preview,"without_fixture_flag":blocked,
        "original_url":URL,"draft":DRAFT,"verified":verified,"browser_requests":seen["requests"],"platform_writes":seen["writes"]},
        ensure_ascii=False,indent=2),encoding="utf-8")
    print(report)


if __name__=="__main__":
    main()
