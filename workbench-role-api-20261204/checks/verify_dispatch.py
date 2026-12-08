import json, urllib.request, sqlite3

def post(url, payload, token=None):
    headers={"Content-Type":"application/json","Origin":"http://127.0.0.1:9998","Host":"127.0.0.1:9998"}
    if token: headers["X-YM-Extension-Pairing"]=token
    req = urllib.request.Request(url, data=json.dumps(payload).encode(), headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")

con = sqlite3.connect("target/legacy-diff-capture-20261201/copy.sqlite3")
rows = con.execute("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%pair%'").fetchall()
print("pairing tables:", rows)
token = None
for (t,) in rows:
    cols = [c[1] for c in con.execute("PRAGMA table_info(%s)" % t)]
    print(t, "cols:", cols)
    r = con.execute("SELECT * FROM %s LIMIT 1" % t).fetchone()
    if r: print("row:", [str(x)[:40] for x in r])
    if "token" in cols and r:
        token = r[cols.index("token")]
con.close()
print("token found:", bool(token))

if token:
    st, res = post("http://127.0.0.1:9998/api/article-transport",
        {"action":"next","engine":"chrome","capability":"article-transport-v1","version":"0.3.46","legacy_readback":True}, token)
    print("\nnext status:", st)
    job = res.get("job")
    if job:
        print("job.action:", job.get("action"), "| operation:", (job.get("operation") or "")[:20])
        print("packet.execution:", (job.get("packet") or {}).get("execution"))
        print("packet.draft_id:", (job.get("packet") or {}).get("draft_id"))
        print("task:", job.get("task"))
    else:
        print("job:", json.dumps(res, ensure_ascii=False)[:300])
