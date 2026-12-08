import sqlite3, json
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
db.row_factory = sqlite3.Row
try:
    rows = db.execute("SELECT * FROM browser_extension_jobs WHERE id IN (1,2,3,4)").fetchall()
    for r in rows:
        d = dict(r)
        print("job", d.get("id"), "task", d.get("task"), "purpose", d.get("purpose"), "state", d.get("state"))
        for k in ("due_at","claimed_at","intent_at","permalink","outcome","detail","submitted_evidence","created_at"):
            v = d.get(k)
            if v: print("  ", k, "=", str(v)[:600])
        print()
except Exception as e:
    print("err", e)
# also list columns of the table
cols = db.execute("PRAGMA table_info(browser_extension_jobs)").fetchall()
print("columns:", [c[1] for c in cols])
