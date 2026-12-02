import sqlite3
db=sqlite3.connect('file:checks/copy-preview-resume.sqlite3?mode=ro',uri=True)
print('--- legacy readbacks ---')
for r in db.execute("SELECT operation,task,asked_at,result IS NOT NULL FROM article_legacy_readbacks"):
    print(r)
print('--- task_configs x_article-ish ---')
for r in db.execute("SELECT task,enabled,at,version FROM task_configs WHERE task LIKE '%article%' OR task LIKE '%x_long%' OR task LIKE '%post%'"):
    print(r)
print('--- all enabled configs ---')
for r in db.execute("SELECT task,enabled FROM task_configs ORDER BY task"):
    print(r)
db.close()
