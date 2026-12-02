import sqlite3, json
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
evs = db.execute("SELECT id, kind, claimed_at, at, body FROM browser_extension_preparation_events WHERE job=11 ORDER BY id").fetchall()
print("prep events for job11:", len(evs))
for e in evs:
    print(e[0], e[1], "claimed:", e[2], "at:", e[3], str(e[4])[:260])
# 时间线重建:13:58:18 claim, due 13:58, deadline 14:58
# 看有没有其他同时段的 job 活动(标签冻结/前台切换线索)
rows = db.execute("SELECT id, task, state, claimed_at, intent_at FROM browser_extension_jobs WHERE id IN (10,11,12) ORDER BY id").fetchall()
print("--- neighbor jobs ---")
for r in rows: print(r)
