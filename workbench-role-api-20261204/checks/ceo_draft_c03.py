import sqlite3, json, sys, re
sys.stdout.reconfigure(encoding='utf-8')
db = sqlite3.connect(r'J:\PigeonYang\yangmao-ops\state\ops.sqlite3')
db.row_factory = sqlite3.Row
cols = [c['name'] for c in db.execute("pragma table_info(draft_versions)").fetchall()]
print('draft_versions cols:', cols)
rows = db.execute("select * from draft_versions order by rowid desc limit 40").fetchall()
for r in rows:
    d = dict(r)
    joined = json.dumps(d, ensure_ascii=False)
    if 'C-20261130-03' in joined or 'HungerG' in joined:
        for k, v in d.items():
            print(k, '=', str(v)[:1200])
        break
