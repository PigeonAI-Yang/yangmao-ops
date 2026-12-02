import re
path=r'checks/recheck-copy-check.py'
src=open(path,encoding='utf-8').read()
anchor="    # H) wrong-phase plan rejected + derive never offers wrong-phase grant"
insert='''    # I) wrong_account disqualifier proven cap-free: fabricate a private_preview phase
    # whose rows are retryable in shape but end with wrong_account. Without the explicit
    # exclusion the gate would see total=2/retryable=2 and auto-offer; with it, never.
    wa=sqlite3.connect(db)
    import datetime as _dt
    _now=_dt.datetime.utcnow().strftime('%Y-%m-%dT%H:%M:%S+00:00')
    wa.execute("DELETE FROM article_readonly_rechecks WHERE operation=? AND action=?",(OP8,'private_preview'))
    wa.execute("DELETE FROM article_transport_runs WHERE operation=? AND action=?",(OP8,'private_preview'))
    wa.execute("DELETE FROM article_workbench_receipts WHERE task=? AND phase=?",(8,'preview')) if 'article_workbench_receipts' in [r[0] for r in wa.execute("SELECT name FROM sqlite_master WHERE type='table'")] else None
    wa.execute("INSERT INTO article_transport_runs(operation,action,attempt,task,offered_at,finished_at,result) VALUES(?,?,?,?,?,?,?)",
        (OP8,'private_preview',1,8,_now,_now,json.dumps({'status':'not_completed','reason':'article_media_readback_unconfirmed'})))
    wa.execute("INSERT INTO article_transport_runs(operation,action,attempt,task,offered_at,finished_at,result) VALUES(?,?,?,?,?,?,?)",
        (OP8,'private_preview',2,8,_now,_now,json.dumps({'status':'not_completed','reason':'wrong_account'})))
    # 清掉 preview 回执让自动续接重新视这一相位为待办;其余行不动
    rec=wa.execute("SELECT receipts FROM article_workbench_receipts WHERE task=8").fetchone()
    if rec is None:
        raise RuntimeError('receipts row missing')
    payload=json.loads(rec[0]) if isinstance(rec[0],str) else None
    wa.commit();wa.close()

'''
print('prepared, but receipts shape unknown — inspect first')
