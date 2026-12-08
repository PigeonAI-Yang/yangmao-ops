import sqlite3, time, datetime, json
dbp = r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3"
def probe():
    db = sqlite3.connect(dbp)
    db.row_factory = sqlite3.Row
    rows = db.execute("SELECT id, task, rev, state, due_at, claimed_at, intent_at, receipt FROM browser_extension_jobs WHERE id IN (5,6) ORDER BY id").fetchall()
    out = []
    for r in rows:
        d = dict(r)
        rc = {}
        if d.get("receipt"):
            try: rc = json.loads(d["receipt"])
            except Exception: rc = {"raw": str(d["receipt"])[:120]}
        out.append({"id": d["id"], "state": d["state"], "claimed": bool(d["claimed_at"]), "intent": bool(d["intent_at"]),
                    "permalink": rc.get("permalink") or rc.get("post_url"),
                    "reason": rc.get("reason") or rc.get("stage")})
    db.close()
    return out
def bj():
    return (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=8)).strftime("%H:%M:%S")
last = None
start = time.time()
while time.time() - start < 1500:
    cur = probe()
    if cur != last:
        print(bj(), json.dumps(cur, ensure_ascii=False), flush=True)
        last = cur
    j5 = cur[0]
    if j5["state"] not in ("queued",) and j5["state"] is not None:
        print(bj(), "job5 terminal-ish state reached:", j5["state"], flush=True)
        # keep watching a little for job6? no - report now
        break
    time.sleep(20)
print(bj(), "watch loop end", flush=True)
