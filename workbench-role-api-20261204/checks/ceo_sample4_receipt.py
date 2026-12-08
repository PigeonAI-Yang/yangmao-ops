import sqlite3, json, sys
sys.stdout.reconfigure(encoding='utf-8')
db = sqlite3.connect(r'J:\PigeonYang\yangmao-ops\state\ops.sqlite3')
db.row_factory = sqlite3.Row
r = db.execute("select thread, receipt from growth_chrome_samples where id='4'").fetchone()
print('--- THREAD ---')
try:
    t = json.loads(r['thread'])
    print(json.dumps(t, ensure_ascii=False, indent=1)[:1500])
except Exception as e:
    print(str(r['thread'])[:800])
print('--- RECEIPT ---')
try:
    rc = json.loads(r['receipt'])
    print(json.dumps(rc, ensure_ascii=False, indent=1)[:3000])
except Exception as e:
    print(str(r['receipt'])[:1500])
print('--- observations count ---')
try:
    n = db.execute("select count(*) from growth_browser_observations").fetchone()[0]
    print('growth_browser_observations rows:', n)
except Exception as e:
    print('err', e)
print('--- follow authorizations ---')
try:
    n = db.execute("select count(*) from relationship_follow_authorizations").fetchone()[0]
    print('relationship_follow_authorizations rows:', n)
except Exception as e:
    print('err', e)
