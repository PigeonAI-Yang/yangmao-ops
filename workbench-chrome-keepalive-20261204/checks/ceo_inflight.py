import sqlite3, json, sys
sys.stdout.reconfigure(encoding='utf-8')
db = sqlite3.connect(r'J:\PigeonYang\yangmao-ops\state\ops.sqlite3')
db.row_factory = sqlite3.Row
print('=== browser_extension_jobs non-terminal ===')
for r in db.execute("select id,task,state,due_at,intent_at from browser_extension_jobs where state not in ('confirmed','not_submitted') order by id").fetchall():
    print(dict(r))
print('=== growth samples ===')
try:
    for r in db.execute("select * from growth_samples order by rowid desc limit 5").fetchall():
        print({k: str(v)[:80] for k, v in dict(r).items() if v is not None})
except Exception as e:
    print('growth_samples err:', e)
print('=== tables with growth/follow/sample in name ===')
for r in db.execute("select name from sqlite_master where type='table' and (name like '%growth%' or name like '%follow%' or name like '%sample%')").fetchall():
    print(r['name'])
