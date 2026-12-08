import sqlite3, json
con = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
con.row_factory = sqlite3.Row
print("== drafts ==")
for r in con.execute("select day,fact,channel,owner from drafts order by day,fact,channel"):
    print(dict(r))
print("== draft_versions (x) ==")
for r in con.execute("select day,fact,channel,rev,substr(title,1,40) as t,saved_at from draft_versions where channel='x' order by day,fact,channel,rev"):
    print(dict(r))
print("== review decisions ==")
try:
    for r in con.execute("select * from review_decisions order by rowid desc limit 6"):
        d=dict(r)
        for k in list(d):
            if isinstance(d[k],str) and len(d[k])>60: d[k]=d[k][:60]+"..."
        print(d)
except Exception as e: print("(no review_decisions)", e)
print("== role_work_packages ==")
for r in con.execute("select task_id,seq,day,fact,channel,rev,received_by,received_at,delivered_at from role_work_packages order by day,task_id,seq"):
    print(dict(r))
print("== local_media (x facts) ==")
try:
    for r in con.execute("select day,fact,substr(id,1,16) as id,mime,length(bytes) as len from local_media order by day,fact limit 12"):
        print(dict(r))
except Exception as e: print("(err)", e)
