import sqlite3, json, urllib.request, urllib.error
db = sqlite3.connect("target/article-line-3d2f0f28-candidate/verify/formal-copy.sqlite3")
print("--- task_admin-ish tables ---")
for r in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%task%' ORDER BY name"):
    print(r[0])
# x_article lane 的开关存哪
try:
    rows = db.execute("SELECT * FROM task_states WHERE task LIKE '%article%' OR task LIKE '%x_article%'").fetchall()
    print("task_states:", rows[:4])
except Exception as e:
    pass
for t in ["task_admin", "tasks", "task_control", "task_switches"]:
    try:
        cols = [x[0] for x in db.execute("SELECT name FROM pragma_table_info('%s')" % t)]
        print(t, cols)
    except Exception:
        pass
db.close()
