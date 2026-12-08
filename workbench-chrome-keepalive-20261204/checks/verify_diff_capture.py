import os
import json, urllib.request, sqlite3, io
from datetime import datetime, timezone

def post(url, payload, token=None):
    headers={"Content-Type":"application/json"}
    if token: headers["X-YM-Extension-Pairing"]=token
    req = urllib.request.Request(url, data=json.dumps(payload).encode(), headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")

TOKEN=os.environ['YANGMAO_TEST_PAIRING_TOKEN']
BASE="http://127.0.0.1:9998"

st, res = post(BASE+"/api/article-transport",
    {"action":"next","engine":"chrome","capability":"article-transport-v1","version":"0.3.46","legacy_readback":True}, TOKEN)
print("next:", st, "job action:", (res.get("job") or {}).get("action"), "| op:", ((res.get("job") or {}).get("operation") or "")[:16])

con = sqlite3.connect("target/legacy-diff-capture-20261201/copy.sqlite3")
op_full, = con.execute("SELECT operation FROM article_legacy_readbacks WHERE task=8 AND result IS NULL ORDER BY asked_at DESC LIMIT 1").fetchone()
con.close()
print("op full len:", len(op_full), op_full[:20])

# run is already inserted by next. Now finish through the command proxy, the real path.
blocks = json.load(io.open("checks/frozen_blocks_3133.json", encoding="utf-8"))
obs = json.loads(json.dumps(blocks))
u = obs[33]["text"]
obs[33]["marks"] = [{"kind":"link","start":0,"end":len(u),"href":"https://t.co/redirected"}]
obs[12]["text"] = obs[12]["text"].replace("依赖", "依賴", 1)
observed = {
    "url":"https://x.com/compose/articles/edit/2126728992799731712",
    "draft_id":"2126728992799731712",
    "account":"@ymtuanlive",
    "observed_at":datetime.now(timezone.utc).isoformat().replace("+00:00","Z"),
    "title":"开源贡献者申请 Qoder 通行证：过审能拿 20,000 Credits，新户多一个月 Ultra",
    "blocks":obs,"cover":None,"images":[]
}
st, res = post(BASE+"/api/article-transport", {"action":"command","run_action":"read_legacy_draft",
    "day":"2026-11-28","task":8,"actor":"统筹",
    "command":{"step":"finish_legacy_readback","operation":op_full,"observed":observed,"cover_known":True}}, TOKEN)
print("\nfinish:", st)
if st != 200:
    print("error:", json.dumps(res, ensure_ascii=False)[:400])
else:
    diff = (res.get("submission") or {}).get("block_diff")
    if diff is None:
        print("keys:", sorted((res.get("submission") or res).keys())[:16])
    else:
        print("block_diff count:", diff["count"], "first_block:", diff["first_block"])
        for b in diff["blocks"][:4]:
            print("  块%d kind %s/%s len %d/%d text_same=%s divergence=%s marks=%d/%d" % (
                b["block"], b["actual_kind"], b["expected_kind"], b["actual_len"], b["expected_len"],
                b["text_char_for_char_same"], b["first_char_divergence"],
                len(b["actual_marks"]), len(b["expected_marks"])))
            if b["actual_marks"]:
                print("    actual marks:", json.dumps(b["actual_marks"], ensure_ascii=False)[:180])
            print("    actual excerpt:", b["actual_excerpt"][:60])
            print("    expected excerpt:", b["expected_excerpt"][:60])

con = sqlite3.connect("target/legacy-diff-capture-20261201/copy.sqlite3")
raw, = con.execute("SELECT result FROM article_legacy_readbacks WHERE operation=?", (op_full,)).fetchone()
proof2 = json.loads(raw)
print("\npersisted body_matches=%s block_diff.count=%s first=%s" % (
    proof2.get("body_matches"), (proof2.get("block_diff") or {}).get("count"), (proof2.get("block_diff") or {}).get("first_block")))
con.close()
