# -*- coding: utf-8 -*-
import os
import json, urllib.request, sqlite3, io, sys
from datetime import datetime, timezone

def post(url, payload, token=None):
    headers={"Content-Type":"application/json","Origin":"http://127.0.0.1:9998","Host":"127.0.0.1:9998"}
    if token: headers["X-YM-Extension-Pairing"]=token
    req = urllib.request.Request(url, data=json.dumps(payload).encode(), headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")

TOKEN=os.environ['YANGMAO_TEST_PAIRING_TOKEN']
BASE="http://127.0.0.1:9998"
DB="target/legacy-diff-capture-20261201/copy.sqlite3"
URL="https://qoder.com/open-source-activity"
results=[]

def check(name,cond,detail=""):
    results.append((name,cond,detail))
    print(("PASS " if cond else "FAIL ")+name+(" | "+detail if detail else ""))

def frozen():
    return json.loads(json.dumps(json.load(io.open("checks/frozen_blocks_3133.json",encoding="utf-8"))))

def observed(blocks):
    return {"url":"https://x.com/compose/articles/edit/2126728992799731712",
        "draft_id":"2126728992799731712","account":"@ymtuanlive",
        "observed_at":datetime.now(timezone.utc).isoformat().replace("+00:00","Z"),
        "title":"开源贡献者申请 Qoder 通行证：过审能拿 20,000 Credits，新户多一个月 Ultra",
        "blocks":blocks,"cover":None,"images":[]}

def plan_and_finish(blocks,label):
    req=urllib.request.Request(BASE+"/api/days/2026-11-28/role-work/8/browser")
    with urllib.request.urlopen(req,timeout=10) as r: wb=json.loads(r.read())
    aw=wb.get("article_workbench") or wb
    rev=aw.get("current_revision"); fp=aw.get("current_fingerprint")
    st,res=post(BASE+"/api/days/2026-11-28/role-work/8/browser/draft",
        {"action":"article_workbench","actor":"统筹",
         "command":{"step":"plan_legacy_readback","revision":rev,"fingerprint":fp}})
    if st!=200:
        print(label,"plan failed:",st,json.dumps(res,ensure_ascii=False)[:200]); sys.exit(1)
    st,res=post(BASE+"/api/article-transport",
        {"action":"next","engine":"chrome","capability":"article-transport-v1","version":"0.3.46","legacy_readback":True},TOKEN)
    job=res.get("job") or {}
    if job.get("action")!="read_legacy_draft":
        print(label,"next did not offer read_legacy_draft:",st,json.dumps(res,ensure_ascii=False)[:200]); sys.exit(1)
    con=sqlite3.connect(DB)
    op_full,=con.execute("SELECT operation FROM article_legacy_readbacks WHERE task=8 AND result IS NULL ORDER BY asked_at DESC LIMIT 1").fetchone()
    con.close()
    st,res=post(BASE+"/api/article-transport",{"action":"command","run_action":"read_legacy_draft",
        "day":"2026-11-28","task":8,"actor":"统筹",
        "command":{"step":"finish_legacy_readback","operation":op_full,"observed":observed(blocks),"cover_known":True}},TOKEN)
    if st!=200:
        print(label,"finish failed:",st,json.dumps(res,ensure_ascii=False)[:300]); sys.exit(1)
    con=sqlite3.connect(DB)
    raw,=con.execute("SELECT result FROM article_legacy_readbacks WHERE operation=?",(op_full,)).fetchone()
    con.close()
    return json.loads(raw)

# ---------- Case A: identical copy control ----------
p=plan_and_finish(frozen(),"A")
check("A identical-copy body_matches=true", p.get("body_matches") is True)
check("A no block_diff", p.get("block_diff") in (None,{}), repr(p.get("block_diff"))[:60])
check("A link_normalized empty", p.get("link_normalized")==[], repr(p.get("link_normalized"))[:80])

# ---------- Case B: pure platform-link equivalence (the real #8 scenario) ----------
b=frozen()
u34=b[33]["text"]
assert u34==URL and len(u34)==38
b[33]["marks"]=[{"kind":"link","start":0,"end":38,"href":URL}]
b[43]["marks"]=[{"kind":"link","start":26,"end":64,"href":URL}]
assert b[43]["text"][26:64]==URL
p=plan_and_finish(b,"B")
check("B platform-links body_matches=true", p.get("body_matches") is True)
check("B no block_diff", p.get("block_diff") in (None,{}), repr(p.get("block_diff"))[:60])
ln=p.get("link_normalized") or []
check("B link_normalized has 2 entries", len(ln)==2, json.dumps(ln,ensure_ascii=False)[:160])
check("B normalized blocks are 34 and 44", sorted(e.get("block") for e in ln)==[34,44])
m34=[e for e in ln if e.get("block")==34]
okm=bool(m34) and m34[0]["marks"][0].get("href")==URL and m34[0]["marks"][0].get("start")==0 and m34[0]["marks"][0].get("end")==38
check("B normalized evidence carries exact marks", okm)
check("B cover_only_available=true (进补封面流程)", p.get("cover_only_available") is True,
      "cover_status="+str(p.get("cover_status")))

# ---------- Case C: residual real diffs coexist with normalization ----------
c=frozen()
c[33]["marks"]=[{"kind":"link","start":0,"end":38,"href":"https://t.co/redirected"}]  # 改向: href!=文本
c[12]["text"]=c[12]["text"].replace("依赖","依賴",1)                                    # 文字差异
c[42]["marks"]=[{"kind":"bold","start":0,"end":4}]                                       # 非 link 附加标记
c[43]["marks"]=[{"kind":"link","start":26,"end":64,"href":URL}]                          # 真等价
p=plan_and_finish(c,"C")
check("C body_matches=false", p.get("body_matches") is False)
ln=p.get("link_normalized") or []
check("C normalization still recorded for block 44 only", len(ln)==1 and ln[0].get("block")==44,
      json.dumps(ln,ensure_ascii=False)[:120])
bd=p.get("block_diff") or {}
check("C block_diff present", bool(bd.get("blocks")))
blocks_in_diff=sorted(x["block"] for x in (bd.get("blocks") or []))
check("C diff blocks are 13,34,43 (44 excluded)", blocks_in_diff==[13,34,43], str(blocks_in_diff))
b34=[x for x in bd.get("blocks",[]) if x["block"]==34]
if b34:
    x=b34[0]
    check("C block34 marked text-identical", x.get("text_char_for_char_same") is True)
    check("C block34 actual marks show redirected href",
          any(m.get("href")=="https://t.co/redirected" for m in x.get("actual_marks",[])))
check("C first_block=13", bd.get("first_block")==13, str(bd.get("first_block")))

print()
failed=[r for r in results if not r[1]]
print("TOTAL %d checks, %d failed" % (len(results),len(failed)))
sys.exit(1 if failed else 0)
