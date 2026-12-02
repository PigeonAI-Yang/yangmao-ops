import sqlite3, json, sys, re
sys.stdout.reconfigure(encoding='utf-8')
db = sqlite3.connect(r'J:\PigeonYang\yangmao-ops\state\ops.sqlite3')
db.row_factory = sqlite3.Row
for t in ('x_publish_tasks', 'publish_tasks', 'x_short_tasks'):
    try:
        cols = [c['name'] for c in db.execute(f"pragma table_info({t})").fetchall()]
        print(t, 'cols:', cols[:20])
    except Exception as e:
        print(t, 'err', e)
print('---')
names = [r['name'] for r in db.execute("select name from sqlite_master where type='table'").fetchall()]
print([n for n in names if 'publish' in n or 'draft' in n or 'revision' in n])
