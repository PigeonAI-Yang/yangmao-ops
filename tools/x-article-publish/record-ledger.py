#!/usr/bin/env python3
# record-ledger.py：薄壳发布成功后落账 x_local_dispatch（UPSERT，五行形状照 1889）。
# carrier=x-article-publish-shell 是新旧链的分界账。被 publish-article.mjs production 模式调用。
# 用法: python record-ledger.py <db> --task <n> --day <d> --fact <f> --rev <n> --digest <sha>
#        --draft-id <id> --post-url <url> --post-id <id> --payload <jsonfile> --outcome <jsonfile>
import sys, json, sqlite3, argparse
from datetime import datetime, timezone

p = argparse.ArgumentParser()
p.add_argument("db")
for k in ("task","day","fact","rev","digest","draft-id","post-url","post-id","payload","outcome"):
    p.add_argument("--"+k, required=True)
a = p.parse_args()
now = datetime.now(timezone.utc).isoformat()
payload = json.load(open(a.payload, encoding="utf8"))
outcome = json.load(open(a.outcome, encoding="utf8"))
db = sqlite3.connect(a.db)
db.execute("""INSERT INTO x_local_dispatch
 (task,day,fact,channel,rev,digest,actor,account,object,profile,origin,due,granted,state,intent,payload,post,outcome,updated,carrier)
 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
 ON CONFLICT(day,fact,channel) DO UPDATE SET
   rev=excluded.rev,digest=excluded.digest,object=excluded.object,granted=excluded.granted,
   state=excluded.state,intent=excluded.intent,payload=excluded.payload,post=excluded.post,
   outcome=excluded.outcome,updated=excluded.updated,carrier=excluded.carrier""",
 (int(a.task), a.day, a.fact, "x_article", int(a.rev), a.digest, "CEO", "@ymtuanlive",
  f"https://x.com/compose/articles/edit/{a.draft_id}", "", "https://x.com",
  now, now, "published", now, json.dumps(payload, ensure_ascii=False), a.post_id,
  json.dumps(outcome, ensure_ascii=False), now, "x-article-publish-shell"))
db.commit()
row = db.execute("select state,post,carrier from x_local_dispatch where day=? and fact=? and channel=\"x_article\"",(a.day,a.fact)).fetchone()
print("ledger:", dict(zip(("state","post","carrier"), row)))
