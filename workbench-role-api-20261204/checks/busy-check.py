import sqlite3, json, datetime
db = sqlite3.connect("file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro", uri=True)
db.row_factory = sqlite3.Row
now = datetime.datetime.now(datetime.timezone.utc).isoformat()
print("utc now:", now)
# follow queue in-flight?
try:
    rows = db.execute("SELECT state, COUNT(*) c FROM relationship_follow_queue GROUP BY state").fetchall()
    print("follow_queue states:", [dict(r) for r in rows])
except Exception as e:
    print("follow_queue err:", e)
# recent follow activity
try:
    rows = db.execute("SELECT id, state, updated_at FROM relationship_follow_queue ORDER BY updated_at DESC LIMIT 5").fetchall()
    for r in rows: print("fq recent:", dict(r))
except Exception as e:
    print("err:", e)
# browser extension jobs in flight (posting line)
rows = db.execute("SELECT id, task, state, claimed_at, intent_at FROM browser_extension_jobs WHERE state IN ('claimed','intent') ORDER BY id DESC").fetchall()
print("in-flight posting jobs:", [dict(r) for r in rows])
# job 24 state
r = db.execute("SELECT id, task, state, intent_at, receipt FROM browser_extension_jobs WHERE id=24").fetchone()
if r:
    d = dict(r); rec = json.loads(d["receipt"]) if d["receipt"] else {}
    print("job24:", d["id"], d["task"], d["state"], d["intent_at"], "| reason:", rec.get("reason"), "| candidate:", rec.get("candidate_url"))
# growth/chromeGrowth in flight
for tbl in ["chrome_growth_jobs","growth_observation_runs"]:
    try:
        rows = db.execute(f"SELECT COUNT(*) c FROM {tbl}").fetchone()
        print(tbl, "rows:", rows["c"])
    except Exception as e:
        print(tbl, "err:", e)
