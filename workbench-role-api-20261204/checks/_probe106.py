import sqlite3, json
con=sqlite3.connect('file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro',uri=True)
# 搜索各表里的 106/107/108 线索
for t in ['browser_extension_preparation_events','browser_extension_jobs']:
    try:
        rows=con.execute(f"SELECT count(*) FROM {t}").fetchone()
        print(t,'count',rows[0])
    except Exception as e: print(t,'err',e)
rows=con.execute("SELECT max(id) FROM browser_extension_jobs").fetchone()
print('max job id',rows[0])
# preparation events 里的 identity 相关
try:
    rows=con.execute("SELECT job,kind,substr(detail,1,120) FROM browser_extension_preparation_events ORDER BY id DESC LIMIT 6").fetchall()
    for r in rows: print(r)
except Exception as e: print('prep err',e)
con.close()
