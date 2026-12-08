import subprocess, sqlite3, urllib.request, urllib.error, json, time, os, shutil
EXE=r'target/article-merge-preview-20261201/build/release/yangmao-ops.exe'
SRC=r'checks/copy-409-fresh.sqlite3'
db=r'checks/copy-409-debug.sqlite3'
for suffix in ['','-wal','-shm']:
    if os.path.exists(db+suffix): os.remove(db+suffix)
shutil.copy2(SRC,db)
rw=sqlite3.connect(db)
rw.execute("UPDATE article_transport_runs SET finished_at=NULL,result=NULL WHERE operation='67a5838b6ea9f428d72b6d97b04e3ed821b42d5b0e62cf6b' AND action='private_preview' AND attempt=2")
rw.commit();rw.close()
err=open('checks/serve-debug-err.log','w')
p=subprocess.Popen([EXE,'serve','--db',db,'--port','8899'],stdout=subprocess.DEVNULL,stderr=err)
time.sleep(3)
print('poll:',p.poll())
err.close()
print(open('checks/serve-debug-err.log',encoding='utf-8',errors='replace').read()[:1500])
if p.poll() is None:
    p.terminate()
    try:p.wait(timeout=5)
    except Exception:p.kill()
