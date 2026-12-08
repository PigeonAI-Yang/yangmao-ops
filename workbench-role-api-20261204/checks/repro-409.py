import subprocess, sqlite3, urllib.request, urllib.error, json, time, os, shutil, sys

EXE=r'target/article-merge-preview-20261201/build/release/yangmao-ops.exe'
# fresh backup copy of production db
SRC=r'checks/copy-409-fresh.sqlite3'
for suffix in ['','-wal','-shm']:
    if os.path.exists(SRC+suffix): os.remove(SRC+suffix)
src=sqlite3.connect('file:state/ops.sqlite3?mode=ro',uri=True)
out=sqlite3.connect(SRC)
src.backup(out); out.close(); src.close()
DB=r'checks/copy-409-run.sqlite3'
for suffix in ['','-wal','-shm']:
    if os.path.exists(DB+suffix): os.remove(DB+suffix)
shutil.copy2(SRC,DB)
# reset private_preview attempt2 to in-flight so require_offer finds the in-flight row
rw=sqlite3.connect(DB)
rw.execute("UPDATE article_transport_runs SET finished_at=NULL,result=NULL WHERE operation='67a5838b6ea9f428d72b6d97b04e3ed821b42d5b0e62cf6b' AND action='private_preview' AND attempt=2")
rw.commit()
n=rw.execute("SELECT COUNT(*) FROM article_transport_runs WHERE operation='67a5838b6ea9f428d72b6d97b04e3ed821b42d5b0e62cf6b' AND action='private_preview' AND attempt=2 AND finished_at IS NULL").fetchone()[0]
print('in-flight reset rows:',n)
rw.close()

PORT=8899
proc=subprocess.Popen([EXE,'serve','--db',DB,'--port',str(PORT)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
TOKEN=os.environ['YANGMAO_TEST_PAIRING_TOKEN']
OP8='67a5838b6ea9f428d72b6d97b04e3ed821b42d5b0e62cf6b'

def call(payload,raw=False):
    req=urllib.request.Request(f'http://127.0.0.1:{PORT}/api/article-transport',
        data=json.dumps(payload).encode(),
        headers={'Content-Type':'application/json','Origin':f'http://127.0.0.1:{PORT}','Host':f'127.0.0.1:{PORT}','X-YM-Extension-Pairing':TOKEN})
    try:
        with urllib.request.urlopen(req,timeout=10) as r:
            body=r.read().decode(errors='replace')
            return {'status':r.status,'json':json.loads(body),'body':body[:400]}
    except urllib.error.HTTPError as e:
        return {'status':e.code,'body':e.read().decode(errors='replace')[:400]}

for _ in range(60):
    try:
        urllib.request.urlopen(f'http://127.0.0.1:{PORT}/api/health',timeout=1)
        break
    except Exception: time.sleep(0.25)

results=[]
def ck(n,c,x=''):results.append((n,c,x))

# 1. derive state: does anything get offered now?
r=call({'action':'next','engine':'chrome','version':'0.3.66','capability':'article-transport-v1','legacy_readback':True,'attempt_echo':True,'pending_reconcile':True,'crop_attribution':True})
job=r.get('json',{}).get('job')
ck('1 next state recorded',True,json.dumps({'job':{k:(job or {}).get(k) for k in ['action','task','attempt']} if job else None,'status':r.get('status')}))

# prepare correct-shape observed payload from production material
con=sqlite3.connect('file:'+DB+'?mode=ro',uri=True)
exp=json.loads(con.execute("SELECT expected FROM article_workbench_receipts WHERE task=8").fetchone()[0])
lay=json.loads(con.execute("SELECT layout FROM article_workbench_receipts WHERE task=8").fetchone()[0])
con.close()
mat=exp['material']
editor_url='https://x.com/compose/articles/edit/2126728992799731712'
obs={
 'url':editor_url+'/preview',
 'draft_id':'2126728992799731712',
 'account':'@ymtuanlive',
 'observed_at':time.strftime('%Y-%m-%dT%H:%M:%S.000Z',time.gmtime()),
 'title':mat['title'],
 'blocks':mat['blocks'],
 'cover':{'id':lay['cover_id'],'loaded':True,'source_sha':mat['cover']['id']},
 'images':[],
}
cmd={'action':'command','day':'2026-11-28','task':8,'actor':'统筹','run_action':'private_preview','command':{
    'step':'readback','operation':OP8,'phase':'private_preview','observed':obs}}
r2=call(cmd)
ck('2 correct-shape readback',r2.get('status'),json.dumps(r2)[:300])

# 3 variant: cover null (preview cover not rendered as plain pbs img)
obs2=dict(obs);obs2['cover']=None
cmd2=json.loads(json.dumps(cmd));cmd2['command']['observed']=obs2
r3=call(cmd2)
ck('3 cover-null variant',r3.get('status'),json.dumps(r3)[:300])

# 4 variant: cover wrong id
obs3=dict(obs);obs3['cover']={'id':'WRONGID123','loaded':True,'source_sha':mat['cover']['id']}
cmd3=json.loads(json.dumps(cmd));cmd3['command']['observed']=obs3
r4=call(cmd3)
ck('4 cover-wrong-id variant',r4.get('status'),json.dumps(r4)[:300])

# 5 variant: wrong actor
cmd4=json.loads(json.dumps(cmd));cmd4['actor']='someoneelse'
r5=call(cmd4)
ck('5 wrong actor variant',r5.get('status'),json.dumps(r5)[:300])

proc.terminate()
try:proc.wait(timeout=5)
except Exception:proc.kill()

for n,c,x in results:print(('PASS' if c else 'FAIL'),n,x)
