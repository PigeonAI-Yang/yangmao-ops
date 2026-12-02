"""Exercise the actual Rust draft endpoint with a Windows Firefox on loopback only."""
from contextlib import contextmanager
from ctypes import byref, POINTER, WinDLL
from ctypes.wintypes import BOOL, DWORD, HANDLE, HWND, LPARAM, UINT, WPARAM
from hashlib import sha256
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import mkdtemp
from threading import Thread
import json
import os
import sqlite3
import subprocess
import time

from playwright.sync_api import expect, sync_playwright
from operations import ROOT, DAY, API, isolated_browser, port, request, png
from role_versions import BIN, ASSETS, local_server

FIREFOX = Path("C:/Program Files/Mozilla Firefox/firefox.exe")
WORK = API + "/role-work"
HOME = "/compose/articles"
EDIT = HOME + "/edit/"
ACTOR = "本机核对"


def run_cli(*args):
    return subprocess.run([str(BIN), *map(str, args)], cwd=ROOT, capture_output=True,
                          text=True, encoding="utf-8", timeout=30, check=True)


@contextmanager
def local_editor():
    class Page:
        route = HOME
        mode = "home"
        documents = []
        created = 0
        hold_creation = False
        deny_home = False

    page = Page()

    class Serve(BaseHTTPRequestHandler):
        def do_POST(self):
            assert self.path == "/create-draft"
            page.created += 1
            if not page.hold_creation:
                page.mode, page.route = "empty", EDIT+"733"
            self.send_response(204)
            self.end_headers()

        def do_GET(self):
            path = self.path
            if path == "/next":
                body = json.dumps(page.route).encode()
                content_type = "application/json"
            elif path == "/cover.png":
                body, content_type = png([34, 95, 185]), "image/png"
            elif path == "/favicon.ico":
                self.send_error(404)
                return
            else:
                page.documents.append(path)
                if path==HOME and page.deny_home:
                    self.send_error(429,"Too Many Requests")
                    return
                title = "本机草稿标题" if page.mode == "filled" else ""
                paragraphs = "<p>正文第一段</p><p>正文第二段</p>" if title else "<p></p>"
                cover = '<img src="/cover.png" alt="封面">' if title else ""
                challenge = '<div role="alert">Verify your identity</div>' if page.mode == "challenge" else ""
                controls = f"""<textarea data-draft-title>{title}</textarea>
                  <div data-draft-body contenteditable="true" style="min-height:30px">{paragraphs}
                  <p hidden>隐藏段落不可读取</p></div>
                  <div data-draft-cover style="height:40px">{cover}</div>""" if path.startswith(EDIT) else \
                  """<h1>草稿列表</h1><a href="/compose/articles/edit/731">已有稿</a>
                     <button type="button" onclick="fetch('/create-draft',{method:'POST'})">撰写</button>"""
                body = f"""<!doctype html><meta charset="utf-8"><button data-testid="SideNav_AccountSwitcher_Button">@ymtuanlive</button><main>{challenge}{controls}</main>
                    <script>setInterval(async () => {{
                      const next=await (await fetch('/next')).json();
                      if (next !== location.pathname) location.href=next;
                    }},250)</script>""".encode()
                content_type = "text/html; charset=utf-8"
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Serve) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", page
        finally:
            server.shutdown()
            thread.join()


def wait_for(check):
    limit = time.monotonic() + 15
    while time.monotonic() < limit:
        result = check()
        if result:
            return result
        time.sleep(.2)
    raise AssertionError("隔离页面未到达预期状态")


def create_task(call, kind, title, actor=ACTOR, **extra):
    info = call("POST", WORK, {"action":"assign","request_key":title,"kind":kind,"title":title,
        "brief":"本机隔离回放","actor":"统筹","assignee":actor,"recipient":"统筹",**extra})
    task = next(row["id"] for row in info["tasks"] if row["title"] == title)
    call("POST", WORK, {"action":"claim","id":task,"actor":actor})
    return task


def close_fixture_window(reservation):
    """Send a normal close only to the window the isolated task just created."""
    user32=WinDLL("user32",use_last_error=True)
    kernel=WinDLL("kernel32",use_last_error=True)
    user32.GetWindowThreadProcessId.argtypes=[HWND,POINTER(DWORD)]
    user32.GetWindowThreadProcessId.restype=DWORD
    user32.PostMessageW.argtypes=[HWND,UINT,WPARAM,LPARAM]
    user32.PostMessageW.restype=BOOL
    user32.IsWindow.argtypes=[HWND]
    user32.IsWindow.restype=BOOL
    kernel.OpenProcess.argtypes=[DWORD,BOOL,DWORD]
    kernel.OpenProcess.restype=HANDLE
    kernel.WaitForSingleObject.argtypes=[HANDLE,DWORD]
    kernel.WaitForSingleObject.restype=DWORD
    kernel.CloseHandle.argtypes=[HANDLE]
    hwnd=int(reservation["window"])
    owner=DWORD()
    assert user32.GetWindowThreadProcessId(hwnd,byref(owner)) and owner.value==reservation["pid"]
    handle=kernel.OpenProcess(0x00100000,False,owner.value)
    assert handle, "隔离 Firefox 正常退出检查无法取得句柄"
    try:
        assert user32.PostMessageW(hwnd,0x0010,0,0)
        signal=kernel.WaitForSingleObject(handle,15000)
        assert signal==0, ("隔离 Firefox 未正常退出",signal,"窗口仍存在",bool(user32.IsWindow(hwnd)))
    finally:
        kernel.CloseHandle(handle)


def observe_window(folder):
    db = folder/"draft.sqlite3"
    profile = folder/"profile"
    profile.mkdir()
    # Firefox may request its own services at startup; keep this test on loopback.
    prefs = {"network.proxy.type":1, "network.proxy.http":"127.0.0.1",
        "network.proxy.http_port":1, "network.proxy.ssl":"127.0.0.1", "network.proxy.ssl_port":1,
        "network.proxy.no_proxies_on":"localhost, 127.0.0.1", "browser.aboutwelcome.enabled":False,
        "browser.startup.homepage_override.mstone":"ignore", "browser.shell.checkDefaultBrowser":False,
        "browser.startup.page":0, "browser.startup.firstrunSkipsHomepage":True}
    (profile/"prefs.js").write_text("// Test fixture only\n",encoding="utf-8")
    (profile/"user.js").write_text("".join(f"user_pref({json.dumps(k)}, {json.dumps(v)});\n"
        for k,v in prefs.items()),encoding="utf-8")
    run_cli("browser-work","configure","--lane","x-article","--profile",profile,
            "--account","@ymtuanlive","--db",db)
    run_cli("import","--date",DAY,"--db",db)
    number = port()
    call = request(number)
    artifact = folder/"draft-observation.json"
    proof = {}
    with local_editor() as (origin, fixture):
        with subprocess.Popen([BIN,"serve","--daily","--port",str(number),"--db",db,"--assets",ASSETS,
            "--firefox-observer",FIREFOX,"--firefox-fixture-origin",origin], cwd=ROOT,
            stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,creationflags=subprocess.CREATE_NO_WINDOW) as proc:
            try:
                wait_for(lambda: listener(number))
                task = create_task(call,"article","隔离长文")
                route = f"{WORK}/{task}/browser"
                def observe(action="observe", status=200, actor=ACTOR, **extra):
                    data = json.dumps({"action":action,"actor":actor,**extra}).encode()
                    with_http = HTTPConnection("127.0.0.1",number,timeout=36)
                    try:
                        with_http.request("POST",route+"/draft",data,{"Content-Type":"application/json"})
                        reply=with_http.getresponse()
                        raw=reply.read()
                        value=json.loads(raw) if reply.getheader("Content-Type","").startswith("application/json") else raw.decode()
                        assert reply.status == status,(action,reply.status,value)
                        return value
                    finally:
                        with_http.close()

                proof["unreserved"] = observe()
                assert proof["unreserved"]["reason"] == "no_reservation"
                call("POST",route,{"action":"reserve","actor":ACTOR,"lane":"x-article","object":origin+HOME})
                proof["start"] = observe("start")
                assert proof["start"]["connected"] is True
                assert observe()["page"]["type"]=="blank"
                proof["open_home"] = observe("open")
                assert proof["open_home"]["navigation"]=="arrived" and proof["open_home"]["page"]["type"]=="drafts_home"
                before_open=len(fixture.documents)
                assert observe("open")["page"]["type"]=="drafts_home" and len(fixture.documents)==before_open
                proof["reservation"] = call("GET",route)["reservation"]
                try:
                    observe("start",409)
                    observe(actor="非原任务角色",status=403)
                    observe(status=422,script="alert('no')")
                    def read_type(kind):
                        value = observe()
                        return value if (value["page"] or {}).get("type") == kind else None
                    proof["home"] = wait_for(lambda: read_type("drafts_home"))
                    fixture.route,fixture.mode = EDIT+"731","empty"
                    proof["unbound"] = wait_for(lambda: read_type("editor"))
                    assert proof["unbound"]["page"].get("title") is None
                    observe("bind",409,object=origin+EDIT+"732")
                    proof["empty"] = observe("bind",object=origin+EDIT+"731")
                    assert proof["empty"]["page"]["type"]=="empty_draft" and proof["empty"]["page"]["paragraphs"]==[]
                    fixture.route = "/other"
                    proof["unknown"] = wait_for(lambda: read_type("unknown"))
                    fixture.mode,fixture.route = "filled",EDIT+"732"
                    wrong=wait_for(lambda: read_type("editor"))
                    assert wrong["page"].get("title") is None and wrong["page"]["object_matched"] is False
                    observe("bind",409,object=origin+EDIT+"732")
                    fixture.route = EDIT+"731"
                    proof["filled"] = wait_for(lambda: read_type("existing_draft"))
                    actual = proof["filled"]["page"]
                    assert actual["draft_id"]=="731" and actual["title"]=="本机草稿标题"
                    assert actual["paragraphs"]==["正文第一段","正文第二段"] and actual["cover"]=="visible"
                    assert proof["filled"]["published"] is None and proof["filled"]["saved"] is None
                    assert proof["filled"]["account_confirmation"]["verified_by_browser"] is False
                    assert "仍在运行" in observe("reopen",409,saved_confirmed=True)["error"]
                    assert "确认草稿" in observe("reopen",409,saved_confirmed=False)["error"]
                    input_file = folder/"observe.json"
                    input_file.write_text(json.dumps({"action":"observe","actor":ACTOR}),encoding="utf-8")
                    cli = run_cli("browser-work","--draft","--date",DAY,"--task",task,
                                  "--port",number,"--input",input_file)
                    assert json.loads(cli.stdout)["page"] == actual
                    proof["cli_verified"] = True
                    with sync_playwright() as pw:
                        browser,page,base = isolated_browser(pw,number)
                        try:
                            page.goto(base+f"?date={DAY}&view=work")
                            page.get_by_role("textbox",name="我使用的角色名").fill(ACTOR)
                            page.get_by_role("button",name="读取本单草稿").click()
                            expect(page.get_by_text("本机草稿标题",exact=True)).to_be_visible()
                            expect(page.get_by_text("正文第二段",exact=True)).to_be_visible()
                            expect(page.get_by_text("页面可见，未核对是否为本次配图",exact=True)).to_be_visible()
                            old_slot=call("GET",route)["reservation"]
                            close_fixture_window(old_slot)
                            page.reload()
                            page.get_by_role("textbox",name="我使用的角色名").fill(ACTOR)
                            page.once("dialog", lambda d: d.accept())
                            page.get_by_role("button",name="重开本单专窗").click()
                            expect(page.get_by_text("已有稿件内容",exact=False)).to_be_visible(timeout=30000)
                            new_slot=call("GET",route)["reservation"]
                            assert new_slot["birth"]!=old_slot["birth"] and new_slot["state"]=="attached"
                            assert all(new_slot[field]==old_slot[field] for field in ("task","lane","actor","profile","object"))
                            page.get_by_role("button",name="读取本单草稿").click()
                            expect(page.get_by_text("正文第二段",exact=True)).to_be_visible()
                            proof["reopened"]={"before":old_slot,"after":new_slot,"confirmed_by_ui":True}
                            page.screenshot(path=folder/"workbench.png")
                        finally:
                            browser.close()
                    before = len(fixture.documents)
                    call("POST",route,{"action":"takeover","actor":ACTOR,"evidence":"夹具人工接管"})
                    assert observe()["reason"] == "not_attached"
                    call("POST",route,{"action":"return_control","actor":ACTOR,"object":origin+EDIT+"731",
                        "evidence":"本机样页，期间无输入"})
                    assert observe()["page"]["type"] == "existing_draft"
                    assert len(fixture.documents) == before
                    proof["ui_verified"] = True
                    proof["observation_caused_no_navigation"] = True
                finally:
                    call("POST",route,{"action":"release","actor":ACTOR,"result":"no_action","evidence":"隔离本机样页结束"})
                    time.sleep(.5)
                task = create_task(call,"article","隔离建稿丢失结果")
                route = f"{WORK}/{task}/browser"
                fixture.hold_creation=True
                fixture.mode,fixture.route = "home",HOME
                call("POST",route,{"action":"reserve","actor":ACTOR,"lane":"x-article","object":origin+HOME})
                observe("start")
                try:
                    assert observe("open")["page"]["type"]=="drafts_home"
                    unknown=observe("create")
                    assert unknown["creation"]=="outcome_unknown",unknown
                    assert call("GET",route)["draft_creation_pending"] is True
                    observe("create",409)
                    assert fixture.created==1
                    proof["uncertain_creation"]=unknown["creation"]
                    proof["uncertain_creation_requests"]=fixture.created
                finally:
                    call("POST",route,{"action":"release","actor":ACTOR,"result":"no_action","evidence":"隔离本机样页结束"})
                    time.sleep(.5)
                fixture.hold_creation=False
                task = create_task(call,"article","隔离新建长文")
                route = f"{WORK}/{task}/browser"
                fixture.mode,fixture.route = "home",HOME
                call("POST",route,{"action":"reserve","actor":ACTOR,"lane":"x-article","object":origin+HOME})
                observe("start")
                try:
                    assert observe("open")["page"]["new_draft_control"]
                    pid = call("GET",route)["reservation"]["pid"]
                    proof["create"] = observe("create")
                    assert proof["create"]["creation"]=="empty_draft_ready" and proof["create"]["page"]["draft_id"]=="733"
                    assert call("GET",route)["reservation"]["pid"]==pid
                    observe("create",409)
                    assert fixture.created==2 and observe("open")["page"]["draft_id"]=="733"
                    fixture.route = "/other"
                    wait_for(lambda: read_type("unknown"))
                    fixture.mode,fixture.route = "challenge",EDIT+"733"
                    proof["challenge"] = wait_for(lambda: read_type("verification"))
                    assert proof["challenge"]["page"]["stop"] == "challenge"
                    assert observe("open")["reason"] == "account_stop"
                    challenge=call("GET",route)["reservation"]["account_stop"]
                    assert challenge["reason"] == "challenge"
                    fixture.mode,fixture.route = "home",HOME
                    wait_for(lambda: fixture.documents[-1]==HOME)
                    run_cli("browser-work","acknowledge-stop","--stop",challenge["id"],"--receipt","本机样页验证提示已撤",
                            "--db",db)
                    proof["documents"] = fixture.documents
                    proof["confirmed_creation_requests"] = fixture.created-1
                finally:
                    call("POST",route,{"action":"release","actor":ACTOR,"result":"no_action","evidence":"隔离本机样页结束"})
                    time.sleep(.5)
                task = create_task(call,"article","隔离 HTTP 停点")
                route = f"{WORK}/{task}/browser"
                fixture.deny_home=True
                call("POST",route,{"action":"reserve","actor":ACTOR,"lane":"x-article","object":origin+HOME})
                observe("start")
                try:
                    before=len(fixture.documents)
                    stop=observe("open")
                    assert stop["page"]["http_status"]==429 and stop["page"]["stop"]=="rate_limit",stop
                    assert observe("open")["reason"]=="account_stop" and len(fixture.documents)==before+1
                    proof["navigation_http_stop"]=stop["page"]
                finally:
                    call("POST",route,{"action":"release","actor":ACTOR,"result":"no_action","evidence":"隔离本机样页结束"})
                    time.sleep(.5)
            finally:
                proc.terminate()
                proc.wait(timeout=8)
    proof["binary_sha256"] = sha256(BIN.read_bytes()).hexdigest()
    artifact.write_text(json.dumps(proof,ensure_ascii=False,indent=2),encoding="utf-8")
    print(artifact)


def listener(number):
    import socket
    with socket.socket() as probe:
        return probe.connect_ex(("127.0.0.1",number)) == 0


def first_tasks(folder):
    db = folder/"first-tasks.sqlite3"
    with sqlite3.connect(f"file:{(ROOT/'state/ops.sqlite3').as_posix()}?mode=ro",uri=True) as src, sqlite3.connect(db) as dest:
        src.backup(dest)
    number = port()
    call = request(number)
    first = {}
    with local_server(db,number):
        task = create_task(call,"short","隔离短帖首单",fact="P-20261128-07")
        def reserve(label, task_id, lane, object_url):
            route = f"{WORK}/{task_id}/browser"
            first[label] = call("POST",route,{"action":"reserve","actor":ACTOR,"lane":lane,"object":object_url})["reservation"]
            assert first[label]["state"] == "reserved" and first[label]["pid"] is None
        reserve("short",task,"x-short","https://x.com/compose/post")
        for label,lane,intent,target in [("follow","x-follow","follow_candidate","fixture_follow"),
                ("unfollow","x-unfollow","unfollow_review","fixture_unfol")]:
            url = "https://x.com/"+target
            case = create_task(call,"interaction","隔离首单"+label,relationship={"intent":intent,"target":url,
                "source":url,"rationale":"隔离本地台账，不请求平台"})
            reserve(label,case,lane,url)
        audit = create_task(call,"interaction","隔离夜审首单",relationship={"intent":"nightly_audit",
            "target":"https://x.com/fixture_follow","source":"https://x.com/fixture_follow","rationale":"只读台账"})
        rows = call("POST",WORK,{"action":"record_relationship","id":audit,"actor":ACTOR,
            "observation":{"key":"isolated","outcome":"observation_unknown","evidence":"原账无回关证明"}})["tasks"]
        first["nightly"] = next(t["relationship"] for t in rows if t["id"]==audit)
        assert first["nightly"]["followback"]=="unknown"
        assert call("GET",f"{WORK}/{audit}/browser")["reservation"] is None
    output = folder/"isolated-first-tasks.json"
    output.write_text(json.dumps(first,ensure_ascii=False,indent=2),encoding="utf-8")
    print(output)


if __name__ == "__main__":
    folder = Path(mkdtemp(prefix="firefox-draft-observer-",dir=ROOT/"state"))
    if os.environ.get("YANGMAO_FIRST_TASKS_ONLY"):
        first_tasks(folder)
    else:
        observe_window(folder)
