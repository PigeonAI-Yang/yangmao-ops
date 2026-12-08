import sqlite3
con = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
for r in con.execute("select day,fact,channel,rev,substr(body,1,400) from draft_layouts where fact='C-20261129-1014'"):
    print(r)
print("---compare P-20261128-02---")
for r in con.execute("select rev,substr(body,1,400) from draft_layouts where fact='P-20261128-02'"):
    print(r)
