p='checks/recheck-copy-check.py'
s=open(p,encoding='utf-8').read()

# 1) extend F section: replace F7 tail with additional checks
old='''    rep4={'action':'report','operation':OP8,'run_action':'reopen_draft','task':8,'attempt':3,
         'result':{'status':'not_completed','reason':'wrong_account'}}
    r=call_ep('/api/article-transport',rep4)
    r=call_ep('/api/article-transport',nxt)
    job6=r.get('json',{}).get('job')
    ck('F7 wrong_account not auto-retried',not (job6 and job6.get('action')=='reopen_draft'),
        json.dumps(job6 and {k:job6.get(k) for k in ['action','attempt']}))'''
new=old+'''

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
assert old in s
s=s.replace(old,new,1)
open(p,'w',encoding='utf-8').write(s)
print('G checks added')
