# SQL resume-eligibility classification check: mirror the exact query against a
# synthetic article_transport_runs table covering terminal vs resumable rows.
import sqlite3, re
src=open(r'target/article-pending-reconcile-20261201/backend-source/src/article_transport.rs',encoding='utf-8').read()
m=re.search(r'SELECT count\(\*\),\n(.*?)\n\s*FROM article_transport_runs WHERE operation=\?1 AND action=.layout.',src,re.S)
assert m, 'query not found'
query='SELECT count(*),\n'+m.group(1)+'\nFROM article_transport_runs WHERE operation=?1 AND action=\'layout\''
con=sqlite3.connect(':memory:')
con.execute('CREATE TABLE article_transport_runs(operation TEXT,action TEXT,attempt INTEGER,finished_at TEXT,result TEXT)')
import json
def add(op,reason=None,status='not_completed',finished='2026-12-01T00:00:00Z'):
    con.execute('INSERT INTO article_transport_runs VALUES(?,?,?,?,?)',
        (op,'layout',1,finished,json.dumps({'status':status,**({'reason':reason} if reason else {})})))
def stats(op):
    return con.execute(query,(op,)).fetchone()
results=[]
def ck(name,cond):
    results.append((name,cond))
# terminal reasons excluded
for i,reason in enumerate(['article_layout_crop_unsettled','article_layout_cover_unaccounted',
    'article_layout_inline_unaccounted','article_layout_inline_unsettled','article_layout_journal_inconsistent',
    'article_layout_record_mismatch','article_text_not_equal','article_layout_material_invalid',
    'article_layout_read_only_packet','article_grant_identity_invalid','article_operation_invalid']):
    op='term%d'%i
    add(op,reason)
    total,inflight,retryable=stats(op)
    ck('terminal excluded: '+reason,total==1 and retryable==0)
# resumable reasons included
for i,reason in enumerate(['controls_missing','article_layout_previous_effect_unknown',
    'article_readback_unconfirmed','article_layout_cover_state_unproven','article_layout_inline_state_unproven']):
    op='res%d'%i
    add(op,reason)
    total,inflight,retryable=stats(op)
    ck('resumable included: '+reason,total==1 and retryable==1)
# transport_failed with no reason counts retryable
add('tf',None,status='transport_failed')
total,inflight,retryable=stats('tf')
ck('transport_failed retryable',total==1 and retryable==1)
# in-flight rows are not retryable
con.execute('INSERT INTO article_transport_runs VALUES(?,?,?,?,?)',('inf','layout',1,None,None))
total,inflight,retryable=stats('inf')
ck('inflight counted',total==1 and inflight==1 and retryable==0)
# success rows are not retryable
add('ok','whatever',status='layout_observed')
total,inflight,retryable=stats('ok')
ck('success not retryable',total==1 and retryable==0)
# #8 live shape: two whitelisted failures -> retryable=2,total=2 -> attempt3 within bound of 3
add('op8a','controls_missing')
con.execute('INSERT INTO article_transport_runs VALUES(?,?,?,?,?)',('op8a','layout',2,'2026-12-01T03:59:20Z',json.dumps({'status':'not_completed','reason':'article_layout_previous_effect_unknown'})))
total,inflight,retryable=stats('op8a')
ck('#8 shape resumes once more (total=2<3)',total==2 and retryable==2 and total<3)
# a crop_unsettled pair never resumes even before bound
add('opcrop','controls_missing')
con.execute('INSERT INTO article_transport_runs VALUES(?,?,?,?,?)',('opcrop','layout',2,'t',json.dumps({'status':'not_completed','reason':'article_layout_crop_unsettled'})))
total,inflight,retryable=stats('opcrop')
ck('crop_unsettled pair blocked',total==2 and retryable==1)
fails=[n for n,c in results if not c]
for n,c in results:
    if not c: print('FAIL',n)
print(len(results)-len(fails),'passed,',len(fails),'failed')
raise SystemExit(1 if fails else 0)
