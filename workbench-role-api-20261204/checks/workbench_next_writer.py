"""Exercise the new writer against a disposable SQLite backup and a clockless API."""
from pathlib import Path
import re
import sys
from contextlib import contextmanager,closing
import sqlite3
import shutil
import subprocess
import tempfile
import time
from datetime import datetime,timezone,timedelta
from urllib.parse import parse_qs,urlsplit
from urllib.request import urlopen
from playwright.sync_api import sync_playwright, expect
from operations import ROOT, port

@contextmanager
def isolated_api(assets=None):
    with tempfile.TemporaryDirectory(prefix="workbench-next-writer-") as folder:
        db=Path(folder)/"copy.sqlite3"
        with sqlite3.connect((ROOT/"state/ops.sqlite3").as_uri()+"?mode=ro",uri=True) as live, sqlite3.connect(db) as dest:
            live.backup(dest)
        live.close();dest.close()
        number=port()
        origin=f"http://127.0.0.1:{number}"
        with subprocess.Popen([ROOT/"target/debug/yangmao-ops.exe","serve","--daily","--isolated-api","--db",db,"--port",str(number),"--assets",assets or ROOT/"dist-next"],cwd=ROOT,
                              stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,creationflags=subprocess.CREATE_NO_WINDOW) as server:
            try:
                for _ in range(100):
                    if server.poll() is not None:raise RuntimeError(server.stderr.read().decode())
                    try:
                        with urlopen(origin+"/api/days",timeout=1) as r:assert r.status==200
                        break
                    except OSError:time.sleep(.1)
                else:raise RuntimeError("isolated API did not start")
                yield origin,db
            finally:
                server.terminate();server.wait(timeout=8)

@contextmanager
def rollback_assets(enabled):
    if not enabled:
        yield None
        return
    live_assets=ROOT/"state/runtime/workbench/assets"
    with urlopen("http://127.0.0.1:8774/",timeout=4) as r:
        if r.read()!=(live_assets/"index.html").read_bytes():
            raise RuntimeError("8774 is not serving this previous index; inspect its live asset directory")
    with tempfile.TemporaryDirectory(prefix="workbench-next-rollback-") as temp:
        root=Path(temp)
        # Both generations remain available to open tabs; publish the entry file last.
        for version,src in [("old",live_assets),("new",ROOT/"dist-next")]:
            shutil.copytree(src/"assets",root/"assets",dirs_exist_ok=True)
            shutil.copyfile(src/"index.html",root/(version+".html"))
        select_entry(root,"old")
        yield root

def select_entry(root,version):
    stage=root/"index.pending"
    shutil.copyfile(root/(version+".html"),stage)
    stage.replace(root/"index.html")

def main():
    day="2026-12-02"
    source="C-20261202-01"
    with rollback_assets("--rollback" in sys.argv) as assets, isolated_api(assets) as (origin,db):
        static=bool(assets) or "--static" in sys.argv
        base=origin if static else "http://127.0.0.1:5184"
        with sync_playwright() as pw:
            browser=pw.chromium.launch(channel="msedge")
            ctx=browser.new_context(viewport={"width":1130,"height":842},service_workers="block")
            writes=[]
            def api(route):
                req=route.request
                url=urlsplit(req.url)
                if url.hostname!="127.0.0.1" or url.port!=5184:return route.abort()
                response=route.fetch(url=origin+url.path+("?"+url.query if url.query else ""),headers={"origin":origin,"content-type":req.headers.get("content-type","application/json")},max_redirects=0)
                if req.method!="GET":writes.append((req.method,url.path,response.status))
                route.fulfill(response=response)
            if static:
                ctx.route("**/*",lambda r:r.continue_() if r.request.url.startswith(origin+"/") else r.abort())
                ctx.on("response",lambda r:writes.append((r.request.method,urlsplit(r.url).path,r.status)) if r.request.method!="GET" else None)
            else:ctx.route("**/api/**",api)
            p=ctx.new_page()
            if assets:
                p.goto(f"{base}/?view=ledger&date={day}")
                expect(p.locator("main")).to_be_visible()
                old_script=p.locator("script[type=module][src]").get_attribute("src")
                assert old_script and ctx.request.get(base+old_script).ok
                select_entry(assets,"new")
            p.goto(f"{base}/?view=write&date={day}&candidate={source}&channel=x")
            if assets:
                new_script=p.locator("script[type=module][src]").get_attribute("src")
                assert new_script!=old_script and ctx.request.get(base+old_script).ok
            expect(p.get_by_label("正文",exact=True)).to_be_visible()
            p.get_by_role("button",name="＋ 新稿").click()
            expect(p).to_have_url(re.compile("fact=D-"))
            minted=p.url
            addr=urlsplit(minted)
            key=parse_qs(addr.query)["fact"][0]
            def save(page,title,body,n):
                page.locator("#draft-title").fill(title);page.locator("#draft-body").fill(body)
                page.get_by_role("button",name="保存草稿",exact=True).click()
                expect(page.get_by_role("status").filter(has_text=f"已保存 · 第 {n} 版")).to_be_visible()
            save(p,"副本稿件甲","第一版正文",1)
            p.reload();expect(p.locator("#draft-body")).to_have_value("第一版正文")
            other=ctx.new_page();other.goto(minted);expect(other.locator("#draft-body")).to_have_value("第一版正文")
            save(p,"副本稿件乙","第二版正文",2)
            other.locator("#draft-body").fill("过期覆盖")
            with other.expect_response(lambda r:r.request.method=="PUT" and "/drafts/" in r.url) as conflict:
                other.get_by_role("button",name="保存草稿").click()
            assert conflict.value.status==409
            expect(other.locator(".draft-save [role=status]")).not_to_be_empty()
            other.reload();expect(other.locator("#draft-body")).to_have_value("第二版正文")
            assert writes==[("PUT",f"/api/days/{day}/draft-slots",200),("PUT",f"/api/days/{day}/drafts/{key}/x",200),("PUT",f"/api/days/{day}/drafts/{key}/x",200),("PUT",f"/api/days/{day}/drafts/{key}/x",409)],writes
            print("isolated draft",key,"saved r1, reopened, saved r2; stale r1 rejected 409")
            p.goto(f"{base}/?view=work&date={day}")
            p.get_by_role("button",name="新建派单").click()
            modal=p.locator("dialog[open]")
            modal.get_by_label("我使用的角色名").fill("统筹")
            modal.get_by_label("标题",exact=True).fill("副本稿版交接")
            modal.get_by_label("负责角色").fill("写手")
            modal.get_by_label("下一个接收角色").fill("统筹")
            modal.get_by_label("交付要求").fill("交付已保存的第二版")
            with p.expect_response(lambda r:r.request.method=="POST" and r.url.endswith("/role-work") and r.request.post_data_json.get("action")=="assign") as assigned:
                modal.get_by_role("button",name="派单",exact=True).click()
            result=assigned.value.json()
            assert assigned.value.status==200,result
            task=next(t for t in result["tasks"] if t["title"]=="副本稿版交接")
            p.goto(f"{base}/?view=work&date={day}&task={task['id']}")
            p.get_by_role("button",name="打开原单").click()
            modal.get_by_label("我使用的角色名").fill("写手")
            modal.get_by_role("button",name="领取",exact=True).click()
            modal.get_by_role("button",name="交付产物").click()
            version=modal.get_by_label("绑定已保存稿版");option=version.locator("option").filter(has_text="副本稿件乙").get_attribute("value")
            version.select_option(option);modal.get_by_label("产物内容或交接说明").fill("副本第二版交付")
            modal.get_by_role("button",name="交给 统筹").click()
            expect(modal.get_by_text("副本第二版交付",exact=True).first).to_be_visible()
            modal.get_by_label("我使用的角色名").fill("统筹")
            with p.expect_response(lambda r:r.request.method=="POST" and r.url.endswith("/role-work") and r.request.post_data_json.get("action")=="receive") as received:
                modal.get_by_role("button",name="签收",exact=True).click()
            assert received.value.status==200,received.value.text()
            done=next(t for t in received.value.json()["tasks"] if t["id"]==task["id"])
            pkg=done["packages"][0]
            assert done["state"]=="received" and (pkg["fact"],pkg["revision"],pkg["received_by"])==(key,2,"统筹"),pkg
            print("isolated handoff",task["id"],"assigned, claimed, delivered and received with",key,"revision",pkg["revision"])
            handoff=minted.replace("view=write","view=handoff")+"&revision=2"
            p.goto(handoff)
            review=p.get_by_role("dialog",name="稿件审核")
            try:
                review.get_by_role("button",name="审核通过",exact=True).click(timeout=10000)
            except Exception:
                print("handoff link",p.url,p.locator("main").inner_text()[-650:],flush=True)
                raise
            expect(review.get_by_role("heading",name="X 短帖 · 第 2 版")).to_be_visible()
            p.reload()
            expect(review.get_by_role("heading",name="X 短帖 · 第 2 版")).to_be_visible()
            review.get_by_role("button",name="登记本版交接").click()
            target=(datetime.now(timezone(timedelta(hours=8)))+timedelta(hours=4)).strftime("%Y-%m-%dT%H:%M")
            review.get_by_label("目标时刻（北京）").fill(target)
            review.get_by_label("签收负责人").fill("统筹")
            review.get_by_label("本版排期的放行依据").fill("隔离库已签收 r2，仅验证排期登记，不执行")
            with p.expect_response(lambda r:r.request.method=="POST" and "/x-handoff/" in r.url) as scheduled:
                review.get_by_role("button",name="按此时间发布",exact=True).click()
            assert scheduled.value.status==409 and "原发布单" in scheduled.value.text(),scheduled.value.text()
            p.goto(f"{base}/?view=work&date={day}")
            p.get_by_role("button",name="新建派单").click()
            modal=p.locator("dialog[open]")
            modal.get_by_label("我使用的角色名").fill("统筹")
            modal.get_by_label("任务类型").select_option("publish")
            modal.get_by_label("关联事实卡或稿号").select_option(key)
            modal.get_by_label("标题",exact=True).fill("副本发布单")
            modal.get_by_label("负责角色").fill("统筹")
            modal.get_by_label("下一个接收角色").fill("复核")
            modal.get_by_label("交付要求").fill("隔离库仅入队，不执行")
            with p.expect_response(lambda r:r.request.method=="POST" and r.url.endswith("/role-work") and r.request.post_data_json.get("action")=="assign") as issued:
                modal.get_by_role("button",name="派单",exact=True).click()
            assert issued.value.ok,issued.value.text()
            pub=next(t for t in issued.value.json()["tasks"] if t["title"]=="副本发布单")
            p.goto(f"{base}/?view=work&date={day}&task={pub['id']}")
            p.get_by_role("button",name="打开原单").click()
            modal.get_by_label("我使用的角色名").fill("统筹")
            with p.expect_response(lambda r:r.request.method=="POST" and r.url.endswith("/role-work") and r.request.post_data_json.get("action")=="claim") as claim:
                modal.get_by_role("button",name="领取",exact=True).click()
            assert claim.value.ok,claim.value.text()
            p.goto(handoff)
            review.get_by_label("目标时刻（北京）").fill(target)
            review.get_by_label("签收负责人").fill("统筹")
            review.get_by_label("本版排期的放行依据").fill("副本签收并已领取原发布单")
            with p.expect_response(lambda r:r.request.method=="POST" and "/x-handoff/" in r.url) as scheduled:
                review.get_by_role("button",name="按此时间发布",exact=True).click()
            assert scheduled.value.ok,scheduled.value.text()
            receipt=scheduled.value.json()["receipt"]
            assert receipt["schedule_authorization"]["actor"]=="统筹" and not receipt.get("published_at"),receipt
            print("isolated schedule",receipt["state"],receipt.get("dispatch_queue"),flush=True)
            p.goto(f"{base}/?view=calendar&date={day}")
            p.get_by_role("button",name="已排期",exact=True).click()
            row=p.locator("main tbody tr").filter(has_text=re.compile("副本发布单|副本稿件乙"))
            try:
                expect(row).to_have_count(1)
            except AssertionError:
                print("schedule rows",p.locator("main").inner_text()[-800:],flush=True);raise
            row.get_by_role("button",name="队列原单").click()
            expect(p.get_by_role("dialog").get_by_role("link",name="岗位原单")).to_have_attribute("href",re.compile("task="+str(pub["id"])+"$"))
            assert receipt["dispatch_queue"]["publish_task"]==pub["id"] and receipt["dispatch_queue"]["state"]=="queued" and receipt["dispatch_queue"]["intent_at"] is None
            # Retry the identical release against the disposable origin only.
            path=urlsplit(scheduled.value.url).path
            replay=ctx.request.post(origin+path,data=scheduled.value.request.post_data_json)
            assert replay.status==409 or (replay.ok and replay.json()["receipt"]["dispatch_queue"]["job_id"]==receipt["dispatch_queue"]["job_id"]),replay.text()
            print("isolated duplicate release",replay.status,flush=True)
            with closing(sqlite3.connect(db)) as check:
                assert check.execute("SELECT COUNT(*) FROM browser_extension_jobs WHERE task=?",(pub["id"],)).fetchone()==(1,)

            p.goto(handoff.replace("revision=2","revision=1"))
            expect(review.get_by_role("alert")).to_contain_text("当前稿件为第 2 版")
            expect(review.get_by_role("link",name="查看当前第 2 版")).to_be_visible()
            print("isolated review and handoff deep link: reopened approved r2; obsolete r1 flagged")
            if assets:
                select_entry(assets,"old")
                p.goto(minted)
                expect(p.locator("script[type=module][src]")).to_have_attribute("src",old_script)
                expect(p.locator("#draft-body")).to_have_value("第二版正文")
                expect(p.locator("#draft-title")).to_have_value("副本稿件乙")
                after=ctx.request.get(origin+path).json()["receipt"]
                assert after["dispatch_queue"]["job_id"]==receipt["dispatch_queue"]["job_id"] and after["dispatch_queue"]["state"]=="queued" and after["dispatch_queue"]["intent_at"] is None
                old_order=next(t for t in ctx.request.get(origin+f"/api/days/{day}/role-work").json()["tasks"] if t["id"]==task["id"])
                assert old_order["state"]=="received" and old_order["packages"][0]["revision"]==2
                assert ctx.request.get(base+new_script).ok
                print("rollback on same origin:",old_script,"->",new_script,"->",old_script,"; previous UI reopened",key,"r2; received order",task["id"],"and queued job",after["dispatch_queue"]["job_id"],"retained")
            browser.close()
if __name__=="__main__":main()
