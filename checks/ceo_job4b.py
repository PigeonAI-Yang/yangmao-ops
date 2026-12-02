import sqlite3, json
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
db.row_factory = sqlite3.Row
rows = db.execute("SELECT id, state, receipt, engine, package, actor, rev, granted_at, deadline, lease FROM browser_extension_jobs WHERE id IN (1,4)").fetchall()
for r in rows:
    d = dict(r)
    print("job", d["id"], "state", d["state"], "actor", d.get("actor"), "rev", d.get("rev"), "engine", d.get("engine"), "pkg", d.get("package"))
    rc = d.get("receipt")
    if rc:
        print("receipt len", len(rc))
        print(rc[:3000])
    else:
        print("receipt NULL")
    print("---")
# check related tables
tbls = [t[0] for t in db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()]
print([t for t in tbls if "recon" in t or "extension" in t or "browser" in t])
