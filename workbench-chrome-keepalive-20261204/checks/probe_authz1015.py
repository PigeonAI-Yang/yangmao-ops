import sqlite3
con=sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
con.row_factory=sqlite3.Row
for r in con.execute("select rowid,* from short_schedule_authorizations where fact like 'C-20261129-1015%' or instr(fact,'1015')>0 limit 5"):
    print(dict(r))
print('--- any authz rows mentioning task 18 or 17')
for r in con.execute("select rowid,* from short_schedule_authorizations where role_task in (17,18) limit 5"):
    print(dict(r))
