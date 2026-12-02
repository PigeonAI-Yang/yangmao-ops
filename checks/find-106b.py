import sqlite3, json
con = sqlite3.connect('file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro', uri=True)
print("task_runs cols:", [c[1] for c in con.execute("PRAGMA table_info(task_runs)")])
for r in con.execute("SELECT rowid, task_id, state FROM task_runs WHERE rowid IN (106,107,108)").fetchall():
    print(" rowid:", r)
print("task_runs max rowid:", con.execute("SELECT max(rowid) FROM task_runs").fetchone()[0])
