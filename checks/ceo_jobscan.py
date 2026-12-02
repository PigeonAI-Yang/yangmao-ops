import sqlite3, json, sys
sys.stdout.reconfigure(encoding='utf-8')
db = sqlite3.connect(r'J:\PigeonYang\yangmao-ops\state\ops.sqlite3')
db.row_factory = sqlite3.Row
rows = db.execute('select id,task,rev,state,due_at,claimed_at,intent_at,receipt from browser_extension_jobs order by id').fetchall()
for r in rows:
    rc = r['receipt'] or ''
    try:
        j = json.loads(rc)
        short = json.dumps({k: j.get(k) for k in ('permalink','reason','stage','result','reconciled_at','author_ok','body_ok','time_ok','verdict') if k in j}, ensure_ascii=False)
    except Exception:
        short = rc[:200]
    print(r['id'], r['task'], r['state'], (r['due_at'] or '')[:19], (r['claimed_at'] or '-')[:19], (r['intent_at'] or '-')[:19], '|', short[:300])
