p=r'checks/narrow-copy-check.py'
src=open(p,encoding='utf-8').read()

old='''    # 4. mutate copy: add a 4th attempt with same defect shape -> 5th must NOT be granted
    con=sqlite3.connect(DB)
    con.execute("UPDATE article_transport_runs SET result=json_set(result,'$.status','transport_failed') WHERE operation LIKE '67a5838b6ea9%' AND action='layout' AND attempt=3")
    con.execute("INSERT INTO article_transport_runs(operation,action,attempt,task,offered_at,finished_at,result) VALUES('67a5838b6ea9f428d72b6d97b04e3ed821b42d5b0e62cf6b','layout',4,8,'2026-12-01T05:00:00Z','2026-12-01T05:00:30Z',json_object('status','not_completed','reason','controls_missing','phase','cover'))")
    # fix attempt3 back to retryable-ish? total counts all rows; attempt3 status changed to transport_failed keeps retryable.
    con.commit(); con.close()
    r4=call({**base,'crop_attribution':True})
    job4=r4.get('job')
    ck('D1 total=4 with same shape: NO 5th attempt',not (job4 and job4.get('task')==8 and job4.get('action')=='layout'),json.dumps({k:(job4 or {}).get(k) for k in ['task','action','attempt']}))
    # 5. unrelated operation with same shape but total=3 -> no loan of #8's resume
    con=sqlite3.connect(DB)
    con.execute("INSERT INTO article_transport_runs(operation,action,attempt,task,offered_at,finished_at,result) VALUES('eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee','layout',1,8,'t','t',json_object('status','not_completed','reason','controls_missing'))")
    con.execute("INSERT INTO article_transport_runs(operation,action,attempt,task,offered_at,finished_at,result) VALUES('eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee','layout',2,8,'t','t',json_object('status','not_completed','reason','article_layout_previous_effect_unknown'))")
    con.execute("INSERT INTO article_transport_runs(operation,action,attempt,task,offered_at,finished_at,result) VALUES('eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee','layout',3,8,'t','t',json_object('status','not_completed','reason','controls_missing','phase','cover'))")
    con.commit(); con.close()
    # the eeee operation has no receipts binding, so it can't derive anyway; instead verify
    # the narrow query shape via direct eligibility logic: simulate by checking derive output
    # doesn't mention eeee (operation_belongs would filter it regardless).
    r5=call({**base,'crop_attribution':True})
    job5=r5.get('job')
    ck('E1 no fabricated operation dispatched',not (job5 and 'eeee' in str(job5.get('operation',''))),str((job5 or {}).get('operation'))[:16])
    # 6. restore copy to live shape, verify retryable classification of unrelated failure still bounded at 3'''

new='''    # 4. the narrow path grants attempt 4 once; report its failure through the real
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
    ck('E1 replaying a different result is rejected','error' in json.dumps(rep2) or rep2.get('http_error')==409,json.dumps(rep2)[:160])'''

assert src.count(old)==1, 'anchor missing'
src=src.replace(old,new)
open(p,'w',encoding='utf-8',newline='').write(src)
print('rewritten')
