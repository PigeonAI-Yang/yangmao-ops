import sqlite3, json
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
db.row_factory = sqlite3.Row
for r in db.execute("SELECT id, task, actor, rev, purpose, state, granted_at, deadline, claimed_at, intent_at, due_at, substr(COALESCE(package,''),1,120) pkg, substr(COALESCE(receipt,''),1,300) rcpt FROM browser_extension_jobs ORDER BY id").fetchall():
    print(json.dumps(dict(r), ensure_ascii=False))
print("---auth---")
for r in db.execute("SELECT day, fact, rev, role_task, target_at, state, substr(COALESCE(platform_evidence,''),1,80) ev FROM short_schedule_authorizations ORDER BY day, fact").fetchall():
    print(json.dumps(dict(r), ensure_ascii=False))
