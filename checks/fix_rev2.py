import json, sqlite3, urllib.request, urllib.error

BASE = "http://127.0.0.1:8774"
FACT = "C-20261129-1014"
DAY = "2026-11-29"
BODY = "羊毛团工作台发布功能验收，稍后删除。"
TITLE = "工作台发布功能验收"
IMG_ID = "62dfef6b5f446d297ed85f6b2dea11797283a28e5a9f0d6da1e2dfd4474d4e94"
TID = 15

con = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
row = con.execute("select mime, length(bytes) from local_media where day=? and fact=?", (DAY, FACT)).fetchone()
print("acceptance media row:", row)

def call(path, payload=None, method="POST"):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method if data is not None else "GET")
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")

def report(name, code, out):
    print(f"[{name}] {code}", "OK" if code < 300 else "FAIL: " + out[:300])
    return code < 300

# rev2: same body, attachments EXPLICIT this time
code, out = call(f"/api/days/{DAY}/drafts/{FACT}/x", {"title": TITLE, "body": BODY, "expected_revision": 1, "attachment_ids": [IMG_ID]}, method="PUT")
if not report("save-rev2", code, out):
    raise SystemExit(1)
row = con.execute("select body from draft_layouts where day=? and fact=? and channel='x' and rev=2", (DAY, FACT)).fetchone()
print("layout row rev2:", row[0] if row else None)
if not row:
    print("LAYOUT STILL MISSING - investigating before proceeding")
    raise SystemExit(2)
