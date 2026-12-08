path=r'checks/recheck-copy-check.py'
src=open(path,encoding='utf-8').read()
anchor="    # H) wrong-phase plan rejected + derive never offers wrong-phase grant"
insert="""    # I) wrong_account disqualifier proven cap-free: fabricate a private_preview history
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

"""
assert anchor in src, 'anchor missing'
if '# I) wrong_account disqualifier' in src:
    print('already inserted'); raise SystemExit
src=src.replace(anchor,insert+anchor,1)
open(path,'w',encoding='utf-8').write(src)
print('inserted')
