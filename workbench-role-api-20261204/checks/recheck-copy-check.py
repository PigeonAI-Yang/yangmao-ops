import subprocess, sqlite3, urllib.request, urllib.error, json, time, os, shutil

EXE=r'target/article-readonly-resume-20261201/build/release/yangmao-ops.exe'
SRC=r'checks/copy-409-fresh.sqlite3'
TOKEN=os.environ['YANGMAO_TEST_PAIRING_TOKEN']
OP8='67a5838b6ea9f428d72b6d97b04e3ed821b42d5b0e62cf6b'
PORT=8899
results=[]
def ck(n,c,x=''):results.append((n,bool(c),x))

db=r'checks/copy-recheck-run.sqlite3'
for suffix in ['','-wal','-shm']:
    if os.path.exists(db+suffix): os.remove(db+suffix)
shutil.copy2(SRC,db)

proc=subprocess.Popen([EXE,'serve','--db',db,'--port',str(PORT)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
try:
    for _ in range(80):
        try:
            urllib.request.urlopen(f'http://127.0.0.1:{PORT}/api/days/2026-11-28',timeout=1); break
        except Exception: time.sleep(0.25)

    def call_ep(path,payload=None,method='POST'):
        data=json.dumps(payload).encode() if payload is not None else None
        req=urllib.request.Request(f'http://127.0.0.1:{PORT}{path}',data=data,
            headers={'Content-Type':'application/json','Origin':f'http://127.0.0.1:{PORT}','Host':f'127.0.0.1:{PORT}','X-YM-Extension-Pairing':TOKEN},method=method)
        try:
            with urllib.request.urlopen(req,timeout=10) as r:
                return {'status':r.status,'json':json.loads(r.read().decode(errors='replace'))}
        except urllib.error.HTTPError as e:
            return {'status':e.code,'body':e.read().decode(errors='replace')[:300]}

    nxt={'action':'next','engine':'chrome','version':'0.3.66','capability':'article-transport-v1','legacy_readback':True,'attempt_echo':True,'pending_reconcile':True,'crop_attribution':True}

    # A) auto budget exhausted: next gives no preview offer
    r=call_ep('/api/article-transport',nxt)
    job=r.get('json',{}).get('job')
    ck('A1 no auto preview offer after cap',not (job and job.get('action')=='private_preview'),json.dumps({'action':(job or {}).get('action')}))

    # B) operator plans readonly recheck via workbench endpoint
    plan={'action':'article_workbench','actor':'统筹','command':{'step':'plan_readonly_recheck','revision':2,'fingerprint':'0c260294ab86c7bc0a497400c3f9','phase':'private_preview'}}
    r=call_ep('/api/days/2026-11-28/role-work/8/browser/draft',plan)
    ck('B1 plan wrong fingerprint rejected',r.get('status') in (400,409),str(r.get('status'))+' '+r.get('body','')[:100])

    # fetch real fingerprint from receipts
    con=sqlite3.connect('file:'+db+'?mode=ro',uri=True)
    exp=json.loads(con.execute("SELECT expected FROM article_workbench_receipts WHERE task=8").fetchone()[0])
    real_fp=exp['fingerprint']
    real_rev=exp['revision']
    con.close()
    plan['command']['fingerprint']=real_fp
    plan['command']['revision']=real_rev
    r=call_ep('/api/days/2026-11-28/role-work/8/browser/draft',plan)
    ck('B2 plan readonly recheck accepted',r.get('status')==200,str(r.get('status'))+' '+r.get('body','')[:150])

    # C) next now offers the manual recheck at correct attempt number
    r=call_ep('/api/article-transport',nxt)
    job=r.get('json',{}).get('job') or {}
    ck('C1 manual preview offer',job.get('action')=='private_preview',json.dumps({k:job.get(k) for k in ['action','task','attempt','manual_recheck']}))
    ck('C2 attempt 3 manual flagged',job.get('attempt')==3 and job.get('manual_recheck')==True,str(job.get('attempt'))+' manual='+str(job.get('manual_recheck')))

    # D) readback accepted and grant closed
    con=sqlite3.connect('file:'+db+'?mode=ro',uri=True)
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
    r=call_ep('/api/article-transport',cmd)
    ck('D1 readback accepted',r.get('status')==200,str(r.get('status')))
    con=sqlite3.connect('file:'+db+'?mode=ro',uri=True)
    grant=con.execute("SELECT result FROM article_readonly_rechecks WHERE operation=? AND action='private_preview'",(OP8,)).fetchone()
    ck('D2 grant closed after accepted readback',grant and grant[0] is not None,str(grant))
    prev=con.execute("SELECT preview FROM article_workbench_receipts WHERE task=8").fetchone()[0]
    ck('D3 preview receipt present',prev is not None,'present' if prev else 'missing')
    con.close()

    # E) report + chain advances to reopen_draft automatically
    rep={'action':'report','operation':OP8,'run_action':'private_preview','task':8,'attempt':3,
         'result':{'status':'private_preview_observed'}}
    r=call_ep('/api/article-transport',rep)
    ck('E1 report accepted',r.get('status')==200,str(r.get('status')))
    r=call_ep('/api/article-transport',nxt)
    job2=r.get('json',{}).get('job') or {}
    ck('E2 chain advances to reopen_draft',job2.get('action')=='reopen_draft',json.dumps({k:(job2 or {}).get(k) for k in ['action','attempt']}))

    # F) manual grant path for reopen_draft: settle the in-flight auto attempt first
    # (concurrency gate proof: while attempt1 is in-flight, no second offer of any kind)
    r=call_ep('/api/article-transport',nxt)
    jobX=r.get('json',{}).get('job')
    ck('F1 no concurrent offer while reopen attempt1 in-flight',jobX is None or jobX.get('action')!='reopen_draft' or jobX.get('attempt')==1,
        json.dumps(jobX and {k:jobX.get(k) for k in ['action','attempt']}))
    rep2={'action':'report','operation':OP8,'run_action':'reopen_draft','task':8,'attempt':1,
         'result':{'status':'not_completed','reason':'article_media_readback_unconfirmed'}}
    r=call_ep('/api/article-transport',rep2)
    ck('F2 reopen attempt1 report accepted',r.get('status')==200,str(r.get('status')))
    r=call_ep('/api/article-transport',nxt)
    job3=r.get('json',{}).get('job') or {}
    ck('F3 auto resume within cap offers attempt2',job3.get('action')=='reopen_draft' and job3.get('attempt')==2,
        json.dumps({k:(job3 or {}).get(k) for k in ['action','attempt','manual_recheck']}))
    rep3={'action':'report','operation':OP8,'run_action':'reopen_draft','task':8,'attempt':2,
         'result':{'status':'not_completed','reason':'article_workbench_refused_409:原稿封面缺失或身份未核齐'}}
    r=call_ep('/api/article-transport',rep3)
    r=call_ep('/api/article-transport',nxt)
    job4=r.get('json',{}).get('job')
    ck('F4 cap reached: no auto third reopen offer',not (job4 and job4.get('action')=='reopen_draft'),
        json.dumps(job4 and {k:job4.get(k) for k in ['action','attempt']}))
    # manual grant rescues the exhausted chain
    plan2={'action':'article_workbench','actor':'统筹','command':{'step':'plan_readonly_recheck','revision':real_rev,'fingerprint':real_fp,'phase':'reopen_draft'}}
    r=call_ep('/api/days/2026-11-28/role-work/8/browser/draft',plan2)
    ck('F5 manual reopen recheck plan accepted',r.get('status')==200,str(r.get('status'))+' '+r.get('body','')[:120])
    r=call_ep('/api/article-transport',nxt)
    job5=r.get('json',{}).get('job') or {}
    ck('F6 manual reopen offer at attempt3',job5.get('action')=='reopen_draft' and job5.get('attempt')==3 and job5.get('manual_recheck')==True,
        json.dumps({k:(job5 or {}).get(k) for k in ['action','attempt','manual_recheck']}))
    # deterministic disqualifier check: wrong-account failure is not retryable
    # settle manual attempt3 with retryable shape, then verify a fresh manual grant can rescue once more
    rep4={'action':'report','operation':OP8,'run_action':'reopen_draft','task':8,'attempt':3,
         'result':{'status':'not_completed','reason':'article_media_readback_unconfirmed'}}
    r=call_ep('/api/article-transport',rep4)
    ck('F7 manual attempt report accepted',r.get('status')==200,str(r.get('status')))
    r=call_ep('/api/article-transport',nxt)
    job5b=r.get('json',{}).get('job')
    ck('F8 cap exhausted: no auto attempt4',not (job5b and job5b.get('action')=='reopen_draft'),
        json.dumps(job5b and {k:job5b.get(k) for k in ['action','attempt']}))

    # G) wrong_account / detailed-409 as the FIRST failures still permit retryable continuation
    # only while ALL finished rows are retryable — verify the disqualifier directly:
    # fabricate history rows for reopen via report rows is intrusive; instead verify the exact
    # disqualifier path using fresh-phase evidence: a manual grant settles as wrong_account,
    # then a second manual grant must still be plannable (manual rescue is human judgment)
    # but auto continuation must never resume after wrong_account.
    plan3={'action':'article_workbench','actor':'统筹','command':{'step':'plan_readonly_recheck','revision':real_rev,'fingerprint':real_fp,'phase':'reopen_draft'}}
    r=call_ep('/api/days/2026-11-28/role-work/8/browser/draft',plan3)
    ck('G1 second manual plan accepted',r.get('status')==200,str(r.get('status')))
    r=call_ep('/api/article-transport',nxt)
    job8=r.get('json',{}).get('job') or {}
    ck('G2 manual offer attempt4',job8.get('action')=='reopen_draft' and job8.get('attempt')==4,
        json.dumps({k:(job8 or {}).get(k) for k in ['action','attempt','manual_recheck']}))
    rep5={'action':'report','operation':OP8,'run_action':'reopen_draft','task':8,'attempt':4,
         'result':{'status':'not_completed','reason':'article_workbench_refused_409:原稿封面缺失或身份未核齐'}}
    r=call_ep('/api/article-transport',rep5)
    ck('G3 detailed 409 report accepted',r.get('status')==200,str(r.get('status')))
    r=call_ep('/api/article-transport',nxt)
    job9=r.get('json',{}).get('job')
    ck('G4 detailed 409 not auto-retried',not (job9 and job9.get('action')=='reopen_draft'),
        json.dumps(job9 and {k:job9.get(k) for k in ['action','attempt']}))

    # H) wrong-phase plan rejected + derive never offers wrong-phase grant
    plan_wrong={'action':'article_workbench','actor':'统筹','command':{'step':'plan_readonly_recheck','revision':real_rev,'fingerprint':real_fp,'phase':'private_preview'}}
    r=call_ep('/api/days/2026-11-28/role-work/8/browser/draft',plan_wrong)
    ck('H1 wrong-phase plan rejected',r.get('status')==409,str(r.get('status'))+' '+r.get('body','')[:140])
    import datetime
    rw=sqlite3.connect(db)
    future=(datetime.datetime.utcnow()+datetime.timedelta(minutes=10)).strftime('%Y-%m-%dT%H:%M:%S+00:00')
    rw.execute("INSERT OR REPLACE INTO article_readonly_rechecks VALUES(?,?,?,?,?,?,?,NULL)",(OP8,'private_preview',8,'统筹','2026-11-28',
        datetime.datetime.utcnow().strftime('%Y-%m-%dT%H:%M:%S+00:00'),future))
    rw.commit();rw.close()
    r=call_ep('/api/article-transport',nxt)
    job10=r.get('json',{}).get('job')
    ck('H2 derive never offers wrong-phase manual grant',not (job10 and job10.get('action')=='private_preview'),
        json.dumps(job10 and {k:job10.get(k) for k in ['action','attempt']}))

    # I) wrong_account disqualifier proven cap-free: fabricate a private_preview history
    # whose rows are retryable in shape but end with wrong_account. Without the explicit
    # exclusion the gate would see total==retryable and auto-offer a third try.
    wa=sqlite3.connect(db)
    import datetime as _dt
    _now=_dt.datetime.utcnow().strftime('%Y-%m-%dT%H:%M:%S+00:00')
    wa.execute("DELETE FROM article_readonly_rechecks WHERE operation=? AND action=?",(OP8,'private_preview'))
    wa.execute("DELETE FROM article_transport_runs WHERE operation=? AND action=?",(OP8,'private_preview'))
    wa.execute("UPDATE article_workbench_receipts SET preview=NULL WHERE task=?",(8,))
    wa.execute("INSERT INTO article_transport_runs(operation,action,attempt,task,offered_at,finished_at,result) VALUES(?,?,?,?,?,?,?)",
        (OP8,'private_preview',1,8,_now,_now,json.dumps({'status':'not_completed','reason':'article_media_readback_unconfirmed'})))
    wa.execute("INSERT INTO article_transport_runs(operation,action,attempt,task,offered_at,finished_at,result) VALUES(?,?,?,?,?,?,?)",
        (OP8,'private_preview',2,8,_now,_now,json.dumps({'status':'not_completed','reason':'wrong_account'})))
    wa.commit();wa.close()
    r=call_ep('/api/article-transport',nxt)
    jobI=r.get('json',{}).get('job')
    ck('I1 wrong_account never auto-resumed',not (jobI and jobI.get('action')=='private_preview'),
        json.dumps(jobI and {k:jobI.get(k) for k in ['action','attempt','manual_recheck']}))
    # manual rescue still available: the operator judges, the machine does not loop
    planI={'action':'article_workbench','actor':'统筹','command':{'step':'plan_readonly_recheck','revision':real_rev,'fingerprint':real_fp,'phase':'private_preview'}}
    r=call_ep('/api/days/2026-11-28/role-work/8/browser/draft',planI)
    ck('I2 manual rescue plan still accepted',r.get('status')==200,str(r.get('status'))+' '+r.get('body','')[:120])
    r=call_ep('/api/article-transport',nxt)
    jobI2=r.get('json',{}).get('job') or {}
    ck('I3 manual rescue offer attempt3',jobI2.get('action')=='private_preview' and jobI2.get('attempt')==3 and jobI2.get('manual_recheck')==True,
        json.dumps({k:(jobI2 or {}).get(k) for k in ['action','attempt','manual_recheck']}))

    # I4) phase gate direct hit: preview receipt is cleared (chain sits at private_preview),
    # so authorizing reopen_draft must be refused as wrong-phase, not as already-done
    planI4={'action':'article_workbench','actor':'统筹','command':{'step':'plan_readonly_recheck','revision':real_rev,'fingerprint':real_fp,'phase':'reopen_draft'}}
    r=call_ep('/api/days/2026-11-28/role-work/8/browser/draft',planI4)
    ck('I4 wrong-phase reopen plan rejected at gate',r.get('status')==409 and '不在该相位' in r.get('body',''),str(r.get('status'))+' '+r.get('body','')[:140])


finally:
    proc.terminate()
    try:proc.wait(timeout=5)
    except Exception:proc.kill()

for n,c,x in results:print(('PASS' if c else 'FAIL'),n,x)
print('TOTAL',sum(1 for _,c,_ in results if c),'/',len(results))
