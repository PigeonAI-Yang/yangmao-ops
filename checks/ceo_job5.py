import sqlite3, json
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
db.row_factory = sqlite3.Row
r = db.execute("SELECT * FROM browser_extension_jobs WHERE id=5").fetchone()
d = dict(r)
for k in ("id","day","task","actor","rev","purpose","engine","state","granted_at","deadline","claimed_at","intent_at","lease","due_at"):
    print(k, "=", d.get(k))
print()
print("== receipt ==")
rc = json.loads(d["receipt"]) if d.get("receipt") else {}
print(json.dumps(rc, ensure_ascii=False, indent=1)[:3000])
print()
print("== preparation events / related tables ==")
tables = [x[0] for x in db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()]
for t in tables:
    if "prepar" in t or "event" in t.lower() or "stop" in t:
        print("table:", t)
db.close()
