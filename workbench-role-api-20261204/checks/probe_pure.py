import sqlite3, json
con=sqlite3.connect(r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\backend-source\state\ops.sqlite3')
row=con.execute("SELECT id,state,intent_at,receipt FROM browser_extension_jobs WHERE id=15").fetchone()
print('pure job 15 state:',row[1],'intent_at:',row[2],'receipt:',str(row[3])[:120])
evs=con.execute("SELECT kind,substr(body,1,240) FROM browser_extension_preparation_events WHERE job=15").fetchall()
print('events:',evs)
# what does the budget say: any recent intents in copy?
rows=con.execute("SELECT id,task,state,intent_at FROM browser_extension_jobs WHERE intent_at IS NOT NULL ORDER BY intent_at DESC LIMIT 6").fetchall()
for r in rows: print(' ',r[0],r[1],r[2],r[3])
con.close()
