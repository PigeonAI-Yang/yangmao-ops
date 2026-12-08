import sqlite3, json
con = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
con.row_factory = sqlite3.Row
print("== x_local_dispatch ==")
try:
    rows = con.execute("select * from x_local_dispatch").fetchall()
    print("rows:", len(rows))
    for r in rows: print(dict(r))
except Exception as e:
    print("(err)", e)
print("== new authorization ==")
for r in con.execute("select day,fact,rev,role_task,target_at,state,platform_evidence from short_schedule_authorizations order by rowid desc limit 3"):
    print(dict(r))
