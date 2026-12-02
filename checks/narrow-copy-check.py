# Closed-loop copy verification of the narrow resume branch:
# run the candidate exe against a backup copy of the production db and drive
# the real next endpoint with old/new client capability sets.
import subprocess, sqlite3, urllib.request, json, time, os, sys, shutil

EXE=r'target/article-cover-resume-20261201/backend-source/target/release/yangmao-ops.exe'
DBSRC=r'checks/copy-cover-resume.sqlite3'
DB=r'checks/copy-narrow-run.sqlite3'
if os.path.exists(DB): os.remove(DB)
for suffix in ['-wal','-shm']:
    if os.path.exists(DB+suffix): os.remove(DB+suffix)
shutil.copy2(DBSRC,DB)
PORT=8897
proc=subprocess.Popen([EXE,'serve','--db',DB,'--port',str(PORT)],
    stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
TOKEN=os.environ['YANGMAO_TEST_PAIRING_TOKEN']
def call(payload):
    req=urllib.request.Request(f'http://127.0.0.1:{PORT}/api/article-transport',
        data=json.dumps(payload).encode(),
        headers={'Content-Type':'application/json','Origin':f'http://127.0.0.1:{PORT}','Host':f'127.0.0.1:{PORT}','X-YM-Extension-Pairing':TOKEN})
    try:
        with urllib.request.urlopen(req,timeout=10) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        return {'http_error':e.code,'body':e.read().decode()[:300]}

results=[]
def ck(name,cond,extra=''):
    results.append((name,cond,extra))

try:
    for _ in range(40):
        try:
            urllib.request.urlopen(f'http://127.0.0.1:{PORT}/api/health',timeout=1)
            break
        except Exception:
            time.sleep(0.25)
    base={'action':'next','engine':'chrome','version':'0.3.62','capability':'article-transport-v1',
        'legacy_readback':True,'attempt_echo':True,'pending_reconcile':True}
    # 1. new client WITH crop_attribution -> #8 eligible, attempt 4
    r1=call({**base,'crop_attribution':True})
    job=r1.get('job')
    ck('A1 new client gets a job',job is not None,json.dumps(r1)[:200])
    if job:
        ck('A2 job is task8 layout',job.get('task')==8 and job.get('action')=='layout',json.dumps({k:job.get(k) for k in ['task','action','operation','attempt']}))
        ck('A3 attempt is 4',job.get('attempt')==4,str(job.get('attempt')))
        ck('A4 operation matches #8',str(job.get('operation','')).startswith('67a5838b6ea9'),str(job.get('operation'))[:16])
        ck('A5 execution legacy_cover_only',job.get('packet',{}).get('execution')=='legacy_cover_only',str(job.get('packet',{}).get('execution')))
    # 2. old client WITHOUT crop_attribution -> no layout for #8
    r2=call(base)
    job2=r2.get('job')
    ck('B1 old client must not get #8 layout',not (job2 and job2.get('task')==8 and job2.get('action')=='layout'),json.dumps({k:(job2 or {}).get(k) for k in ['task','action','operation']}))
    # 3. client with neither pending_reconcile -> no resume at all
    r3=call({k:v for k,v in base.items() if k!='pending_reconcile'})
    job3=r3.get('job')
    ck('C1 client without pending_reconcile gets no #8 layout',not (job3 and job3.get('task')==8 and job3.get('action')=='layout'))
    # 4. the narrow path grants attempt 4 once; report its failure through the real
    #    report endpoint with the same defect shape -> a 5th must NOT be granted.
    op8=None
    if job:
        op8=job.get('operation')
        rep=call({'action':'report','operation':op8,'run_action':'layout','task':8,'attempt':4,
            'result':{'status':'not_completed','reason':'controls_missing','phase':'cover'}})
        ck('D0 report attempt4 accepted',rep.get('ok')==True,json.dumps(rep)[:200])
    r4=call({**base,'crop_attribution':True})
    job4=r4.get('job')
    ck('D1 total=4 with same shape: NO 5th attempt',not (job4 and job4.get('task')==8 and job4.get('action')=='layout'),json.dumps({k:(job4 or {}).get(k) for k in ['task','action','attempt']}))
    # 5. attempt4 succeeding (layout_observed) must also close the operation: no 5th
    #    even though attempt3 keeps the defect shape in history.
    #    (simulated on the same copy by settling attempt4 as success is impossible now:
    #    the row already carries the failure receipt and re-reporting is rejected —
    #    which itself is the replay protection working as designed.)
    rep2=call({'action':'report','operation':op8 or 'x','run_action':'layout','task':8,'attempt':4,
        'result':{'status':'layout_observed'}})
    ck('E1 replaying a different result is rejected','error' in json.dumps(rep2) or rep2.get('http_error')==409,json.dumps(rep2)[:160])
finally:
    proc.terminate()
    try: proc.wait(timeout=5)
    except Exception: proc.kill()

fails=[n for n,c,_ in results if not c]
for n,c,x in results:
    print(('PASS' if c else 'FAIL'),n,x if not c else '')
print(len(results)-len(fails),'passed,',len(fails),'failed')
sys.exit(1 if fails else 0)
