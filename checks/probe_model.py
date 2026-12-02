import sqlite3
c = sqlite3.connect(r"J:/PigeonYang/yangmao-ops/state/ops.sqlite3")
print("--- role_work since 11-28")
for r in c.execute("SELECT day,id,kind,assignee,state,fact FROM role_work WHERE day>='2026-11-28' ORDER BY day,id").fetchall():
    print(r)
print("--- role_work_packages")
for r in c.execute("SELECT day,fact,task_id,seq,channel,rev,received_by,received_at FROM role_work_packages ORDER BY day,task_id,seq LIMIT 20").fetchall():
    print(r)
print("--- draft_versions x")
for r in c.execute("SELECT day,fact,channel,rev FROM draft_versions WHERE channel='x' ORDER BY day,fact,rev LIMIT 20").fetchall():
    print(r)
print("--- reviews/approvals tables")
print(c.execute("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%review%' OR name LIKE '%approv%' OR name LIKE '%draft%'").fetchall())
