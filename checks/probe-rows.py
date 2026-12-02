import sqlite3
con = sqlite3.connect('file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro', uri=True)
for table, tid in [('role_work', 8), ('role_work', 27)]:
    cols = [c[1] for c in con.execute("PRAGMA table_info(role_work)")]
    row = con.execute("SELECT * FROM role_work WHERE id=?", (tid,)).fetchone()
    print(table, tid, dict(zip(cols, row)))
print()
cols = [c[1] for c in con.execute("PRAGMA table_info(role_work_packages)")]
row = con.execute("SELECT * FROM role_work_packages WHERE task_id=27").fetchone()
print('pkg27:', dict(zip(cols, row)) if row else None)
cols = [c[1] for c in con.execute("PRAGMA table_info(drafts)")]
row = con.execute("SELECT * FROM drafts LIMIT 1").fetchone()
print('draft sample:', dict(zip(cols, row)))
cols = [c[1] for c in con.execute("PRAGMA table_info(draft_versions)")]
row = con.execute("SELECT * FROM draft_versions LIMIT 1").fetchone()
d = dict(zip(cols, row)); d['body'] = d['body'][:120]
print('version sample:', d)
cols = [c[1] for c in con.execute("PRAGMA table_info(draft_reviews)")]
row = con.execute("SELECT * FROM draft_reviews LIMIT 1").fetchone()
print('review sample:', dict(zip(cols, row)))
