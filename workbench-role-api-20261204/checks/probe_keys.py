import sqlite3, json
con = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
con.row_factory = sqlite3.Row
print("== draft_reviews ==")
for r in con.execute("select * from draft_reviews"):
    print(dict(r))
print("== manual_x_handoffs ==")
for r in con.execute("select day,fact,channel,rev,substr(digest,1,12) as dg,prepared_at,planned_at,post_id from manual_x_handoffs"):
    print(dict(r))
print("== x_local_dispatch rows ==")
try:
    n = con.execute("select count(*) from x_local_dispatch").fetchone()[0]
    print("count:", n)
except Exception as e:
    print(e)
print("== 11-29 role_work now ==")
for r in con.execute("select id,kind,state,assignee,recipient,fact from role_work where day='2026-11-29'"):
    print(dict(r))
print("== acceptance draft ==")
for r in con.execute("select day,fact,channel,owner from drafts where fact like 'C-%'"):
    print(dict(r))
for r in con.execute("select rev,substr(title,1,30) as t,substr(body,1,50) as b from draft_versions where fact like 'C-%'"):
    print(dict(r))
