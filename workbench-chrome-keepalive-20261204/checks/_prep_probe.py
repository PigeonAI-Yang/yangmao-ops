import sqlite3
con=sqlite3.connect('file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro',uri=True)
cols=[r[1] for r in con.execute("PRAGMA table_info(browser_extension_preparation_events)")]
print('cols:',cols)
rows=con.execute("SELECT * FROM browser_extension_preparation_events ORDER BY id DESC LIMIT 4").fetchall()
for r in rows: print(tuple(str(x)[:110] for x in r))
con.close()
