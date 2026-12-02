"""Bilibili creator sample candidate: reuse the existing video clock on loopback."""
from datetime import datetime, timedelta
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import subprocess
from tempfile import mkdtemp
from threading import Thread
import time

from firefox_draft import FIREFOX, listener, wait_for
from operations import ASSETS, BIN, CN, ROOT, SITE, port

UID = "3747586991197374"
ID = "BV1841tztEE3"
URL = f"https://www.bilibili.com/video/{ID}"
BACKEND = "/platform/upload-manager/article"
FOLDER = Path(mkdtemp(prefix="bili-creator-probe-", dir=ROOT/"state"))
DB = FOLDER/"probe.sqlite3"


def cli(*args):
    run = subprocess.run([BIN,*map(str,args),"--db",DB],cwd=ROOT,
        text=True,encoding="utf-8",capture_output=True,timeout=32)
    assert run.returncode==0,run.stderr
    return json.loads(run.stdout)


def main():
    state={"mode":"correct","navigation":[],"menu_opens":0,"avatar_hovers":0,"archive_requests":0}

    class Page(BaseHTTPRequestHandler):
        def do_POST(self):
            counter={"/menu-open":"menu_opens","/avatar-hover":"avatar_hovers"}[self.path]
            state[counter]+=1
            self.send_response(204)
            self.end_headers()

        def do_GET(self):
            if self.path.startswith("/x/web/archives?"):
                state["archive_requests"]+=1
                raw=json.dumps({"code":0,"data":{"arc_audits":[{"Archive":{"bvid":ID}},{"Archive":{"bvid":"BV1zzzzzzzzz"}}]}}).encode()
                self.send_response(200)
                self.send_header("Content-Type","application/json")
                self.send_header("Content-Length",str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
                return
            if self.path!=BACKEND:
                self.send_error(404)
                return
            state["navigation"].append(state["mode"])
            if state["mode"]=="login":
                content="<main><h1>扫码登录</h1></main>"
            elif state["mode"] in ("account_menu","ambiguous_menu"):
                trigger='<button aria-label="个人中心" aria-controls="account" aria-expanded="false" onclick="if(this.getAttribute(\'aria-expanded\')===\'false\'){this.setAttribute(\'aria-expanded\',\'true\');document.querySelector(\'#account\').hidden=false;fetch(\'/menu-open\',{method:\'POST\'})}">账号</button>'
                content=f"""<header>{trigger}{trigger if state["mode"]=="ambiguous_menu" else ""}
                <div id="account" role="menu" hidden><a href="https://space.bilibili.com/{UID}">我的主页</a><button>退出登录</button></div></header>
                <main><a href="https://space.bilibili.com/11111">另一个作者</a></main>"""
            else:
                uid=UID if state["mode"]!="wrong_account" else "111111"
                value="1.2万" if state["mode"]=="rounded" else "1,248"
                header=f'<a href="https://space.bilibili.com/{uid}">创作者</a>'
                if state["mode"].startswith("avatar_"):
                    case=state["mode"]
                    destination={"avatar_direct":f"https://space.bilibili.com/{UID}/?from=creator",
                        "avatar_wrong":"https://space.bilibili.com/111111",
                        "avatar_unbound":f"https://space.bilibili.com.example/{UID}"}.get(case,"javascript:void(0)")
                    popup=case=="avatar_panel"
                    relation='aria-describedby="creator-tooltip"' if popup else ""
                    listener=r'''onmouseenter="document.getElementById('creator-tooltip').hidden=false;fetch('/avatar-hover',{method:'POST'})"'''
                    header+=f"""<span class="el-popover__reference-wrapper">
                        <a class="avatar el-popover__reference" href="{destination}" {relation} {listener}><img alt=""></a>
                        </span>"""
                    # The actual popover may be detached into body. Only the explicit relation binds it.
                    content=('<div id="creator-tooltip" class="el-popover" role="tooltip" hidden>'
                        f'<a href="https://space.bilibili.com/{UID}">我的空间</a></div>') if popup else (
                        f'<div class="el-popover" role="tooltip"><a href="https://space.bilibili.com/{UID}">我的空间</a></div>')
                else:
                    content=""
                content+=f"""<header>{header}</header>
                <main><article class="article-item" data-bvid="{ID}">
                <a href="{URL}">TypingMind</a><span>播放量</span><span>{value}</span></article>
                <article class="article-item"><a href="https://www.bilibili.com/video/BV1zzzzzzzzz">TypingMind</a>
                <span>播放量：999</span></article></main>"""
            raw=("<!doctype html><meta charset=utf-8>"+content).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type","text/html; charset=utf-8")
            self.send_header("Content-Length",str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self,*_): pass

    profile=FOLDER/"fixture-profile"
    profile.mkdir()
    (profile/"prefs.js").write_text("",encoding="utf-8")
    settings={"network.proxy.type":1,"network.proxy.http":"127.0.0.1","network.proxy.http_port":1,
        "network.proxy.ssl":"127.0.0.1","network.proxy.ssl_port":1,"network.proxy.no_proxies_on":"localhost,127.0.0.1",
        "browser.aboutwelcome.enabled":False,"browser.startup.homepage_override.mstone":"ignore","browser.startup.page":0}
    (profile/"user.js").write_text("".join(f"user_pref({json.dumps(k)}, {json.dumps(v)});\n" for k,v in settings.items()),encoding="utf-8")
    cli("browser-work","configure","--lane","bilibili-metrics","--account",UID,"--profile",profile)
    with ThreadingHTTPServer(("127.0.0.1",0),Page) as peer:
        thread=Thread(target=peer.serve_forever,daemon=True)
        thread.start()
        origin=f"http://127.0.0.1:{peer.server_port}"
        args=["--url",URL,"--firefox-observer",FIREFOX,"--firefox-fixture-origin",origin]
        actual=cli("video-collection","probe-bili",*args)
        assert actual["result"]["status"]=="observed" and actual["result"]["value"]=="1248",actual
        for setting,expected in (("wrong_account","account_mismatch"),("rounded","metric_unconfirmed")):
            state["mode"]=setting
            failure=cli("video-collection","probe-bili",*args)
            assert failure["result"]["status"]==expected and "value" not in failure["result"],failure
        assert failure["result"]["archive_lookup"]["verified_work_matches"]==1
        assert not failure["result"]["archive_lookup"]["playback_field_observed"]
        assert state["archive_requests"]==1
        state["mode"]="correct"
        at=datetime.now(CN)+timedelta(seconds=7)
        day=at.date().isoformat()
        command=["video-collection","schedule","--date",day,"--archive-day","2026-11-27","--site",SITE,
            "--slot","evening","--at",at.isoformat(),"--probe-bili",*args]
        assert cli(*command)["jobs"][0]["state"]=="queued"
        assert len(cli(*command)["jobs"])==1
        num=port()
        with subprocess.Popen([BIN,"serve","--port",str(num),"--db",DB,"--assets",ASSETS,"--video-replay-clock"],cwd=ROOT,
                stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,creationflags=subprocess.CREATE_NO_WINDOW) as service:
            try:
                wait_for(lambda: listener(num))
                deadline=time.monotonic()+28
                while time.monotonic()<deadline:
                    status=cli("video-collection","status","--date",day)
                    job=status["jobs"][0]
                    if job["state"] not in ("queued","running"):
                        break
                    time.sleep(.5)
                assert job["state"]=="creator_fixture_observed" and not status["samples"],job
                assert job["result"]["result"]["value"]=="1248"
                assert job["result"]["business_day"]==day and job["result"]["slot"]=="evening"
                assert job["result"]["platforms"]==[{"platform":"bilibili","work_id":ID,"status":"observed",
                    "samples":[],"scope":"fixture_only"}]
                assert datetime.fromisoformat(job["started_at"])>=at
                assert state["navigation"].count("correct")==2,state
            finally:
                service.terminate()
                service.wait(timeout=8)
        state["mode"]="correct"
        delivery=Path("G:/Yangmao-Media/video/2026-11-27-daily/delivery/daily-r2/发布记录.json")
        intake=["video-collection","capture-bili","--date",day,"--episode","2026-11-27",
                "--delivery-receipt",delivery,"--run-key","fixture-storage",*args]
        received=cli(*intake)
        item=received["receipt"]["platforms"][0]["samples"][0]
        assert item["episode"]=="2026-11-27" and item["value"]==1248 and item["precision"]=="creator_fixture_exact"
        assert len(item["original"])==64
        repeated=cli(*intake)
        assert repeated["deduplicated"] and repeated["receipt"]==received["receipt"]
        assert state["navigation"].count("correct")==3
        status=cli("video-collection","status","--date",day)
        assert len(status["samples"])==1 and status["samples"][0]["original"]==item["original"]
        assert not next(platform for platform in status["platforms"] if platform["platform"]=="bilibili")["live_verified"]
        state["mode"]="account_menu"
        # The explicit inspection action dispatches only a uniquely recognized own-account menu.
        verified_account=cli("video-collection","probe-bili","--inspect-account",*args)["result"]
        assert verified_account["status"]=="identity_verified" and verified_account["uid"]==UID,verified_account
        assert verified_account["identity_source"]=="current_account_menu_space_link"
        assert verified_account["menu_attempt"]=="dispatched" and state["menu_opens"]==1
        state["mode"]="ambiguous_menu"
        ambiguous=cli("video-collection","probe-bili","--inspect-account",*args)["result"]
        assert ambiguous["status"]=="account_unconfirmed" and ambiguous["diagnostic"]["named_menu_controls"]==2
        assert state["menu_opens"]==1
        avatars={}
        for mode,source in (("avatar_direct","creator_avatar_space_link"),
                            ("avatar_panel","creator_avatar_popover_space_link")):
            state["mode"]=mode
            hit=cli("video-collection","probe-bili",*args)["result"]
            assert hit["status"]=="observed" and hit["value"]=="1248" and hit["identity_source"]==source,hit
            avatars[mode]=hit
        assert state["avatar_hovers"]==1
        for mode,status in (("avatar_wrong","account_mismatch"),("avatar_unbound","account_unconfirmed")):
            state["mode"]=mode
            hit=cli("video-collection","probe-bili",*args)["result"]
            assert hit["status"]==status and "value" not in hit,hit
            avatars[mode]=hit
        assert state["avatar_hovers"]==1 and state["archive_requests"]==1
        state["mode"]="login"
        signed_out=cli("video-collection","probe-bili",*args)
        assert signed_out["result"]["status"]=="login_required",signed_out
        held=cli("video-collection","probe-bili",*args)
        assert held["result"]["status"]=="account_stop" and state["navigation"].count("login")==1,held
        evidence={"binary_sha256":sha256(BIN.read_bytes()).hexdigest(),"manual":actual,"scheduled":job,"sample_storage":received,
            "identity_observation":verified_account,"identity_ambiguous":ambiguous,
            "avatar_cases":avatars,"avatar_hovers":state["avatar_hovers"],
            "archive_lookup_without_metric":failure["result"]["archive_lookup"],"archive_requests":state["archive_requests"],
            "signed_out":signed_out,"held":held,"requests":state["navigation"],"scope":"loopback only"}
        (FOLDER/"verification.json").write_text(json.dumps(evidence,ensure_ascii=False,indent=2),encoding="utf-8")
        peer.shutdown()
        thread.join(timeout=5)
    print(FOLDER/"verification.json")


if __name__=="__main__":
    main()
