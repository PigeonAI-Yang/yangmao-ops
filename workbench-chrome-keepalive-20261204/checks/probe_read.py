import sqlite3, json
con = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
rows = con.execute("select day,fact,channel,rev,substr(body,1,200) from draft_layouts").fetchall()
print("ALL draft_layouts rows:")
for r in rows:
    print(r)
# read what Layout::read would produce for the acceptance draft rev1
row = con.execute("select body from draft_layouts where day='2026-11-29' and fact='C-20261129-1014' and channel='x' and rev=1").fetchone()
print("acceptance layout row:", row)
