import sqlite3, json, os
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
db.row_factory = sqlite3.Row
r = db.execute("SELECT id, task, rev, state, claimed_at, intent_at, receipt FROM browser_extension_jobs WHERE id=4").fetchone()
d = dict(r)
print("job4:", d["id"], "task", d["task"], "rev", d["rev"], "state:", d["state"])
print("intent_at:", d["intent_at"], "claimed:", d["claimed_at"])
rc = json.loads(d["receipt"]) if d["receipt"] else {}
for k in ("permalink","published_at","account","reason","stage"):
    print(f"  {k}:", rc.get(k))
print("  body_match len:", len(rc.get("body","")) if rc.get("body") else None, "| media_verified:", rc.get("media_verified"), "| image_count:", rc.get("image_count"))
# grant state on the publish handoff receipt
try:
    import urllib.request
    u = "http://127.0.0.1:8774/api/days/2026-11-30/drafts/C-20261130-10/x/x-handoff/3"
    v = json.load(urllib.request.urlopen(u, timeout=6))
    g = v["receipt"]["schedule_authorization"]
    q = v["receipt"]["dispatch_queue"]
    print()
    print("handoff authz state:", g["state"], "| target:", g["target_at"])
    print("queue:", q["job_id"], q["state"], "| permalink:", q.get("permalink"))
except Exception as e:
    print("handoff api err", e)
p = r"J:\PigeonYang\yangmao-ops\state\workbench-short-reconcile-20261130-095113428\invideo-reconcile-live.json"
print()
print("receipt file exists:", os.path.exists(p))
if os.path.exists(p):
    j = json.load(open(p, encoding="utf-8"))
    print("evidence keys:", sorted(j.keys())[:12])
