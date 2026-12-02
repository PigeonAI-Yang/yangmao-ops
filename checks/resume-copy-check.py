import subprocess, sqlite3, urllib.request, urllib.error, json, time, os, shutil

EXE=r'target/article-readonly-resume-20261201/build/release/yangmao-ops.exe'
SRC=r'checks/copy-409-fresh.sqlite3'
TOKEN=os.environ['YANGMAO_TEST_PAIRING_TOKEN']
OP8='67a5838b6ea9f428d72b6d97b04e3ed821b42d5b0e62cf6b'
PORT=8899
results=[]
def ck(n,c,x=''):results.append((n,bool(c),x))

db=r'checks/copy-resume-run.sqlite3'
for suffix in ['','-wal','-shm']:
    if os.path.exists(db+suffix): os.remove(db+suffix)
shutil.copy2(SRC,db)

proc=subprocess.Popen([EXE,'serve','--db',db,'--port',str(PORT)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
try:
    for _ in range(80):
        try:
            urllib.request.urlopen(f'http://127.0.0.1:{PORT}/api/days/2026-11-28',timeout=1); break
        except Exception: time.sleep(0.25)

    def call(payload):
        req=urllib.request.Request(f'http://127.0.0.1:{PORT}/api/article-transport',
            data=json.dumps(payload).encode(),
            headers={'Content-Type':'application/json','Origin':f'http://127.0.0.1:{PORT}','Host':f'127.0.0.1:{PORT}','X-YM-Extension-Pairing':TOKEN})
        try:
            with urllib.request.urlopen(req,timeout=10) as r:
                return {'status':r.status,'json':json.loads(r.read().decode(errors='replace'))}
        except urllib.error.HTTPError as e:
            return {'status':e.code,'body':e.read().decode(errors='replace')[:300]}

    nxt={'action':'next','engine':'chrome','version':'0.3.66','capability':'article-transport-v1','legacy_readback':True,'attempt_echo':True,'pending_reconcile':True,'crop_attribution':True}

    # A) next should now offer private_preview attempt 3 for #8
    r=call(nxt)
    job=r.get('json',{}).get('job') or {}
    ck('A1 next offers private_preview',job.get('action')=='private_preview',json.dumps({k:job.get(k) for k in ['action','task','attempt','day','actor']}))
    ck('A2 attempt is 3',job.get('attempt')==3,str(job.get('attempt')))
    ck('A3 task 8 day/actor bound',job.get('task')==8 and job.get('day')=='2026-11-28' and job.get('actor')=='统筹',json.dumps({'task':job.get('task'),'day':job.get('day'),'actor':job.get('actor')}))

    # B) correct-shape readback on the fresh in-flight offer must succeed (200) and write preview receipt
    con=sqlite3.connect('file:'+db+'?mode=ro',uri=True)
    exp=json.loads(con.execute("SELECT expected FROM article_workbench_receipts WHERE task=8").fetchone()[0])
    lay=json.loads(con.execute("SELECT layout FROM article_workbench_receipts WHERE task=8").fetchone()[0])
    con.close()
    mat=exp['material']
    obs={'url':'https://x.com/compose/articles/edit/2126728992799731712/preview',
     'draft_id':'2126728992799731712','account':'@ymtuanlive',
     'observed_at':time.strftime('%Y-%m-%dT%H:%M:%S.000Z',time.gmtime()),
     'title':mat['title'],'blocks':mat['blocks'],
     'cover':{'id':lay['cover_id'],'loaded':True,'source_sha':mat['cover']['id']},'images':[]}
    cmd={'action':'command','day':'2026-11-28','task':8,'actor':'统筹','run_action':'private_preview','command':{
        'step':'readback','operation':OP8,'phase':'private_preview','observed':obs}}
    r2=call(cmd)
    ck('B1 correct-shape readback accepted',r2.get('status')==200,str(r2.get('status'))+' '+r2.get('body','')[:120])
    con=sqlite3.connect('file:'+db+'?mode=ro',uri=True)
    prev=con.execute("SELECT preview FROM article_workbench_receipts WHERE task=8").fetchone()[0]
    ck('B2 preview receipt written',prev is not None,'present' if prev else 'missing')
    if prev:
        pv=json.loads(prev)
        ck('B3 receipt cover id',pv.get('cover_id')==lay['cover_id'],str(pv.get('cover_id')))
    con.close()

    # C) report for attempt 3 settles; after preview receipt the chain should next offer reopen_draft attempt 1
    rep={'action':'report','operation':OP8,'run_action':'private_preview','task':8,'attempt':3,
         'result':{'status':'private_preview_observed'}}
    r3=call(rep)
    ck('C1 report accepted',r3.get('status')==200,str(r3.get('status'))+r3.get('body','')[:150])
    r4=call(nxt)
    job2=r4.get('json',{}).get('job') or {}
    ck('C2 chain advances to reopen_draft',job2.get('action')=='reopen_draft',json.dumps({k:(job2 or {}).get(k) for k in ['action','task','attempt']}))
    ck('C3 reopen attempt 1',job2.get('attempt')==1,str(job2.get('attempt')))

    # D) disqualifier check: fabricate text_not_equal shape on a separate scratch operation is not possible (operation_belongs),
    # so instead verify the one-shot semantics of other actions: layout in copy already has 4 runs incl success;
    # confirm no further layout offer appears even though preview/reopen chain exists
    # (covered implicitly by C2 ordering priority; assert job is not layout)
    ck('D1 layout not re-offered',job2.get('action')!='layout',str(job2.get('action')))
finally:
    proc.terminate()
    try:proc.wait(timeout=5)
    except Exception:proc.kill()

for n,c,x in results:print(('PASS' if c else 'FAIL'),n,x)
print('TOTAL',sum(1 for _,c,_ in results if c),'/',len(results))
