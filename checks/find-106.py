import sqlite3, json
con = sqlite3.connect('file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro', uri=True)
print("role_work 106-108:")
for r in con.execute("SELECT id, kind, assignee, state, day, fact FROM role_work WHERE id IN (106,107,108)").fetchall():
    print(" ", r)
print("role_work max:", con.execute("SELECT max(id) FROM role_work").fetchone()[0])
print("task_runs 106-108:")
try:
    for r in con.execute("SELECT id, kind, state FROM task_runs WHERE id IN (106,107,108)").fetchall():
        print(" ", r)
except Exception as e:
    print(" err", e)
print("preparation_events max:", con.execute("SELECT max(rowid) FROM browser_extension_preparation_events").fetchone()[0])
