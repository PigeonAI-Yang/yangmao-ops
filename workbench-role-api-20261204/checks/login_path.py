"""Recover a copied daily workbench from an unrelated startup directory."""
from hashlib import sha256
import json
from pathlib import Path
import re
import sqlite3
import subprocess
from tempfile import mkdtemp

from firefox_draft import listener, wait_for
from operations import BIN, ROOT, SITE, port, request


folder=Path(mkdtemp(prefix="login-path-",dir=ROOT/"state"))
other=folder/"unrelated-cwd"
other.mkdir()
db=folder/"daily-copy.sqlite3"
reader=ROOT.parent/"pyaireader"
assets=ROOT/"state/runtime/workbench/assets"
with sqlite3.connect((ROOT/"state/ops.sqlite3").as_uri()+"?mode=ro",uri=True) as original:
    snapshots=original.execute("SELECT day,body,rev FROM snapshots WHERE day IN ('2026-11-28','2026-11-29') ORDER BY day").fetchall()
assert [d for d,_,_ in snapshots]==["2026-11-28","2026-11-29"]
with sqlite3.connect(db) as copy:
    copy.execute("CREATE TABLE snapshots(day TEXT PRIMARY KEY, body TEXT NOT NULL, rev INTEGER NOT NULL)")
    copy.executemany("INSERT INTO snapshots VALUES(?,?,?)",snapshots)


def args(path,n):
    return [BIN,"serve","--daily","--app-root",ROOT,"--db",path,"--site",SITE,"--reader",reader,"--assets",assets,"--port",str(n)]


results={}
for cwd in [ROOT,other]:
    n=port()
    with subprocess.Popen(args(db,n),cwd=cwd,creationflags=subprocess.CREATE_NO_WINDOW,
                          stdout=subprocess.DEVNULL,stderr=subprocess.PIPE) as proc:
        try:
            wait_for(lambda: listener(n) or proc.poll() is not None)
            assert proc.poll() is None,proc.stderr.read().decode("utf-8")
            call=request(n)
            homepage=call("GET","/")
            static=re.findall(rb'(?:src|href)="(/assets/[^"]+)"',homepage)
            assert len(static)==2,homepage
            for endpoint in static:
                text=endpoint.decode("ascii")
                assert call("GET",text)==(assets/text.removeprefix("/")).read_bytes()
            days=call("GET","/api/days")
            assert days==["2026-11-29","2026-11-28"],days
            rows=[call("GET",f"/api/days/{d}") for d in days]
            assert [r["revision"] for r in rows]==[r for _,_,r in reversed(snapshots)]
            timeline=call("GET","/api/timeline")
            publications=[p["url"] for day in timeline for p in day["publications"]]
            assert any("BV1841tztEE3" in u for u in publications if u),publications
            archive=[e["id"] for day in timeline for e in day["schedule"]["items"] if e["archive_only"]]
            assert archive, timeline
            results[cwd.name]={"cwd":str(cwd),"days":days,"revision":[r["revision"] for r in rows],
                "assets":[e.decode() for e in static],"archived_schedule_rows":len(archive),
                "known_publication":"BV1841tztEE3"}
        finally:
            proc.terminate()
            proc.wait(timeout=10)
assert not (other/"state/ops.sqlite3").exists()
missing=folder/"absent"/"daily.sqlite3"
n=port()
failed=subprocess.run(args(missing,n),cwd=other,capture_output=True,timeout=10,creationflags=subprocess.CREATE_NO_WINDOW)
assert failed.returncode != 0 and not missing.parent.exists() and not listener(n),failed
assert "不会创建空库" in failed.stderr.decode("utf-8"),failed.stderr
blank=folder/"blank.sqlite3"
blank.touch()
n=port()
failed_blank=subprocess.run(args(blank,n),cwd=other,capture_output=True,timeout=10,creationflags=subprocess.CREATE_NO_WINDOW)
assert failed_blank.returncode != 0 and blank.stat().st_size == 0 and not listener(n),failed_blank

receipt=folder/"verification.json"
receipt.write_text(json.dumps({"binary_sha256":sha256(BIN.read_bytes()).hexdigest(),
    "runs":results,"bound":{"app_root":str(ROOT),"db_copy":str(db),"site":str(SITE),"reader":str(reader),"assets":str(assets)},
    "missing":{"exit":failed.returncode,"created":False,"listening":False},
    "blank":{"exit":failed_blank.returncode,"touched":False,"listening":False}},ensure_ascii=False,indent=2),encoding="utf-8")
print(receipt)
