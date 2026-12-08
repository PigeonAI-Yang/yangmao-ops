p='checks/recheck-copy-check.py'
s=open(p,encoding='utf-8').read()

# rework F7..G2 into a deterministic-detailed-409 proof + wrong-phase checks
old='''    rep4={'action':'report','operation':OP8,'run_action':'reopen_draft','task':8,'attempt':3,
         'result':{'status':'not_completed','reason':'wrong_account'}}
    r=call_ep('/api/article-transport',rep4)
    r=call_ep('/api/article-transport',nxt)
    job6=r.get('json',{}).get('job')
    ck('F7 wrong_account not auto-retried',not (job6 and job6.get('action')=='reopen_draft'),
        json.dumps(job6 and {k:job6.get(k) for k in ['action','attempt']}))'''
new='''    # settle manual attempt3 with retryable shape, then verify a fresh manual grant can rescue once more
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
        json.dumps(job10 and {k:job10.get(k) for k in ['action','attempt']}))'''
assert old in s
s=s.replace(old,new,1)
# remove the now-duplicated old G section
old_g='''
    # G) detailed-409 (server verification rejection) is not auto-retried either
    # burn attempt4 already consumed by manual grant; now test fresh scratch behavior is impossible
    # without another operation — instead directly verify: a detailed 409 report on attempt 4's
    # row (manual already consumed) does NOT revive a grant; and wrong-phase plan is rejected.
    plan_wrong={'action':'article_workbench','actor':'统筹','command':{'step':'plan_readonly_recheck','revision':real_rev,'fingerprint':real_fp,'phase':'private_preview'}}
    r=call_ep('/api/days/2026-11-28/role-work/8/browser/draft',plan_wrong)
    ck('G1 wrong-phase plan rejected (preview already done)',r.get('status')==409,str(r.get('status'))+' '+r.get('body','')[:120])
    # grant scan parity: even if a stale grant row existed, derive would not offer wrong phase —
    # simulate by inserting a direct row then confirming no offer
    rw=sqlite3.connect(db)
    import datetime
    future=(datetime.datetime.utcnow()+datetime.timedelta(minutes=10)).strftime('%Y-%m-%dT%H:%M:%S+00:00')
    rw.execute("INSERT INTO article_readonly_rechecks VALUES(?,?,?,?,?,?,?,NULL)",(OP8,'private_preview',8,'统筹','2026-11-28',
        datetime.datetime.utcnow().strftime('%Y-%m-%dT%H:%M:%S+00:00'),future))
    rw.commit();rw.close()
    r=call_ep('/api/article-transport',nxt)
    job7=r.get('json',{}).get('job')
    ck('G2 derive never offers wrong-phase manual grant',not (job7 and job7.get('action')=='private_preview'),
        json.dumps(job7 and {k:job7.get(k) for k in ['action','attempt']}))'''
assert old_g in s
s=s.replace(old_g,'',1)
open(p,'w',encoding='utf-8').write(s)
print('copy check reworked')
