import json, io, urllib.request, sqlite3

def post(url, payload):
    req = urllib.request.Request(url, data=json.dumps(payload).encode(),
        headers={"Content-Type":"application/json","Origin":"http://127.0.0.1:9998","Host":"127.0.0.1:9998"})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")

BASE = "http://127.0.0.1:9998"

# 0) baseline state before plan
con = sqlite3.connect("target/legacy-diff-capture-20261201/copy.sqlite3")
ops_before = [r[0] for r in con.execute("SELECT operation FROM article_legacy_readbacks WHERE task=8")]
con.close()
print("ops before plan:", len(ops_before))

# 1) current workbench view: phase and legacy state
st, wb = None, None
req = urllib.request.Request(BASE+"/api/days/2026-11-28/role-work/8/browser")
with urllib.request.urlopen(req, timeout=10) as r:
    wb = json.loads(r.read())
aw = wb.get("article_workbench") or wb
print("phase:", aw.get("phase"), "| legacy state:", (aw.get("legacy_resume") or {}).get("state"),
      "| revision:", aw.get("current_revision"))

rev = aw.get("current_revision"); fp = aw.get("current_fingerprint")
print("fingerprint:", (fp or "")[:24], "...")

# 2) POST plan_legacy_readback as the task owner (统筹), same as the UI does
payload = {"action":"article_workbench","actor":"统筹",
           "command":{"step":"plan_legacy_readback","revision":rev,"fingerprint":fp}}
st, res = post(BASE+"/api/days/2026-11-28/role-work/8/browser/draft", payload)
print("\nplan POST status:", st)
if st == 200:
    legacy = (res.get("article_workbench") or res).get("legacy_resume") or {}
    print("legacy_resume.state after plan:", legacy.get("state"))
    print("legacy_resume.operation:", (legacy.get("operation") or "")[:20])
else:
    print("error body:", json.dumps(res, ensure_ascii=False)[:400])

# 3) check db: new operation row exists, distinct from the completed one
con = sqlite3.connect("target/legacy-diff-capture-20261201/copy.sqlite3")
rows = con.execute("SELECT operation,asked_at,result IS NULL AS pending FROM article_legacy_readbacks WHERE task=8 ORDER BY asked_at").fetchall()
con.close()
print("\nreadback rows now:")
for op, asked, pending in rows:
    print("  %s... asked=%s pending=%s" % (op[:16], asked, pending))
new_ops = [op for op,_,p in rows if op not in ops_before]
print("new operations created:", len(new_ops), "| old completed op distinct:", all(op != "3133d410b2f25d742e3f969547e2aa0f278f7445f13243ec" for op in new_ops) if new_ops else "n/a")

# 4) does the transport layer offer it? needs pairing token — probe next without token first (expect refusal)
st2, res2 = post(BASE+"/api/article-transport", {"action":"next","engine":"chrome","capability":"article-transport-v1","version":"0.0.1"})
print("\ntransport next without pairing:", st2, json.dumps(res2, ensure_ascii=False)[:200])
