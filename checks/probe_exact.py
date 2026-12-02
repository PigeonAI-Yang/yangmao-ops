import sqlite3
c=sqlite3.connect("file:"+r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3"+"?mode=ro",uri=True)
exact=[]
leo=[]
for (tbl,) in c.execute("SELECT name FROM sqlite_master WHERE type='table'"):
    try:
        cols=[d[1] for d in c.execute(f"PRAGMA table_info({tbl})")]
        rows=c.execute(f"SELECT * FROM {tbl}").fetchmany(3000)
    except Exception: continue
    for row in rows:
        for i,v in enumerate(row):
            if isinstance(v,str):
                if "2127413763771146399" in v: exact.append((tbl,cols[i],v[:100]))
                if "LeoMoney" in v: leo.append((tbl,cols[i],v[:100]))
print("exact post-id hits:",len(exact))
for h in exact[:8]: print(h)
print("LeoMoney exact-case hits:",len(leo))
for h in leo[:8]: print(h)
c.close()
