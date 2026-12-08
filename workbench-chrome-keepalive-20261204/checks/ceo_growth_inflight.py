import sqlite3, json, sys
sys.stdout.reconfigure(encoding='utf-8')
db = sqlite3.connect(r'J:\PigeonYang\yangmao-ops\state\ops.sqlite3')
db.row_factory = sqlite3.Row
for t in ('growth_browser_threads', 'growth_chrome_samples', 'growth_browser_batches'):
    print('===', t, '===')
    try:
        for r in db.execute(f"select * from {t} order by rowid desc limit 4").fetchall():
            print({k: str(v)[:100] for k, v in dict(r).items()})
    except Exception as e:
        print('err:', e)
    print()
