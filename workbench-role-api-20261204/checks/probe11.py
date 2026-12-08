import sqlite3, json
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
rows = db.execute("SELECT id, task, rev, state, intent_at, receipt, package FROM browser_extension_jobs WHERE id=11").fetchall()
for r in rows:
    print("job", r[0], "task", r[1], "rev", r[2], "state", r[3], "intent_at", r[4])
    rec = json.loads(r[5]) if r[5] else {}
    print(json.dumps(rec, ensure_ascii=False, indent=1)[:4000])
