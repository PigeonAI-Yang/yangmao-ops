import sqlite3, json
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
db.row_factory = sqlite3.Row
rows = db.execute("SELECT id, task, rev, purpose, state, intent_at, receipt, package FROM browser_extension_jobs WHERE id IN (6,8,9) ORDER BY id").fetchall()
for r in rows:
    print("="*20, "job", r["id"], "="*20)
    print("task", r["task"], "rev", r["rev"], "purpose", r["purpose"], "state", r["state"], "intent_at", r["intent_at"])
    try:
        rec = json.loads(r["receipt"]) if r["receipt"] else None
        print(json.dumps(rec, ensure_ascii=False, indent=1)[:3500] if rec else "(no receipt)")
    except Exception as e:
        print("receipt parse error", e, str(r["receipt"])[:500])
    try:
        pkg = json.loads(r["package"]) if r["package"] else None
        if pkg:
            print("--- package body:", repr(pkg.get("body",""))[:400])
            print("--- package media:", json.dumps(pkg.get("media"), ensure_ascii=False)[:200] if pkg.get("media") else None, "schema:", pkg.get("schema"))
    except Exception as e:
        print("package parse error", e)
