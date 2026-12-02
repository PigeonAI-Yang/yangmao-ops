import sqlite3
c=sqlite3.connect("file:"+r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3"+"?mode=ro",uri=True)
hits=[]
for (tbl,) in c.execute("SELECT name FROM sqlite_master WHERE type='table'"):
    try:
        cols=[d[1] for d in c.execute(f"PRAGMA table_info({tbl})")]
    except Exception: continue
    textcols=[]
    for col in cols:
        pass
    # search all text-ish columns loosely
    try:
        rows=c.execute(f"SELECT * FROM {tbl}").fetchmany(2000)
    except Exception: continue
    names=cols
    for row in rows:
        for i,v in enumerate(row):
            if isinstance(v,str) and ("2127413763771146399" in v or "LeoMoney" in v or "leomoney" in v):
                hits.append((tbl,names[i],str(v)[:120]))
for h in hits[:10]: print(h)
print("total hits:",len(hits))
c.close()
