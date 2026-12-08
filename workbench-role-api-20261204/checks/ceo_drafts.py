import sqlite3, json
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
db.row_factory = sqlite3.Row
tbls = [t[0] for t in db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()]
cand = [t for t in tbls if 'draft' in t or 'topic' in t or 'slot' in t]
print("draft-ish tables:", cand)
for t in cand:
    try:
        rows = db.execute(f"SELECT COUNT(*) FROM {t} WHERE day='2026-11-30'" if 'day' in [c[1] for c in db.execute(f'PRAGMA table_info({t})').fetchall()] else f"SELECT COUNT(*) FROM {t}").fetchone()[0]
        print(t, rows)
    except Exception as e:
        print(t, "err", e)
# drafts detail for today
try:
    rows = db.execute("SELECT * FROM drafts WHERE day='2026-11-30'").fetchall()
    print()
    print("today drafts:", len(rows))
    for r in rows[:12]:
        d = dict(r)
        print(" ", {k:str(v)[:60] for k,v in d.items() if k in ('fact','channel','revision','state','review','updated_at','kind','slot','task')})
except Exception as e:
    print("drafts err", e)
