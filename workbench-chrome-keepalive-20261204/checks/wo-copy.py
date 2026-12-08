import sqlite3, json, shutil, os
# make fresh copy of production db
src = sqlite3.connect("file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro", uri=True)
dst_path = "J:/PigeonYang/yangmao-ops/checks/writeoff-copy.sqlite3"
if os.path.exists(dst_path): os.remove(dst_path)
dst = sqlite3.connect(dst_path)
src.backup(dst)
dst.close(); src.close()
print("copy done")
db = sqlite3.connect(dst_path)
db.row_factory = sqlite3.Row
r = db.execute("SELECT package, receipt, intent_at, task, rev, day FROM browser_extension_jobs WHERE id=26").fetchone()
p = json.loads(r["package"])
print("job26 pkg keys:", sorted(p.keys()))
print("fact:", p.get("fact"), "| revision:", p.get("revision"), "| fingerprint:", str(p.get("fingerprint"))[:40])
print("source_task:", p.get("source_task"), "| media schema:", p.get("schema"), "| media:", str(p.get("media"))[:80])
print("day:", r["day"], "task:", r["task"], "rev:", r["rev"])
# auth state before
rows = db.execute("SELECT rowid, day, fact, rev, role_task, state, digest, actor, target_at FROM short_schedule_authorizations WHERE day='2026-12-01' AND state='extension_dispatch'").fetchall()
for x in rows: print("auth-dispatch:", dict(x))
