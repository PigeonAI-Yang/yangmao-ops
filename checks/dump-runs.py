import sqlite3,json
con=sqlite3.connect('file:checks/copy-409-fresh.sqlite3?mode=ro',uri=True)
rows=con.execute("SELECT action,attempt,offered_at,finished_at,result FROM article_transport_runs WHERE operation='67a5838b6ea9f428d72b6d97b04e3ed821b42d5b0e62cf6b' ORDER BY rowid").fetchall()
for a,att,o,f,r in rows:
    print(a,att,o,'->',f)
    if r:
        v=json.loads(r)
        print('  ',json.dumps({k:v.get(k) for k in ['status','reason','phase','evidence'] if k in v},ensure_ascii=False)[:500])
con.close()
