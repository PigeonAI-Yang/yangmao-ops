import sqlite3, json
con = sqlite3.connect('file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro', uri=True)
row = con.execute("SELECT receipt FROM browser_extension_jobs WHERE id=11").fetchone()
if row and row[0]:
    r = json.loads(row[0])
    print("keys:", list(r.keys()))
    ns = r.get("narrow_stops")
    if ns:
        for i, s in enumerate(ns):
            print("stop%d:" % i, json.dumps(s, ensure_ascii=False))
    print("reason:", r.get("reason"), "| stage:", r.get("stage"))
    print("diagnostics:", json.dumps(r.get("diagnostics"), ensure_ascii=False) if r.get("diagnostics") else None)
    print("mount_observation:", json.dumps(r.get("mount_observation"), ensure_ascii=False) if r.get("mount_observation") else None)
else:
    print("no receipt")
