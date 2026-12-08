import sqlite3, json
con=sqlite3.connect('file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro',uri=True)
for jid in (106,107,108):
    r=con.execute("SELECT id,state,claimed_at,receipt FROM browser_extension_jobs WHERE id=?",(jid,)).fetchone()
    if not r: print(jid,'missing'); continue
    print('=== job',jid,r[1],'claimed',r[2])
    try:
        rec=json.loads(r[3]) if r[3] else {}
        s=json.dumps(rec,ensure_ascii=False)
        print(s[:1600])
    except Exception as e: print('parse err',e)
con.close()
