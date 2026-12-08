import sqlite3, time, datetime, json
dbp = r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3"
def probe():
    db = sqlite3.connect(dbp)
    db.row_factory = sqlite3.Row
    rows = db.execute("SELECT id, task, state, claimed_at, intent_at, receipt FROM browser_extension_jobs WHERE id IN (5,6) ORDER BY id").fetchall()
    out = []
    for r in rows:
        d = dict(r)
        rc = {}
        if d.get("receipt"):
            try: rc = json.loads(d["receipt"])
            except Exception: pass
        out.append({"id": d["id"], "state": d["state"], "claimed": bool(d["claimed_at"]), "intent": bool(d["intent_at"]),
                    "permalink": rc.get("permalink") or rc.get("post_url"), "reason": rc.get("reason") or rc.get("stage")})
    db.close()
    return out
def bj():
    return (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=8)).strftime("%H:%M:%S")
last = None
start = time.time()
while time.time() - start < 1800:
    cur = probe()
    if cur != last:
        print(bj(), json.dumps(cur, ensure_ascii=False), flush=True)
        last = cur
    j5, j6 = cur
    if j5["state"] not in ("queued","preparing") and j6["state"] not in ("queued","preparing"):
        print(bj(), "both terminal, stop", flush=True)
        break
    if j5["state"] not in ("queued","preparing") and time.time() - start > 1500:
        break
    time.sleep(15)
print(bj(), "watch end", flush=True)
