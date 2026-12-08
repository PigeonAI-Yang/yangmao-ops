import sqlite3
con = sqlite3.connect('file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro', uri=True)
print("distinct kinds:", con.execute("SELECT DISTINCT kind FROM role_work").fetchall())
print("sample rows:")
for r in con.execute("SELECT id,day,kind,title,assignee,dispatcher,state,fact FROM role_work WHERE fact IS NOT NULL ORDER BY id DESC LIMIT 8").fetchall():
    print(" ", r)
print("packages sample:")
for r in con.execute("SELECT day,task_id,seq,fact,channel,rev,received_by,received_at IS NOT NULL FROM role_work_packages ORDER BY rowid DESC LIMIT 6").fetchall():
    print(" ", r)
print("drafts sample x_thread:", con.execute("SELECT count(*) FROM drafts WHERE channel='x_thread'").fetchone())
print("drafts channels:", con.execute("SELECT DISTINCT channel FROM drafts").fetchall())
print("reviews sample:")
for r in con.execute("SELECT day,fact,channel,rev,state,substr(fingerprint,1,16) FROM draft_reviews ORDER BY rowid DESC LIMIT 4").fetchall():
    print(" ", r)
