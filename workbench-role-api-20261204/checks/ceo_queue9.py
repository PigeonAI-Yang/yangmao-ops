import sqlite3, datetime, json
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
db.row_factory = sqlite3.Row
print("== browser_extension_jobs recent ==")
cols = [r[1] for r in db.execute("PRAGMA table_info(browser_extension_jobs)").fetchall()]
print("cols:", cols)
rows = db.execute("SELECT * FROM browser_extension_jobs ORDER BY id DESC LIMIT 20").fetchall()
for r in rows:
    d = dict(r)
    keep = {k: d[k] for k in d if k in ("id","queue_id","publish_id","task_id","status","state","planned_at","scheduled_at","claimed_at","intent_at","permalink","not_before","created_at","updated_at","job_id","round_no","result","receipt_reason","expires_at","window_end")}
    print(json.dumps(keep, ensure_ascii=False, default=str))
print()
print("== x publish queue if exists ==")
try:
    rows = db.execute("SELECT * FROM browser_extension_queue ORDER BY id DESC LIMIT 15").fetchall()
    for r in rows:
        print(json.dumps(dict(r), ensure_ascii=False, default=str)[:400])
except Exception as e:
    print("no queue table:", e)
db.close()
