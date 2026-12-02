"""Replay actual ZCode artifacts and task IDs on a SQLite backup, never the daily store."""
from contextlib import contextmanager
from hashlib import sha256
from pathlib import Path
from tempfile import mkdtemp
import json
import os
import socket
import sqlite3
import subprocess
import time

from playwright.sync_api import expect, sync_playwright
from operations import ROOT, DAY, API, request, port, isolated_browser, png

BIN = Path(os.environ.get("YANGMAO_OPS_TEST_BIN", ROOT / "target/role-versions/debug/yangmao-ops.exe"))
ASSETS = Path(os.environ.get("YANGMAO_OPS_TEST_ASSETS", ROOT / "target/role-versions-ui"))
FACT = "P-20261128-03"
TASKS = f"{API}/role-work"
DRAFT = f"{API}/drafts/{FACT}/x"


@contextmanager
def local_server(db, number):
    with subprocess.Popen([BIN, "serve", "--daily", "--port", str(number), "--db", db, "--assets", ASSETS],
                          cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                          creationflags=subprocess.CREATE_NO_WINDOW) as p:
        try:
            for _ in range(60):
                with socket.socket() as s:
                    if s.connect_ex(("127.0.0.1", number)) == 0:
                        break
                if p.poll() is not None:
                    raise RuntimeError(p.stderr.read().decode("utf-8"))
                time.sleep(.1)
            else:
                raise RuntimeError("isolated port not listening")
            yield
        finally:
            p.terminate()
            p.wait(timeout=8)


def main():
    folder = Path(mkdtemp(prefix="role-versions-", dir=ROOT / "state"))
    db = folder / "verification.sqlite3"
    canonical = ROOT / "state/ops.sqlite3"
    with sqlite3.connect(canonical.as_uri()+"?mode=ro", uri=True) as src, sqlite3.connect(db) as dest:
        src.backup(dest)
    number = port()
    get = request(number)
    with local_server(db, number):
        original = {t["id"]:t for t in get("GET", TASKS)["tasks"]}
        assert [original[x]["state"] for x in [2,3]] == ["received","received"]
        assert original[5]["state"] in ("delivered","received")
        assert not any(original[x]["packages"] for x in [2,3,5])
        body = (ROOT.parent / "yangmao-web" / original[2]["artifact"]).read_bytes()
        image = Path(original[3]["artifact"]).read_bytes()
        hashes = [sha256(b).hexdigest() for b in [body,image]]
        assert all(h in original[3]["result"] for h in hashes)
        assert get("POST", f"{API}/media/{FACT}", image, mime="image/jpeg")["id"] == hashes[1]
        def save(image_id,rev):
            return get("PUT", DRAFT, {"title": original[2]["title"],"body":body.decode("utf-8-sig"),
                                       "expected_revision":rev,"layout":{"cover":image_id,"images":[]}})
        assert save(hashes[1],0)["revision"]==1
        def task(action, num, actor, status=200, **more):
            r=get("POST",TASKS,{"action":action,"id":num,"actor":actor,**more},status)
            return next((t for t in r.get("tasks",[]) if t["id"]==num),r)
        def handoff(n,actor,rev,status=200):
            return task("deliver",n,actor,status,result=f"本地交付第 {rev} 版",
                        binding={"fact":FACT,"channel":"x","revision":rev})
        def approve(rev):
            return get("POST",DRAFT+"/workflow",{"action":"approve","revision":rev})
        if original[5]["state"]=="delivered":
            task("receive",5,"采集",409)
        assert handoff(2,"写手",1)["packages"][0]["received_at"] is None
        task("receive",2,"统筹",package=1)
        assert handoff(3,"设计",1)["packages"][0]["media_ids"]==[hashes[1]]
        with sync_playwright() as pw:
            browser,page,base=isolated_browser(pw,number)
            try:
                page.goto(base+f"?date={DAY}&view=work")
                expect(page.get_by_role("heading",name="新任务交接")).to_be_visible()
                page.get_by_role("textbox",name="我使用的角色名").fill("写手")
                row=page.locator("article").filter(has=page.get_by_role("heading",name="#3 · "+original[3]["title"]))
                row.get_by_role("button",name="签收",exact=True).click()
                expect(row.get_by_text("写手 已签收此版",exact=False)).to_be_visible()
                assert handoff(5,"统筹",1,409)["error"]
                approve(1)
                assert handoff(5,"统筹",1)["packages"][0]["review"]=="approved"
                replacement=get("POST",f"{API}/media/{FACT}",png([20,45,220]),mime="image/png")["id"]
                assert replacement!=hashes[1] and save(replacement,1)["revision"]==2
                task("receive",5,"采集",409,package=1)
                handoff(5,"统筹",1,409)
                handoff(5,"统筹",2,409)
                page.reload()
                expect(row.get_by_role("heading",name=f"{FACT} · x 第 1 版 · 旧版")).to_be_visible()
                expect(row.get_by_text("写手 已签收此版",exact=False)).to_be_visible()
                approve(2)
                handoff(5,"统筹",2)
                task("receive",5,"采集",409,package=1)
                accepted=task("receive",5,"采集",package=2)
                assert accepted["packages"][0]["media_ids"]==[replacement]
                assert accepted["packages"][0]["received_by"]=="采集"
                assert accepted["packages"][1]["current"] is False and not accepted["packages"][1]["received_at"]
            finally:
                browser.close()
        assert get("GET",f"{API}/calendar")["entries"]==[]
    proof={"scope":"read-only backup of original #2/#3/#5; all mutations isolated",
           "source_hashes":hashes,"same_task_id":accepted["id"],"packages":[
               {k:p[k] for k in ["sequence","revision","media_ids","received_by","current","review"]} for p in accepted["packages"]],
           "checks":["existing legacy signoffs unchanged","native image received in Edge","unapproved refused","old package refused after image change","rebound same task approved and received","no schedule created"]}
    (folder/"verification.json").write_text(json.dumps(proof,ensure_ascii=False,indent=2),encoding="utf-8")
    print(folder/"verification.json")
    print(json.dumps(proof,ensure_ascii=False))


if __name__=="__main__":
    main()
