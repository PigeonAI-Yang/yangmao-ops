import sqlite3
q = chr(39)
con = sqlite3.connect(r'J:\PigeonYang\yangmao-ops\state\ops.sqlite3')
con.row_factory = sqlite3.Row
print('== tables ==')
for r in con.execute('select name from sqlite_master'):
    n = r[0]
    if 'relat' in n or 'follow' in n or 'stop' in n:
        print(' ', n)
print('== stops ==')
try:
    for r in con.execute('select * from firefox_account_stops order by rowid desc limit 5'):
        d = dict(r)
        print({k: (str(v)[:70] if v else v) for k, v in d.items()})
except Exception as e:
    print('stops err:', e)
