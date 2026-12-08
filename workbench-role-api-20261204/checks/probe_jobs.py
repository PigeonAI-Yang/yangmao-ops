import sqlite3
con = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
con.row_factory = sqlite3.Row
cols = [c[1] for c in con.execute("pragma table_info(browser_extension_jobs)")]
print("cols:", cols)
sel = ",".join([c for c in cols if c != "receipt"])
print("== extension jobs ==")
for r in con.execute("select " + sel + " from browser_extension_jobs order by id"):
    print(dict(r))
print("== reconcile retries ==")
try:
    for r in con.execute("select * from browser_extension_reconcile_retries"):
        print(dict(r))
except Exception as e:
    print("(no table or error)", e)
print("== short schedule authorizations ==")
try:
    acols = [c[1] for c in con.execute("pragma table_info(short_schedule_authorizations)")]
    print("cols:", acols)
    for r in con.execute("select rowid, * from short_schedule_authorizations order by rowid desc limit 8"):
        d = dict(r)
        for k in list(d):
            if isinstance(d[k], str) and len(d[k]) > 80: d[k] = d[k][:80] + "..."
        print(d)
except Exception as e:
    print("(err)", e)
