import sqlite3, json
db = sqlite3.connect("file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro", uri=True)
db.row_factory = sqlite3.Row
rows = db.execute("SELECT id, task, day, state, purpose, intent_at, due_at FROM browser_extension_jobs WHERE state IN ('unknown','claimed','preparing') OR id IN (24,25,26,27) ORDER BY id").fetchall()
for r in rows:
    d = dict(r)
    rec = db.execute("SELECT receipt FROM browser_extension_jobs WHERE id=?1", (d["id"],)).fetchone()["receipt"]
    j = json.loads(rec) if rec else {}
    print(d["id"], "task", d["task"], d["day"], d["state"], d["purpose"], "| intent:", d["intent_at"], "| reason:", j.get("reason"), "| cand:", j.get("candidate_url"))
# also what titles map to tasks
for tid in (206,):
    t = db.execute("SELECT id, title FROM role_work WHERE id=?1", (tid,)).fetchone()
    print("task", tid, dict(t) if t else None)
