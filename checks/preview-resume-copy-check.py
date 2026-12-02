# Preview-resume copy verification: candidate exe against a fresh backup copy of the
# production db. Drives the real /api/article-transport next/report endpoints for the
# actual #8 operation and proves the bounded read-only preview resume contract.
import subprocess, sqlite3, urllib.request, urllib.error, json, time, os, sys, shutil

EXE=r'target/article-preview-resume-20261201/target/release/yangmao-ops.exe'
DBSRC=r'checks/copy-preview-resume.sqlite3'
DB=r'checks/copy-preview-run.sqlite3'
if os.path.exists(DB): os.remove(DB)
for suffix in ['-wal','-shm']:
    if os.path.exists(DB+suffix): os.remove(DB+suffix)
shutil.copy2(DBSRC,DB)
PORT=8898
proc=subprocess.Popen([EXE,'serve','--db',DB,'--port',str(PORT)],
    stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
TOKEN=os.environ['YANGMAO_TEST_PAIRING_TOKEN']
OP8='67a5838b6ea9f428d72b6d97b04e3ed821b42d5b0e62cf6b'

def call(payload):
    req=urllib.request.Request(f'http://127.0.0.1:{PORT}/api/article-transport',
        data=json.dumps(payload).encode(),
        headers={'Content-Type':'application/json','Origin':f'http://127.0.0.1:{PORT}','Host':f'127.0.0.1:{PORT}','X-YM-Extension-Pairing':TOKEN})
    try:
        with urllib.request.urlopen(req,timeout=10) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        return {'http_error':e.code,'body':e.read().decode(errors="replace")[:300]}

def dbq(sql,args=()):
    con=sqlite3.connect('file:'+DB+'?mode=ro',uri=True)
    rows=con.execute(sql,args).fetchall()
    con.close()
    return rows

results=[]
def ck(name,cond,extra=''):
    results.append((name,cond,extra))

def nextcall(**caps):
    base={'action':'next','engine':'chrome','version':'0.3.64','capability':'article-transport-v1',
        'legacy_readback':True,'attempt_echo':True,'pending_reconcile':True,'crop_attribution':True}
    base.update(caps)
    return call(base)

def drain_until_preview(maxn=6):
    """Report any legacy/other job as irrelevant failure so derive moves on; return the
    first private_preview job for #8 if offered."""
    seen=[]
    for _ in range(maxn):
        r=nextcall()
        job=r.get('job')
        if not job: return None,seen,'no-job'
        seen.append((job.get('action'),job.get('task'),job.get('attempt')))
        if job.get('action')=='private_preview' and job.get('task')==8:
            return job,seen,None
        # settle this offered job as a non-terminal failure so derive can move on
        rep=call({'action':'report','operation':job.get('operation'),'run_action':job.get('action'),
            'task':job.get('task'),'attempt':job.get('attempt'),
            'result':{'status':'not_completed','reason':'article_readback_unconfirmed'}})
        if rep.get('ok') is not True:
            return None,seen,'drain report rejected: '+json.dumps(rep)[:160]
    return None,seen,'exceeded drain budget'

try:
    for _ in range(60):
        try:
            urllib.request.urlopen(f'http://127.0.0.1:{PORT}/api/health',timeout=1)
            break
        except Exception:
            time.sleep(0.25)

    # A. client WITHOUT attempt_echo must not get the second preview offer
    job,seen,err=drain_until_preview()
    # drain with echo first to learn shape of queue; but for the no-echo test we need a fresh copy
    print('initial queue shape:',seen,err or '')
    ck('A0 preview job actually offered first (echo client)',job is not None and job.get('attempt')==2,
        json.dumps({'job':{k:(job or {}).get(k) for k in ['task','action','attempt','operation']},'seen':seen,'err':err}))
    if job:
        ck('A1 second preview carries attempt 2',job.get('attempt')==2,str(job.get('attempt')))
        ck('A2 operation is #8 op',job.get('operation')==OP8,str(job.get('operation'))[:16])
        ck('A3 day/actor populated',bool(job.get('day')) and bool(job.get('actor')),json.dumps({'day':job.get('day'),'actor':job.get('actor')}))
        ck('A4 packet carries material/fingerprint',bool(job.get('packet',{}).get('material')) and bool(job.get('packet',{}).get('fingerprint')))
    # The offer inserted attempt-2 row inflight: another next must NOT offer attempt 3
    r2=nextcall()
    j2=r2.get('job')
    ck('B1 inflight attempt-2 blocks further preview offers',not (j2 and j2.get('action')=='private_preview' and j2.get('task')==8),
        json.dumps({k:(j2 or {}).get(k) for k in ['action','task','attempt']}))
    # Report attempt-2 failure (retryable shape)
    if job:
        rep=call({'action':'report','operation':OP8,'run_action':'private_preview','task':8,'attempt':2,
            'result':{'status':'not_completed','reason':'article_title_unconfirmed'}})
        ck('C0 attempt-2 failure receipt accepted',rep.get('ok')==True,json.dumps(rep)[:160])
    # total=2 reached: no third attempt
    seen2=[]
    third=None
    for _ in range(6):
        r3=nextcall()
        j3=r3.get('job')
        if not j3: break
        seen2.append((j3.get('action'),j3.get('task'),j3.get('attempt')))
        if j3.get('action')=='private_preview' and j3.get('task')==8:
            third=j3; break
        rep=call({'action':'report','operation':j3.get('operation'),'run_action':j3.get('action'),
            'task':j3.get('task'),'attempt':j3.get('attempt'),
            'result':{'status':'not_completed','reason':'article_readback_unconfirmed'}})
        if rep.get('ok') is not True: break
    ck('C1 no third preview attempt after two failures',third is None,json.dumps({'seen':seen2,'third':bool(third)}))
    # D. terminal reason blocks resume: rewrite attempt-2 result to terminal in the copy db directly
    con=sqlite3.connect(DB)
    con.execute("UPDATE article_transport_runs SET result=? WHERE operation=? AND action='private_preview' AND attempt=2",
        (json.dumps({'status':'not_completed','reason':'article_text_not_equal'}),OP8))
    con.commit(); con.close()
    seen3=[]; term=None
    for _ in range(6):
        r4=nextcall()
        j4=r4.get('job')
        if not j4: break
        seen3.append((j4.get('action'),j4.get('task'),j4.get('attempt')))
        if j4.get('action')=='private_preview' and j4.get('task')==8:
            term=j4; break
        rep=call({'action':'report','operation':j4.get('operation'),'run_action':j4.get('action'),
            'task':j4.get('task'),'attempt':j4.get('attempt'),
            'result':{'status':'not_completed','reason':'article_readback_unconfirmed'}})
        if rep.get('ok') is not True: break
    ck('D1 terminal article_text_not_equal blocks resume',term is None,json.dumps({'seen':seen3,'term':bool(term)}))
    # E. old receipt rows preserved untouched
    rows=dbq("SELECT attempt,finished_at IS NOT NULL,substr(coalesce(result,''),1,60) FROM article_transport_runs WHERE operation=? AND action='private_preview' ORDER BY attempt",(OP8,))
    ck('E1 original attempt-1 receipt preserved verbatim',len(rows)>=1 and rows[0][0]==1 and rows[0][1]==1 and 'article_title_unconfirmed' in rows[0][2],json.dumps(rows))
    # F. client without attempt_echo: even with retryable shape must NOT get the resume
    con=sqlite3.connect(DB)
    con.execute("UPDATE article_transport_runs SET result=? WHERE operation=? AND action='private_preview' AND attempt=2",
        (json.dumps({'status':'not_completed','reason':'article_title_unconfirmed'}),OP8))
    con.commit(); con.close()
    # clear attempt-2 rows entirely to simulate first-failure-only state? No: keep history honest.
    # Instead test no-echo on the CURRENT state (total=2 retryable) — already blocked by total>=2.
    # For the no-echo proof use a dedicated synthetic operation mirroring attempt1-only state:
    con=sqlite3.connect(DB)
    # duplicate the #8 ledger rows under a synthetic operation belonging to task 8 is impossible
    # (operation_belongs ties to receipts). Instead: delete attempt-2 rows, then verify no-echo
    # gets nothing while echo client does — deletion is fine on the copy because we re-copy per run.
    con.execute("DELETE FROM article_transport_runs WHERE operation=? AND action='private_preview' AND attempt=2",(OP8,))
    con.commit()
    noecho=None; seen4=[]
    for _ in range(6):
        base={'action':'next','engine':'chrome','version':'0.3.61','capability':'article-transport-v1',
            'legacy_readback':True}
        r5=call(base)
        j5=r5.get('job')
        if not j5: break
        seen4.append((j5.get('action'),j5.get('task'),j5.get('attempt')))
        if j5.get('action')=='private_preview' and j5.get('task')==8:
            noecho=j5; break
        # without attempt echo we cannot settle rows with attempt; rows created by these offers
        # carry attempt=1 duplicates? settle via direct db instead
        con.execute("UPDATE article_transport_runs SET finished_at=?,result=? WHERE operation=? AND action=? AND finished_at IS NULL",
            ('2026-12-01T00:00:00Z',json.dumps({'status':'not_completed','reason':'article_readback_unconfirmed'}),j5.get('operation'),j5.get('action')))
        con.commit()
    ck('F1 client without attempt_echo gets no preview resume',noecho is None,json.dumps({'seen':seen4,'noecho':bool(noecho)}))
    # echo client on same state DOES get it (proves the state itself is resumable)
    job2,seen5,err5=drain_until_preview()
    ck('F2 echo client gets resume on identical state',job2 is not None and job2.get('attempt')==2,
        json.dumps({'seen':seen5,'err':err5 or ''}))
    con.close()
finally:
    proc.terminate()
    try: proc.wait(timeout=5)
    except Exception: proc.kill()

fails=[n for n,c,_ in results if not c]
for n,c,x in results:
    print(('PASS' if c else 'FAIL'),n,'' if c else x)
print(len(results)-len(fails),'passed,',len(fails),'failed')
sys.exit(1 if fails else 0)
