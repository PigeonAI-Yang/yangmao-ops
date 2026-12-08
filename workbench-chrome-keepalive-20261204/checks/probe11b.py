import sqlite3, json
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
# job 11 的全部相关行
row = db.execute("SELECT id, day, task, actor, rev, purpose, engine, state, granted_at, deadline, claimed_at, due_at, intent_at FROM browser_extension_jobs WHERE id=11").fetchone()
print("job11:", dict(zip(["id","day","task","actor","rev","purpose","engine","state","granted_at","deadline","claimed_at","due_at","intent_at"], row)))
# preparation events 表
try:
    cols = [r[1] for r in db.execute("PRAGMA table_info(browser_extension_preparation_events)")]
    print("prep_events cols:", cols)
    evs = db.execute("SELECT * FROM browser_extension_preparation_events WHERE job=11 OR job_id=11").fetchall()
    print("prep events for 11:", len(evs))
    for e in evs[:5]:
        print(e)
except Exception as ex:
    print("prep err", ex)
# role_work 事件(任务36)
try:
    evs = db.execute("SELECT id, event_type, created_at, payload FROM role_work_events WHERE role_work=36 ORDER BY id DESC LIMIT 8").fetchall()
    print("--- role_work_events task 36 ---")
    for e in evs:
        print(e[0], e[1], e[2], str(e[3])[:200])
except Exception as ex:
    print("rwe err", ex)
