import sqlite3
con = sqlite3.connect('file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro', uri=True)
for t in ['drafts','draft_versions','draft_reviews','role_work','role_work_packages','local_media','task_configs','task_config_events']:
    print(t, [c[1]+':'+c[2] for c in con.execute("PRAGMA table_info([%s])" % t)])
print()
print("task_configs x_thread:")
for r in con.execute("SELECT * FROM task_configs").fetchall():
    print(" ", str(r)[:160])
