"""Read the approved 11/28 archive and verify the live workbench panel in isolation."""
from hashlib import sha256
import json
from pathlib import Path
from tempfile import mkdtemp
import sqlite3

from playwright.sync_api import expect, sync_playwright
from operations import BIN, ROOT, SITE, isolated_browser, port, request, server


DAY="2026-11-28"
TODAY="2026-11-29"
RECORD=Path(f"docs/operations/runs/{DAY}/script.md")
EPISODE=Path(f"video/episodes/{DAY}/revisions/daily-v3")
HASHES={"script.txt":"CF82B96A874F","script-zh-hant.txt":"78B81538F3AF","screen-captions.txt":"EB777D7C2EAC"}


def day_bundle(call,date=DAY):
    return next((r["daily_script"] for r in call("GET",f"/api/days/{date}")["inbox"]
        if r.get("kind")=="daily_script"),None)


def main():
    folder=Path(mkdtemp(prefix="daily-approved-archive-",dir=ROOT/"state"))
    db=folder/"test.sqlite3"
    with sqlite3.connect((ROOT/"state/ops.sqlite3").as_uri()+"?mode=ro",uri=True) as original, sqlite3.connect(db) as copy:
        copy.execute("CREATE TABLE snapshots(day TEXT PRIMARY KEY, body TEXT NOT NULL, rev INTEGER NOT NULL)")
        copy.executemany("INSERT INTO snapshots VALUES(?,?,?)",
            original.execute("SELECT day,body,rev FROM snapshots WHERE day in (?,?)",(DAY,TODAY)).fetchall())
    originals={path:(SITE/path).read_bytes() for path in [RECORD,*[EPISODE/name for name in HASHES]]}
    n=port()
    with server(db,n):
        call=request(n)
        bundle=day_bundle(call)
        assert bundle["current_revision"]=="daily-v3" and bundle["historically_delivered"] is True
        assert bundle["production_allowed"] is False and bundle["scope"]=="original_read_only"
        assert call("GET",bundle["receipt"]["href"])==originals[RECORD]
        version,=bundle["versions"]
        assert version["state"]=="approved" and version["availability"]=="verified_readable"
        assert {r["name"] for r in version["files"]}==set(HASHES) and version["production_allowed"] is False
        for row in version["files"]:
            assert row["recorded_sha256"]==HASHES[row["name"]] and row["recorded_hash_matches"] is True
            assert call("GET",row["href"])==originals[EPISODE/row["name"]]
        today=day_bundle(call,TODAY)
        assert today["historically_delivered"] is False and len(today["versions"])==3
        assert today["versions"][-1]["state"]=="awaiting_review"
        tasks=call("GET","/api/task-admin")["tasks"]
        disabled=[t for t in tasks if t["id"] in ("x_short_local_dispatch","x_article_local_dispatch")]
        assert len(disabled)==2 and all(not t["controllable"] and t["enabled"] is None for t in disabled)
        for task in disabled:
            call("POST",f"/api/task-admin/{task['id']}",{"action":"set_enabled","enabled":True},status=409)
        with sync_playwright() as pw:
            browser,page,base=isolated_browser(pw,n)
            try:
                page.goto(base+f"?date={DAY}")
                page.get_by_role("button",name="收件箱",exact=True).click()
                panel=page.locator(".daily-script-panel")
                expect(panel.get_by_text("原记录已交剪辑制作；此处仅供查阅。")).to_be_visible()
                expect(panel.get_by_text("已通过",exact=True)).to_be_visible()
                assert panel.get_by_role("link",name="核准屏显 ↗").get_attribute("href")==next(
                    r["href"] for r in version["files"] if r["id"]=="captions")
            finally:
                browser.close()
    fixture=folder/"site"
    for path,data in originals.items():
        (fixture/path).parent.mkdir(parents=True,exist_ok=True)
        (fixture/path).write_bytes(data)
    (fixture/EPISODE/"script.txt").write_bytes(originals[EPISODE/"script.txt"]+b"\nchanged")
    n=port()
    with server(db,n,fixture):
        call=request(n)
        tampered=day_bundle(call)["versions"][0]
        suspect=next(f for f in tampered["files"] if f["id"]=="zh-cn")
        assert suspect["href"] is None and not suspect["recorded_hash_matches"] and tampered["availability"]=="incomplete"
        call("GET",next(f["href"] for f in version["files"] if f["id"]=="zh-cn"),status=404)
        (fixture/RECORD).write_bytes(originals[RECORD].split("## 15:10 站主已批准".encode())[0])
        assert day_bundle(call) is None
    assert all((SITE/path).read_bytes()==data for path,data in originals.items())
    with sqlite3.connect(db) as copy:
        assert copy.execute("SELECT count(*) FROM role_work").fetchone()==(0,)
    proof=folder/"verification.json"
    proof.write_text(json.dumps({"binary_sha256":sha256(BIN.read_bytes()).hexdigest(),
        "approved_archive":bundle,"ui_verified":True,"unchanged_pending_revision":today["current_revision"],
        "changed_file":suspect,"directory_without_approval_not_listed":True,"no_production_work_created":True},
        ensure_ascii=False,indent=2),encoding="utf-8")
    print(proof)


if __name__=="__main__":
    main()
