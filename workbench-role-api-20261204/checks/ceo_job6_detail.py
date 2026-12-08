import sqlite3, sys
sys.stdout.reconfigure(encoding='utf-8')
db = sqlite3.connect(r'J:\PigeonYang\yangmao-ops\state\ops.sqlite3')
r = db.execute('select lease, receipt from browser_extension_jobs where id=6').fetchone()
print('LEASE:', r[0])
print('RECEIPT:', r[1] if r[1] else 'NULL')
