import sqlite3
c=sqlite3.connect(r'J:\PigeonYang\yangmao-ops\state\ops.sqlite3')
for t in ('browser_extension_input_resumptions','browser_extension_identity_resumptions','browser_extension_composer_resumptions'):
    print(t, c.execute('SELECT * FROM '+t+' WHERE job=3').fetchall())
print('resume events:', c.execute("SELECT kind,at,substr(body,1,200) FROM browser_extension_preparation_events WHERE job=3 AND kind='resume'").fetchall())
