import re
p=r'checks/repro-409.py'
s=open(p,encoding='utf-8').read()
# insert in-flight reset right after shutil.copy2(SRC,DB)
anchor='shutil.copy2(SRC,DB)'
reset='''shutil.copy2(SRC,DB)
# reset private_preview attempt2 to in-flight so require_offer finds the in-flight row
rw=sqlite3.connect(DB)
rw.execute("UPDATE article_transport_runs SET finished_at=NULL,result=NULL WHERE operation='67a5838b6ea9f428d72b6d97b04e3ed821b42d5b0e62cf6b' AND action='private_preview' AND attempt=2")
rw.commit()
n=rw.execute("SELECT COUNT(*) FROM article_transport_runs WHERE operation='67a5838b6ea9f428d72b6d97b04e3ed821b42d5b0e62cf6b' AND action='private_preview' AND attempt=2 AND finished_at IS NULL").fetchone()[0]
print('in-flight reset rows:',n)
rw.close()'''
assert anchor in s
s=s.replace(anchor,reset,1)
open(p,'w',encoding='utf-8').write(s)
print('patched')
