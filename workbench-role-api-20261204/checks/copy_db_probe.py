import sqlite3,os,json
src=r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3"
dst=r"J:\PigeonYang\yangmao-ops\target\article-resume-20261201\copy.sqlite3"
if os.path.exists(dst): os.remove(dst)
conn=sqlite3.connect("file:"+src+"?mode=ro",uri=True)
out=sqlite3.connect(dst)
conn.backup(out)
out.close();conn.close()
print("copied:",os.path.getsize(dst),"bytes")
c=sqlite3.connect(dst)
c.row_factory=sqlite3.Row
# #8 chain state
print("== receipts for task 8 ==")
for r in c.execute("SELECT task,operation,started_at,layout IS NOT NULL,preview IS NOT NULL,reopened IS NOT NULL,intent_at IS NOT NULL,public IS NOT NULL FROM article_workbench_receipts WHERE task=8"):
    print(dict(r))
print("== runs for #8 ==")
try:
    for r in c.execute("SELECT operation,action,task,offered_at,finished_at,substr(coalesce(result,''),1,120) FROM article_transport_runs WHERE task=8 ORDER BY offered_at"):
        print(dict(r))
except Exception as e: print("runs err",e)
print("== runs columns ==")
print([d[1] for d in c.execute("PRAGMA table_info(article_transport_runs)")])
print("== expected layout_mode ==")
row=c.execute("SELECT json_extract(expected,'$.layout_mode'),json_extract(expected,'$.revision'),length(expected) FROM article_workbench_receipts WHERE task=8").fetchone()
print(row)
print("== role_work 8 ==")
for r in c.execute("SELECT id,day,kind,state,assignee,fact FROM role_work WHERE id=8"):
    print(dict(r))
print("== x_article switch ==")
for r in c.execute("SELECT * FROM task_admin WHERE task='x_article'"):
    print(dict(r))
print("== any access stop for x-article lane ==")
try:
    for r in c.execute("SELECT * FROM browser_access_stops LIMIT 3"):
        print(dict(r))
except Exception as e: print(e)
print("== driver ==")
for r in c.execute("SELECT * FROM article_transport_driver"):
    print(dict(r))
print("== firefox_article_work for 8 ==")
for r in c.execute("SELECT task,substr(object,1,80),substr(coalesce(public_url,''),1,60) FROM firefox_article_work WHERE task=8"):
    print(dict(r))
print("== candidates in other chains ==")
print("receipts total:",c.execute("SELECT count(*) FROM article_workbench_receipts").fetchone()[0])
print("creation journal:",c.execute("SELECT count(*) FROM firefox_draft_create_journal").fetchone()[0])
c.close()
