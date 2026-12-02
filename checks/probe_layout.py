import sqlite3, json
con = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
con.row_factory = sqlite3.Row
print("draft_layouts cols:", [c[1] for c in con.execute("pragma table_info(draft_layouts)")])
for r in con.execute("select * from draft_layouts where fact='C-20261129-1014'"):
    print(dict(r))
