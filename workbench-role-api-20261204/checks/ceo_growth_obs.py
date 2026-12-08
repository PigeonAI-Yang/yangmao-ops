import sqlite3, json, sys
sys.stdout.reconfigure(encoding='utf-8')
db = sqlite3.connect(r'J:\PigeonYang\yangmao-ops\state\ops.sqlite3')
db.row_factory = sqlite3.Row
print('=== growth_browser_observations ===')
try:
    rows = db.execute("select * from growth_browser_observations order by rowid desc limit 8").fetchall()
    for r in rows:
        print({k: str(v)[:90] for k, v in dict(r).items()})
except Exception as e:
    print('err:', e)
print('=== growth_browser_threads full rows ===')
for r in db.execute("select * from growth_browser_threads order by rowid desc limit 2").fetchall():
    print({k: str(v)[:200] for k, v in dict(r).items()})
print('=== growth_browser_artifacts ===')
try:
    for r in db.execute("select * from growth_browser_artifacts order by rowid desc limit 4").fetchall():
        print({k: str(v)[:120] for k, v in dict(r).items()})
except Exception as e:
    print('err:', e)
