import sqlite3,datetime
c=sqlite3.connect(r'J:\PigeonYang\yangmao-ops\state\ops.sqlite3')
print('job3:',c.execute('SELECT state,claimed_at,intent_at,receipt FROM browser_extension_jobs WHERE id=3').fetchone())
print('regrant:',c.execute('SELECT prior_deadline,deadline,prior_state,substr(COALESCE(prior_receipt,\'\'),1,80) FROM browser_extension_regrants WHERE job=3').fetchall())
print('events:',c.execute('SELECT kind,at,substr(body,1,120) FROM browser_extension_preparation_events WHERE job=3 ORDER BY id DESC LIMIT 3').fetchall())
now=datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8)))
print('beijing now:',now.strftime('%H:%M:%S'))
