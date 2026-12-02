p='checks/recheck-copy-check.py'
s=open(p,encoding='utf-8').read()
old='''    # F) non-readonly chains unaffected: plan recheck on reopen_draft also works as manual entry (grant scan)
    plan2={'action':'article_workbench','actor':'统筹','command':{'step':'plan_readonly_recheck','revision':real_rev,'fingerprint':real_fp,'phase':'reopen_draft'}}
    r=call_ep('/api/days/2026-11-28/role-work/8/browser/draft',plan2)
    ck('F1 reopen recheck plan accepted',r.get('status')==200,str(r.get('status')))
    # but auto offer for reopen (attempt 1) comes first; manual grant is additional path — verify no duplicate inflight errors:
    r=call_ep('/api/article-transport',nxt)
    job3=r.get('json',{}).get('job') or {}
    ck('F2 single reopen offer no duplication',job3.get('action')=='reopen_draft',json.dumps({k:(job3 or {}).get(k) for k in ['action','attempt','manual_recheck']}))'''
new='''    # F) manual grant path for reopen_draft: settle the in-flight auto attempt first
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
    rep4={'action':'report','operation':OP8,'run_action':'reopen_draft','task':8,'attempt':3,
         'result':{'status':'not_completed','reason':'wrong_account'}}
    r=call_ep('/api/article-transport',rep4)
    r=call_ep('/api/article-transport',nxt)
    job6=r.get('json',{}).get('job')
    ck('F7 wrong_account not auto-retried',not (job6 and job6.get('action')=='reopen_draft'),
        json.dumps(job6 and {k:job6.get(k) for k in ['action','attempt']}))'''
assert old in s
s=s.replace(old,new,1)
open(p,'w',encoding='utf-8').write(s)
print('F rewritten')
