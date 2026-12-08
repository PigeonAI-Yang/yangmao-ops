"""Exercise the shared real wall clock against the short-post publish-role editor."""
from datetime import datetime
from hashlib import sha256
from pathlib import Path
from tempfile import mkdtemp
from threading import Event
import json
import sqlite3
import subprocess
import sys

from article_delivery import ASSETS, BIN, FIREFOX, SHORT, listener, platform, wait_for
from article_ocria import timed_dispatch
from operations import CN, DAY, ROOT, port, request


def main(mode):
    day=datetime.now(CN).date().isoformat()
    api=f"/api/days/{day}"
    fact="P-20261128-02"
    media_id="62dfef6b5f446d297ed85f6b2dea11797283a28e5a9f0d6da1e2dfd4474d4e94"
    folder=Path(mkdtemp(prefix="short-dispatch-loopback-",dir=ROOT/"state"))
    db=folder/"work.sqlite3"
    profile=folder/"firefox"
    profile.mkdir()
    (profile/"prefs.js").touch()
    prefs={"network.proxy.type":1,"network.proxy.http":"127.0.0.1","network.proxy.http_port":1,
        "network.proxy.ssl":"127.0.0.1","network.proxy.ssl_port":1,"network.proxy.no_proxies_on":"localhost,127.0.0.1",
        "browser.aboutwelcome.enabled":False,"browser.startup.homepage_override.mstone":"ignore","browser.startup.page":0}
    (profile/"user.js").write_text("".join(f"user_pref({json.dumps(k)}, {json.dumps(v)});\n" for k,v in prefs.items()),encoding="utf-8")
    with sqlite3.connect((ROOT/"state/ops.sqlite3").as_uri()+"?mode=ro",uri=True) as original,sqlite3.connect(db) as copy:
        original.backup(copy)
        title,body=copy.execute("SELECT title,body FROM draft_versions WHERE day=? AND fact=? AND channel='x' AND rev=2",
            (DAY,fact)).fetchone()
        mime,content=copy.execute("SELECT mime,bytes FROM local_media WHERE day=? AND fact=? AND id=?",
            (DAY,fact,media_id)).fetchone()
        assert sha256(content).hexdigest()==media_id
        old,=copy.execute("SELECT body FROM snapshots WHERE day=?",(DAY,)).fetchone()
        copy.execute("INSERT OR REPLACE INTO snapshots VALUES(?,?,1)",(day,old))
        copy.execute("DELETE FROM firefox_account_stops")
        copy.execute("DELETE FROM firefox_slots")
        copy.execute("DELETE FROM browser_route_policy WHERE lane='x-short'")
        changed=copy.execute("UPDATE firefox_profiles SET profile=? WHERE lane='x-short'",(str(profile),))
        assert changed.rowcount==1
    number=port()
    call=request(number)
    with platform() as (origin,fixture):
        fixture.update(clock_publish=True,route=SHORT,block_feed=mode in ("dispatch_restart","dispatch_restart_disabled"),feed_release=Event())
        args=[BIN,"serve","--daily","--port",str(number),"--db",db,"--assets",ASSETS,
              "--firefox-observer",FIREFOX,"--firefox-fixture-origin",origin,"--x-dispatch-fixture"]
        with subprocess.Popen(args,cwd=ROOT,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,
                creationflags=subprocess.CREATE_NO_WINDOW) as service:
            route=None
            try:
                wait_for(lambda:listener(number))
                work=api+"/role-work"
                write=f"{api}/drafts/{fact}/x"
                layout={"cover":media_id,"images":[]}
                assert call("POST",f"{api}/media/{fact}",content,mime=mime)["id"]==media_id
                version=call("PUT",write,{"title":title,"body":body,"layout":layout,"expected_revision":0})["revision"]
                call("POST",write+"/workflow",{"action":"approve","revision":version})
                def new(kind,assignee,recipient):
                    response=call("POST",work,{"action":"assign","actor":"统筹","kind":kind,"fact":fact,
                        "request_key":"short-dispatch-isolated-"+kind,"title":title,"brief":"隔离短帖真时钟验收",
                        "assignee":assignee,"recipient":recipient})
                    return max(row["id"] for row in response["tasks"])
                writer=new("short","隔离执笔","统筹")
                task=new("publish","统筹","隔离验收")
                call("POST",work,{"action":"claim","id":writer,"actor":"隔离执笔"})
                call("POST",work,{"action":"deliver","id":writer,"actor":"隔离执笔",
                    "result":"独立短稿", "binding":{"fact":fact,"channel":"x","revision":version}})
                call("POST",work,{"action":"receive","id":writer,"actor":"统筹","package":1})
                call("POST",work,{"action":"claim","id":task,"actor":"统筹"})
                fixture["short_key"]=f"short:{task}"
                route=f"{work}/{task}/browser"
                call("POST",route,{"action":"reserve","actor":"统筹","lane":"x-short","object":origin+SHORT})
                def action(name):
                    return call("POST",route+"/draft",{"action":name,"actor":"统筹"})
                assert action("start")["connected"]
                assert action("open")["page"]["type"]=="short_composer"
                for _ in range(50):
                    progress=action("fill_short")
                    if progress.get("short_prefill")!="continue_text":
                        break
                assert progress["short_prefill"]=="body_verified_image_pending",progress
                image=action("apply_short_media")
                assert image["short_prefill"]=="body_and_one_image_visible",image
                assert fixture["uploads"]==1 and fixture["cover_trusted"] and fixture["keys"]>0
                result=timed_dispatch(call,route,version,db,fixture,service,args,number,mode,write,title,body.strip(),layout,channel="x")
                result.update(binary_sha256=sha256(BIN.read_bytes()).hexdigest(),trusted_keys=fixture["keys"],
                    media_sha256=media_id,media_uploads=fixture["uploads"],source_task=writer)
                (folder/"verification.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf-8")
                print(folder/"verification.json")
            finally:
                if route and service.poll() is None:
                    try:
                        call("POST",route,{"action":"release","actor":"统筹","result":"no_action","evidence":"隔离测试结束"})
                    except (AssertionError,OSError):
                        pass
                if service.poll() is None:
                    service.terminate()
                service.wait(timeout=8)


if __name__=="__main__":
    main(sys.argv[1] if len(sys.argv)>1 else "dispatch")
