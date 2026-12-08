import sqlite3
c=sqlite3.connect(r'J:\PigeonYang\yangmao-ops\state\scratch-verify.sqlite3')
print('rows for 1014:',c.execute('SELECT id,task,rev,purpose,state,intent_at,json_extract(package,\'$.revision\') FROM browser_extension_jobs WHERE day=? AND json_extract(package,\'$.fact\')=?',('2026-11-29','C-20261129-1014')).fetchall())
print('auth:',c.execute('SELECT rev,state,digest,role_task FROM short_schedule_authorizations WHERE day=? AND fact=?',('2026-11-29','C-20261129-1014')).fetchall())
print('job.rev is a column:',[r[1] for r in c.execute('PRAGMA table_info(browser_extension_jobs)') if r[1]=='rev'])
