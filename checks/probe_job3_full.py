import sqlite3,datetime,json
con=sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
con.row_factory=sqlite3.Row
row=con.execute("select * from browser_extension_jobs where id=3").fetchone()
print("cols:",list(row.keys()))
for k in row.keys():
    v=row[k]
    s=str(v)
    print(k,"=",s[:300])
print("--- stops")
try:
    for r in con.execute("select * from browser_extension_access_stops order by rowid desc limit 5"):
        print(dict(r))
except Exception as e:
    print("stops err",e)
print("bj now:",datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8))).strftime("%H:%M:%S"))
