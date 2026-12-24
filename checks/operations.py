"""Targeted ②–④ replay on isolated databases. No requests leave loopback."""
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from http.client import HTTPConnection
from pathlib import Path
import argparse
import json
import socket
import sqlite3
import struct
import subprocess
import os
import tempfile
import time
import zlib

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
BIN = Path(os.environ.get("YANGMAO_OPS_TEST_BIN", ROOT / "target/loop/debug/yangmao-ops.exe"))
ASSETS = Path(os.environ.get("YANGMAO_OPS_TEST_ASSETS", ROOT / "target/loop-ui"))
LIVE_OBSERVATION_DB = os.environ.get("YANGMAO_OPS_OBSERVATION_DB")
EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
SITE = ROOT.parents[1] / "yangmao-web"
DAY = "2026-11-28"
FACT = "P-20261128-01"
SECOND = "P-20261128-07"
API = f"/api/days/{DAY}"
CN = timezone(timedelta(hours=8))


def cli(*args):
    r = subprocess.run([BIN, *args], cwd=ROOT, check=True, capture_output=True, timeout=15,
                       text=True, encoding="utf-8")
    return json.loads(r.stdout)


def port():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


@contextmanager
def server(db, port_number, site=SITE, clock=False, *, isolated_daily=False, assets=ASSETS):
    flags = ["--simulation-clock"] if clock else []
    if isolated_daily:
        flags += ["--daily", "--isolated-api"]
    args = [BIN, "serve", "--db", db, "--site", site, "--port", str(port_number), "--assets", assets, *flags]
    with subprocess.Popen(args, cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                          creationflags=subprocess.CREATE_NO_WINDOW) as proc:
        try:
            deadline = time.monotonic() + 8
            while True:
                with socket.socket() as probe:
                    if probe.connect_ex(("127.0.0.1", port_number)) == 0:
                        break
                if proc.poll() is not None:
                    raise AssertionError(proc.stderr.read().decode("utf-8"))
                assert time.monotonic() < deadline, "loopback server not ready"
                time.sleep(.1)
            yield proc.pid
        finally:
            proc.terminate()
            proc.wait(timeout=8)


def request(port_number):
    def call(verb, path, body=None, status=200, mime="application/json"):
        con = HTTPConnection("127.0.0.1", port_number, timeout=8)
        try:
            if body is not None and mime == "application/json":
                body = json.dumps(body, ensure_ascii=False).encode()
            con.request(verb, path, body, {"Content-Type": mime, "Origin": f"http://127.0.0.1:{port_number}"})
            res = con.getresponse()
            raw = res.read()
            assert res.status == status, (verb, path, res.status, raw[:3000])
            return json.loads(raw) if res.getheader("Content-Type", "").startswith("application/json") else raw
        finally:
            con.close()
    return call


def draft(fact, channel):
    return f"{API}/drafts/{fact}/{channel}"


def seed_plan(call, facts_channels):
    """Create the daily-list rows required by the current draft contract."""
    items = []
    seen = set()
    for fact, channel in facts_channels:
        key = (fact, channel)
        if key in seen:
            continue
        seen.add(key)
        is_web = channel == "web"
        items.append({
            "request_key": f"fixture-{fact}-{channel}",
            "priority": "P1",
            "format": "长文" if channel == "x_article" else "短帖",
            "section": "网站" if is_web else "X",
            "title": f"隔离测试 {fact} {channel}",
            "direction": "隔离回放",
            "materials": [fact],
            "carrier": "网站" if is_web else "X",
            "gate": None,
            "withdrawn": False,
            "superseded_by": None,
        })
    if items:
        call("PUT", f"{API}/creative-plan", {
            "actor": "隔离测试",
            "items": items,
            "reason": "为现行稿件绑定契约建立隔离清单行",
        })


def create(call, fact, channel, title, rev=0, layout=None):
    body = {"title":title, "body":"第一段：先核对适用人群。\n\n第二段：再看入口。", "expected_revision":rev}
    choices = call("GET", f"{API}/draft-slots?channel={channel}&fact={fact}")
    assert choices["items"], (fact, channel, choices)
    selected = choices["items"][0]
    body.update({"plan_item_id": selected["plan_item_id"],
                 "plan_item_version": selected["plan_item_version"]})
    if layout is not None:
        body["layout"] = layout
    return call("PUT", draft(fact, channel), body)


def review(call, fact, channel, action, revision=1, status=200):
    return call("POST", f"{draft(fact, channel)}/workflow", {"action":action,"revision":revision}, status)


def clock(minutes=0, seconds=0):
    return (datetime.now(CN) + timedelta(minutes=minutes, seconds=seconds)).isoformat(timespec="seconds")


def schedule(call, fact, channel, action, version=1, status=200, **extra):
    return call("POST", f"{API}/calendar", {"fact":fact,"channel":channel,"revision":version,"action":action,**extra}, status)


def note(call, fact, body, status=200):
    return call("POST", f"{API}/topics/{fact}/feedback", body, status)


def render_fixture(base, entry):
    script = """require('esbuild').buildSync({
  stdin:{contents:require('fs').readFileSync(0,'utf8'),loader:'tsx',resolveDir:process.cwd()},
  platform:'browser',bundle:true,loader:{'.svg':'dataurl','.png':'dataurl'},outfile:process.argv[1]
 });"""
    subprocess.run(
        ["node", "-e", script, str(base / "assets/fixture.js")],
        cwd=ROOT,
        input=entry,
        text=True,
        encoding="utf8",
        check=True,
    )
    (base / "index.html").write_text(
        '<!doctype html><meta charset="UTF-8"><link rel="stylesheet" href="/assets/fixture.css"><div id="root"></div><script src="/assets/fixture.js"></script>',
        encoding="utf8",
    )


def isolated_browser(pw, port_number):
    browser = pw.chromium.launch(executable_path=EDGE, headless=True, args=["--disable-background-networking"])
    ctx = browser.new_context(viewport={"width":1350,"height":950})
    base = f"http://127.0.0.1:{port_number}/"
    ctx.route("**/*", lambda r: r.continue_() if r.request.url.startswith(base) else r.abort())
    return browser, ctx.new_page(), base


def png(color):
    def chunk(name, payload):
        return struct.pack(">I", len(payload)) + name + payload + struct.pack(">I", zlib.crc32(name + payload))
    header = struct.pack(">IIBBBBB", 2, 2, 8, 2, 0, 0, 0)
    raw = (bytes([0]) + bytes(color) * 2) * 2
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


def intake(output):
    site = output / "archival-slice"
    catalogue = Path("docs/operations/sources/pool")
    (site / catalogue).mkdir(parents=True)
    primary = (SITE / catalogue / f"{DAY}.md").read_text(encoding="utf-8-sig")
    file = site / catalogue / f"{DAY}.md"
    file.write_text(primary.split("### P-20261128-07")[0], encoding="utf-8")
    db = output / "intake.sqlite3"
    args = ("--date", DAY, "--db", db, "--site", site)
    first = cli("import", *args)
    assert not first["counts"]["pools_complete"] and first["counts"]["facts"] == 6
    p = port()
    with server(db, p, site) as early_pid:
        call = request(p)
        original = call("GET", API)["material_handoff"]
        assert len(original) == 6
        real_run = (SITE / "docs/operations/runs" / DAY / "intake.md").read_text(encoding="utf-8-sig")
        assert "09:31:02" in real_run and "## 10:30 Apps" in real_run
        call("PUT", f"{API}/topics/{FACT}", {"revision":0,"audience":"开源贡献者","question":"怎么判断能否申请？","owner":"本地验收"})
        seed_plan(call, [(FACT, "web"), (FACT, "x")])
        create(call, FACT, "web", "独立网站稿")
        create(call, FACT, "x", "独立 X 短稿")
    file.write_text(primary, encoding="utf-8")
    comm = f"{DAY}-community-resources.md"
    (site / catalogue / comm).write_bytes((SITE / catalogue / comm).read_bytes())
    late = cli("import", *args)
    repeat = cli("import", *args)
    assert late["counts"]["pools_complete"] and late["counts"]["facts"] == 9
    assert repeat["revision"] == late["revision"] == 2 and not repeat["changed"]
    with server(db, p, site) as late_pid:
        call = request(p)
        reloaded = call("GET", API)
        assert reloaded["material_handoff"][:6] == original
        assert len(reloaded["material_handoff"]) == 9
        assert [d["channel"] for d in reloaded["drafts"]] == ["web","x"]
        assert call("GET", f"{API}/topics/{FACT}")["topic"]["revision"] == 1
    return {"scope":"真实档案分批落盘回放，非线上采集","first_pid":early_pid,"resumed_pid":late_pid,
            "first":first,"late":late,"repeat":repeat,"new_handoff":3,"separate_drafts":2,
            "historical_windows":{"first":"09:30（原交接 09:31:02）","followup":"10:30；本地回放只验证入箱，不证明新系统按此时刻线上送达"}}


def delivery(output):
    db = output / "delivery.sqlite3"
    if LIVE_OBSERVATION_DB:
        original = Path(LIVE_OBSERVATION_DB).resolve()
        assert original.is_relative_to(ROOT/"state") and original.is_file()
        with sqlite3.connect(original.as_uri()+"?mode=ro",uri=True) as src, sqlite3.connect(db) as dest:
            assert src.execute("SELECT mode FROM morning_jobs WHERE day=?",(DAY,)).fetchone()==("public_observation",)
            assert src.execute("SELECT count(*) FROM morning_public_material WHERE day=?",(DAY,)).fetchone()[0]>=1
            src.backup(dest)
    cli("import", "--date", DAY, "--db", db, "--site", SITE)
    p = port()
    call = request(p)
    with sync_playwright() as pw:
        browser,page,base = isolated_browser(pw,p)
        try:
            with server(db,p) as first_pid:
                seed_plan(call, [(FACT, "web"), (FACT, "x"), (FACT, "x_article"),
                                 (SECOND, "web"), (SECOND, "x"), (SECOND, "x_article")])
                live_evidence=None
                if LIVE_OBSERVATION_DB:
                    live_evidence=next(item for item in call("GET",API)["native_material"] if item["source"]=="raycast-black-friday-2026")
                    raw=call("GET",f"{API}/native-material/{live_evidence['id']}")
                    assert b"Black Friday 2026" in raw and not live_evidence["fixture"]
                    shared=call("PUT",f"{API}/topics/{SECOND}",{"revision":0,"audience":"正在判断能否领折扣的 Raycast 用户",
                        "question":f"新订与现有用户如何区分？静态原件 SHA-256 {live_evidence['sha256']}，同时核对本日事实卡。",
                        "owner":"本地链路复验"})
                    assert shared["topic"]["revision"]==1
                    create(call,SECOND,"web","Raycast 独立网站稿")
                    create(call,SECOND,"x","Raycast 独立 X 短帖")
                red = png([220,30,25])
                blue = png([20,45,220])
                green = png([22,166,80])
                def image(f, data):
                    key = f"{API}/media/{f}"
                    row = call("POST",key,data,mime="image/png")
                    assert call("GET",f"{key}/{row['id']}") == data
                    return row["id"]
                a,b = image(FACT,red),image(FACT,blue)
                c,d,e = image(SECOND,blue),image(SECOND,red),image(SECOND,green)
                def placement(media,after,alt):
                    return {"media":media,"after":after,"alt":alt}
                for fact, title, data, sequence in [
                    (FACT,"装版一",{"cover":a,"images":[placement(b,1,"一图")]},["封面","一图"]),
                    (SECOND,"装版二",{"cover":c,"images":[placement(d,0,"开头图"),placement(e,2,"结尾图")]},["封面","开头图","结尾图"]),
                ]:
                    create(call,fact,"x_article",title,layout=data)
                    page.goto(f"{base}?date={DAY}&fact={fact}&channel=x_article")
                    page.get_by_role("button",name="封面与配图",exact=True).click()
                    page.get_by_role("button",name="预览成稿").click()
                    preview=page.get_by_label("预览成稿",exact=True)
                    expect(preview.get_by_role("heading",name=title)).to_be_visible()
                    expect(preview.locator("img")).to_have_count(len(sequence))
                    assert preview.locator("img").evaluate_all("(images)=>images.map(i=>i.alt)") == sequence
                    expect(preview.locator("img").last).to_be_visible()
                    assert preview.locator("img").last.evaluate("(img)=>img.decode().then(()=>img.naturalWidth)") == 2
                    assert preview.locator("img").last.evaluate("(img)=>img.previousElementSibling?.textContent").startswith(
                        "第一段" if fact==FACT else "第二段")
                    page.screenshot(path=output/f"layout-{fact}.png")
                    review(call,fact,"x_article","approve")
                    pack_url=f"{draft(fact,'x_article')}/prefill/1"
                    call("GET",pack_url,status=409)
                    review(call,fact,"x_article","simulate",status=409)
                    review(call,fact,"x_article","approve_layout")
                    pack=call("GET",pack_url)
                    assert pack["revision"]==1 and pack["mode"]=="local_preview" and pack["title"]==title
                    assert pack["cover"]["id"]==data["cover"]
                    assert [r["id"] for r in pack["blocks"] if r["kind"]=="image"]==[r["media"] for r in data["images"]]
                    page.goto(f"{base}?date={DAY}&fact={fact}&channel=x_article")
                    page.get_by_role("button",name="稿件审核",exact=True).click()
                    page.get_by_role("button",name="发稿预览",exact=True).click()
                    handoff=page.get_by_label("X 发稿预览",exact=True)
                    expect(handoff.get_by_role("heading",name=title,exact=True)).to_be_visible()
                    expect(handoff.locator("img")).to_have_count(len(sequence))
                    assert handoff.locator("img").evaluate_all("(images)=>images.map(img=>img.alt)")==sequence
                future=clock(minutes=25)
                limit=clock(minutes=70)
                schedule(call,FACT,"x_article","queue",due=future,deadline=limit,note="本地演练")
                schedule(call,FACT,"x_article","run_due",status=409)
                updated=create(call,FACT,"x_article","装版一",rev=1,layout={"cover":b,"images":[placement(a,2,"一图移位")]})
                assert updated["revision"]==2
                call("GET",f"{draft(FACT,'x_article')}/prefill/1",status=409)
                call("GET",f"{draft(FACT,'x_article')}/prefill/2",status=409)
                review(call,FACT,"x_article","simulate",revision=1,status=409)
                review(call,FACT,"x_article","simulate",revision=2,status=409)
                sup=schedule(call,FACT,"x_article","run_due")["entries"]
                assert next(x for x in sup if x["fact"]==FACT)["state"]=="superseded"

                create(call,FACT,"web","网站独立稿")
                review(call,FACT,"web","approve")
                schedule(call,FACT,"web","queue",due=clock(seconds=-10),deadline=limit,note="本地演练")
                schedule(call,FACT,"web","manual")
                review(call,FACT,"web","simulate",status=409)

                schedule(call,SECOND,"x_article","pause",note="等待排期演练")
                start_at=clock(seconds=1)
                schedule(call,SECOND,"x_article","queue",due=start_at,deadline=limit,note="本地演练")
                schedule(call,SECOND,"x_article","run_due",status=409)
                assert not cli("tick-sim","--db",db)["results"]

            with server(db,p,clock=True) as after_pid:
                assert first_pid != after_pid
                assert review(call,SECOND,"x_article","approve_layout")["versions"][0]["simulation"] is None
                schedule(call,SECOND,"x_article","unpause")
                end=time.monotonic()+10
                while True:
                    step=call("GET",f"{draft(SECOND,'x_article')}/workflow")["versions"][0]["simulation"]
                    if step: break
                    assert time.monotonic()<end,"Rust clock did not trigger eligible record"
                    time.sleep(.2)
                assert step["state"]=="awaiting_reconciliation"
                schedule(call,SECOND,"x_article","run_due")
                review(call,SECOND,"x_article","simulate")
                page.goto(f"{base}?date={DAY}&fact={SECOND}&channel=x_article")
                page.get_by_role("button",name="稿件审核",exact=True).click()
                expect(page.get_by_text("待对账",exact=True)).to_be_visible()
                page.get_by_role("button",name="对账",exact=True).click()
                expect(page.get_by_text("模拟已确认",exact=True)).to_be_visible()
                proof=call("GET",f"{draft(SECOND,'x_article')}/receipts/1")
                assert proof["job_id"]==step["job_id"] and proof["revision"]==1
                feedback={"kind":"simulation","channel":"x_article","publication":proof["job_id"],"source":proof["receipt_id"],
                    "quote":"演练读者：这档折扣对现有用户有效吗？","decision":"补一条适用人群说明","owner":"本地演练",
                    "review_day":datetime.now(CN).date().isoformat(),"observed_at":clock(seconds=-1)}
                real=note(call,SECOND,feedback)
                assert note(call,SECOND,feedback)==real and len(real["feedback"])==1
                note(call,SECOND,{**feedback,"channel":"web"},409)
                page.goto(f"{base}?date={DAY}&fact={SECOND}&view=topic")
                expect(page.get_by_text("补一条适用人群说明",exact=False)).to_be_visible()
        finally:
            browser.close()
    with sqlite3.connect(db.as_uri()+"?mode=ro",uri=True) as store:
        count=store.execute("SELECT count(*) FROM simulated_receiver").fetchone()[0]
        assert count==1
    return {"scope":"独立 Rust 模拟时钟及接收方，未连真实平台","before_pid":first_pid,"after_pid":after_pid,
        "layouts":[{"fact":FACT,"body_images":1,"placement_after":[1]},{"fact":SECOND,"body_images":2,"placement_after":[0,2]}],
        "confirmed":proof,"deliveries":count,"changed_layout_guard":True,"manual_takeover":True,
        "prefill_verified":"two locally reviewed layouts; prior version and unaudited replacement refused",
        "feedback":real["feedback"],"history_preserved":True,"observed_origin_for_same_topic":live_evidence}


def insights(output):
    db=output/"observations.sqlite3"
    initial=cli("import","--date",DAY,"--db",db)
    assert initial["counts"]["x_unique_observed"]==499 and initial["counts"]["candidates"]==42
    cli("import","--date","2026-11-27","--db",db)
    p=port()
    with server(db,p):
        call=request(p)
        data=call("GET",API)["insights"]
        g,b=data["search"]
        assert (g["engine"],g["impressions"],g["clicks"])==("GSC",586,4)
        assert (b["engine"],b["impressions"],b["clicks"])==("Bing",0,0)
        assert data["weekly"]["date"]=="2026-11-22" and data["weekly"]["evidence"]
        assert data["nightly"]["unique_submissions"]>=data["nightly"]["confirmed_submissions"]>0
        assert any(r["status"]=="unknown" for r in data["nightly"]["outcomes"])
        assert not data["x"]["comparison_ready"] and data["x"]["samples"]
        original=call("GET","/api/days/2026-11-27")["insights"]["x"]
        post=next(r for r in original["samples"] if r["title"].startswith("TypingMind"))
        aligned="/api/days/2026-11-27/topics/P-20261127-08/feedback"
        body={"kind":"observed","channel":"x","publication":post["url"],"source":original["evidence"],
              "quote":post["title"],"decision":"补齐精确发布时间，再按约 24 小时比较", "owner":"经营复查",
              "review_day":DAY,"observed_at":post["observed_at"]}
        observed=call("POST",aligned,body)
        assert len(observed["feedback"])==1 and observed["feedback"][0]["kind"]=="observed"
        call("POST",aligned,{**body,"quote":"这句话不在该原件里。"},409)
        week=call("GET",API)["insights"]["current_week"]
        assert week["start"]=="2026-11-22" and week["end"]=="2026-11-28"
        assert {r["metric"] for r in week["cohorts"]}=={"展示量","帖子查看"}
        assert len(week["observed_decisions"])==1 and week["observed_decisions"][0]["publication"]==post["url"]
        assert week["observed_decisions"][0]["review_day"]==DAY
        with sync_playwright() as pw:
            browser,page,base=isolated_browser(pw,p)
            try:
                page.goto(f"{base}?date={DAY}&view=insights")
                expect(page.get_by_role("heading",name="经营",exact=True)).to_be_visible()
                expect(page.get_by_text("586 展示 · 4 点击",exact=False)).to_be_visible()
                expect(page.get_by_text("0 展示 · 0 点击",exact=False)).to_be_visible()
                expect(page.get_by_text("样本不足，不做表现排序",exact=False)).to_be_visible()
                expect(page.get_by_text("回关未知时保留待核",exact=False)).to_be_visible()
                expect(page.get_by_role("heading",name="本周复盘",exact=False)).to_be_visible()
                followup=page.get_by_role("link",name="补齐精确发布时间，再按约 24 小时比较",exact=False).last
                expect(followup).to_have_attribute("href","/?date=2026-11-27&fact=P-20261127-08&channel=x&view=topic")
                page.screenshot(path=output/"observations.png")
            finally:
                browser.close()
    return {"scope":"真实归档、旧台账只读；新工作台本地登记","search":data["search"],
            "week":data["weekly"]["date"],"age_matched_x":data["x"]["n_24h"],"current_week":week,
            "night":{"submitted":data["nightly"]["unique_submissions"],"confirmed":data["nightly"]["confirmed_submissions"]},
            "observation":observed["feedback"][0]}


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("stage",choices=["intake","delivery","insights","all"],default="all",nargs="?")
    stage=parser.parse_args().stage
    (ROOT/"state").mkdir(exist_ok=True)
    output=Path(tempfile.mkdtemp(prefix="operations-",dir=ROOT/"state"))
    result={}
    for name,run in [("intake",intake),("delivery",delivery),("insights",insights)]:
        if stage in (name,"all"):
            result[name]=run(output)
            print(name,"passed",flush=True)
    final=output/"verification.json"
    final.write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf-8")
    print(final)


if __name__=="__main__":
    main()
