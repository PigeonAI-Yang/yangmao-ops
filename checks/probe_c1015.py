import sqlite3,json
c=sqlite3.connect(r'J:\PigeonYang\yangmao-ops\state\ops.sqlite3')
c.row_factory=sqlite3.Row
fact='C-20261129-1015'; day='2026-11-29'
print('== role_work ==')
for r in c.execute('SELECT id,kind,state,assignee,recipient,title FROM role_work WHERE day=? AND fact=?',(day,fact)):
    print(dict(r))
print('== auth ==')
for r in c.execute('SELECT rev,digest,role_task,target_at,actor,state,platform_evidence FROM short_schedule_authorizations WHERE day=? AND fact=?',(day,fact)):
    print(dict(r))
print('== jobs ==')
for r in c.execute("SELECT id,task,rev,purpose,state,intent_at,claimed_at,receipt FROM browser_extension_jobs WHERE day=? AND json_extract(package,'$.fact')=?",(day,fact)):
    d=dict(r); d['receipt']=(d['receipt'] or '')[:120]; print(d)
print('== pairing ==')
print(list(c.execute('SELECT paired_at FROM browser_extension_pairing WHERE id=1')))
print('== dispatch config ==')
print(list(c.execute("SELECT enabled,version,at,effective_at FROM task_configs WHERE task='x_short_local_dispatch'")))
