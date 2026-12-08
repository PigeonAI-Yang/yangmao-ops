import subprocess, sqlite3, urllib.request, urllib.error, json, time, os, shutil

EXE=r'target/article-merge-preview-20261201/build/release/yangmao-ops.exe'
SRC=r'checks/copy-409-fresh.sqlite3'
TOKEN=os.environ['YANGMAO_TEST_PAIRING_TOKEN']
OP8='67a5838b6ea9f428d72b6d97b04e3ed821b42d5b0e62cf6b'
PORT=8899

def fresh_db():
    db=r'checks/copy-409-variant.sqlite3'
    for suffix in ['','-wal','-shm']:
        if os.path.exists(db+suffix): os.remove(db+suffix)
    shutil.copy2(SRC,db)
    rw=sqlite3.connect(db)
    rw.execute("UPDATE article_transport_runs SET finished_at=NULL,result=NULL WHERE operation=? AND action='private_preview' AND attempt=2",(OP8,))
    rw.commit(); rw.close()
    return db

def start(db):
    p=subprocess.Popen([EXE,'serve','--db',db,'--port',str(PORT)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    for _ in range(80):
        try:
            urllib.request.urlopen(f'http://127.0.0.1:{PORT}/api/days/2026-11-28',timeout=1); return p
        except Exception: time.sleep(0.25)
    raise RuntimeError('no start')

def stop(p):
    p.terminate()
    try:p.wait(timeout=5)
    except Exception:p.kill()

def call(payload):
    req=urllib.request.Request(f'http://127.0.0.1:{PORT}/api/article-transport',
        data=json.dumps(payload).encode(),
        headers={'Content-Type':'application/json','Origin':f'http://127.0.0.1:{PORT}','Host':f'127.0.0.1:{PORT}','X-YM-Extension-Pairing':TOKEN})
    try:
        with urllib.request.urlopen(req,timeout=10) as r:
            return {'status':r.status,'body':r.read().decode(errors='replace')[:600]}
    except urllib.error.HTTPError as e:
        return {'status':e.code,'body':e.read().decode(errors='replace')[:600]}

# load production material once
con=sqlite3.connect('file:'+SRC+'?mode=ro',uri=True)
exp=json.loads(con.execute("SELECT expected FROM article_workbench_receipts WHERE task=8").fetchone()[0])
lay=json.loads(con.execute("SELECT layout FROM article_workbench_receipts WHERE task=8").fetchone()[0])
con.close()
mat=exp['material']
editor_url='https://x.com/compose/articles/edit/2126728992799731712'

def base_obs():
    return {
     'url':editor_url+'/preview',
     'draft_id':'2126728992799731712',
     'account':'@ymtuanlive',
     'observed_at':time.strftime('%Y-%m-%dT%H:%M:%S.000Z',time.gmtime()),
     'title':mat['title'],
     'blocks':mat['blocks'],
     'cover':{'id':lay['cover_id'],'loaded':True,'source_sha':mat['cover']['id']},
     'images':[],
    }

def variant_cmd(obs):
    return {'action':'command','day':'2026-11-28','task':8,'actor':'统筹','run_action':'private_preview','command':{
        'step':'readback','operation':OP8,'phase':'private_preview','observed':obs}}

variants=[]
# v1 correct-shape control
variants.append(('control-correct', base_obs()))
# v2 cover null
o=base_obs();o['cover']=None;variants.append(('cover-null',o))
# v3 cover wrong id
o=base_obs();o['cover']={'id':'WRONGID123','loaded':True,'source_sha':mat['cover']['id']};variants.append(('cover-wrong-id',o))
# v4 cover missing source_sha (serde?)
o=base_obs();o['cover']={'id':lay['cover_id'],'loaded':True};variants.append(('cover-no-sourcesha',o))
# v5 missing observed_at (serde)
o=base_obs();del o['observed_at'];variants.append(('no-observed-at',o))
# v6 editor url instead of preview url
o=base_obs();o['url']=editor_url;variants.append(('editor-url',o))
# v7 blocks empty
o=base_obs();o['blocks']=[];variants.append(('blocks-empty',o))
# v8 extra unknown field in observed (deny_unknown?)
o=base_obs();o['extra_unknown']=1;variants.append(('extra-field',o))
# v9 title null
o=base_obs();o['title']=None;variants.append(('title-null',o))

results=[]
for name,obs in variants:
    db=fresh_db()
    p=start(db)
    try:
        r=call(variant_cmd(obs))
    finally:
        stop(p)
    results.append((name,r['status'],r['body'][:300]))
    print(('---',name,r['status']))
    print(r['body'][:300])

print()
print('SUMMARY')
for n,s,b in results: print(n,s,b[:120].replace(chr(10),' '))
