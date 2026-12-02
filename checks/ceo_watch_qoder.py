import sqlite3, time, datetime, json
dbp = r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3"
def probe():
    db = sqlite3.connect(dbp)
    db.row_factory = sqlite3.Row
    r = db.execute("SELECT state, claimed_at, intent_at, receipt FROM browser_extension_jobs WHERE id=6").fetchone()
    db.close()
    rc = {}
    if r["receipt"]:
        try: rc = json.loads(r["receipt"])
        except Exception: pass
    return {"state": r["state"], "claimed": bool(r["claimed_at"]), "intent": bool(r["intent_at"]),
            "permalink": rc.get("permalink"), "reason": rc.get("reason") or rc.get("stage")}
def bj():
    return (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=8)).strftime("%H:%M:%S")
last = None
start = time.time()
while time.time() - start < 600:
    cur = probe()
    if cur != last:
        print(bj(), json.dumps(cur, ensure_ascii=False), flush=True)
        last = cur
    if cur["state"] not in ("queued","preparing"):
        print(bj(), "terminal", flush=True)
        break
    time.sleep(15)
print(bj(), "end", flush=True)
