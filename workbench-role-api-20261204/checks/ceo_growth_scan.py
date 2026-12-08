import sqlite3, sys, json
sys.stdout.reconfigure(encoding='utf-8')
db = sqlite3.connect(r'J:\PigeonYang\yangmao-ops\state\ops.sqlite3')
rows = db.execute('select id, receipt from growth_chrome_samples order by rowid desc limit 12').fetchall()
for i, rc in rows:
    if not rc:
        print(i, 'receipt NULL (in-flight or unfinished)')
        continue
    j = json.loads(rc)
    print(i, (j.get('finished_at') or '')[11:19], 'replies:', j.get('reply_count'), 'profiles:', j.get('profile_count'), 'actions:', j.get('platform_actions'), str(j.get('thread', ''))[-32:])
