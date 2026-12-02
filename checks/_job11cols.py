import sqlite3, json
con=sqlite3.connect('file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro',uri=True)
cols=[r[1] for r in con.execute("PRAGMA table_info(browser_extension_jobs)")]
print('cols:',cols)
con.close()
