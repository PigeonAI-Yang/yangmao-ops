import sqlite3, json, datetime
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
db.row_factory = sqlite3.Row
print("== task runs today ==")
try:
    rows = db.execute("SELECT id, kind, state, started_at, finished_at, detail FROM task_runs ORDER BY id DESC LIMIT 8").fetchall()
    for r in rows:
        d = dict(r)
        print(r["id"], r["kind"], r["state"], str(r["started_at"])[:19], "->", str(r["finished_at"])[:19] if r["finished_at"] else "-")
        det = d.get("detail")
        if det: print("   detail:", str(det)[:200])
except Exception as e:
    print("runs err", e)
print()
print("== growth follow/unfollow tables ==")
tbls = [t[0] for t in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE '%growth%' OR name LIKE '%relationship%' OR name LIKE '%follow%')").fetchall()]
print(tbls)
for t in tbls[:8]:
    try:
        n = db.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]
        print(t, n)
    except Exception as e:
        print(t, "err", e)
