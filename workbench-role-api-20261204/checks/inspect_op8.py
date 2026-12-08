import sqlite3, json, shutil, os
src_db=r'state/ops.sqlite3'
dst=r'checks/copy-cover-resume.sqlite3'
src=sqlite3.connect('file:state/ops.sqlite3?mode=ro', uri=True)
if os.path.exists(dst): os.remove(dst)
dstcon=sqlite3.connect(dst)
src.backup(dstcon)
dstcon.close(); src.close()
con=sqlite3.connect(dst)
rows=con.execute("SELECT operation,action,attempt,finished_at,result FROM article_transport_runs WHERE task=8 ORDER BY action,attempt").fetchall()
for op,act,att,fin,res in rows:
    v=json.loads(res) if res else {}
    print(op[:12],act,att,'finished' if fin else 'inflight',v.get('status'),v.get('reason'),v.get('phase'))
print('---receipts---')
for r in con.execute("SELECT task,operation,layout,intent_at,public FROM article_workbench_receipts WHERE task=8").fetchall():
    print(r[0],r[1][:12],'layout:',str(r[2])[:60],'intent:',r[3],'public:',r[4])
con.close()
