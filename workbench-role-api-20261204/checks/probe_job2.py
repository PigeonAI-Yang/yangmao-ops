import sqlite3, json
con = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
row = con.execute("select package from browser_extension_jobs where id=2").fetchone()
p = json.loads(row[0])
print("job2 package media:", json.dumps({k: (v if k != "data" else "…") for k, v in (p.get("media") or {}).items()}, ensure_ascii=False) if p.get("media") else p.get("media"))
print("fact:", p.get("fact"), "rev:", p.get("revision"))
print("body:", p.get("body"))
# check layout rows for the acceptance draft
con.row_factory = sqlite3.Row
for r in con.execute("select name from sqlite_master where type='table' and name like '%layout%'"):
    print("table:", r["name"])
try:
    for r in con.execute("select * from layouts where fact='C-20261129-1014'"):
        print(dict(r))
except Exception as e:
    print("layouts err:", e)
try:
    for r in con.execute("select * from layout_items where fact='C-20261129-1014'"):
        print(dict(r))
except Exception as e:
    print("layout_items err:", e)
