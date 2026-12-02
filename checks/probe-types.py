import sqlite3
c = sqlite3.connect("state/scratch-verify.sqlite3")
print("intake table:", bool(c.execute("select count(*) from sqlite_master where name='x_list_intake_jobs'").fetchone()[0]))
print("cols:", [r[1] for r in c.execute("pragma table_info(x_list_intake_jobs)")])
# task_configs 精确类型
for r in c.execute("SELECT task,typeof(enabled),typeof(at),typeof(weekday),typeof(version),typeof(effective_at) FROM task_configs"):
    print(r)
