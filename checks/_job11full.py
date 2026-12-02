import sqlite3, json
con=sqlite3.connect('file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro',uri=True)
r=con.execute("SELECT receipt FROM browser_extension_jobs WHERE id=11").fetchone()
rec=json.loads(r[0])
print('top-level keys:',list(rec.keys()))
for k,v in rec.items():
    if k!='narrow_stops':
        print(k,'=',json.dumps(v,ensure_ascii=False)[:300])
con.close()
