import sqlite3, json, datetime
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
db.row_factory = sqlite3.Row
rows = db.execute("SELECT id, day, task, actor, rev, purpose, state, granted_at, deadline, due_at, claimed_at, intent_at, receipt FROM browser_extension_jobs WHERE id BETWEEN 5 AND 13 ORDER BY id").fetchall()
for r in rows:
    d = dict(r)
    rc = d.get("receipt")
    rj = json.loads(rc) if rc else {}
    out = {
        "id": d["id"], "task": d["task"], "rev": d["rev"], "state": d["state"],
        "due_at": d["due_at"], "deadline": d["deadline"],
        "receipt_keys": list(rj.keys())[:12],
    }
    for k in ("planned_at","target_at","scheduled_at","queue_position"):
        if k in rj: out[k] = rj[k]
    print(json.dumps(out, ensure_ascii=False, default=str))
now = datetime.datetime.now(datetime.timezone.utc)
print("now_utc:", now.isoformat())
print("now_beijing:", (now + datetime.timedelta(hours=8)).strftime("%H:%M"))
db.close()
