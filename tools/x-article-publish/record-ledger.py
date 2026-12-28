#!/usr/bin/env python3
# record-ledger.py：薄壳发布成功后落账 x_local_dispatch。
# 工作台排期行保留原 due/granted/carrier；薄壳链只是该排期的执行运输，不另立第二套发布账。
# 初次落账先写 awaiting_quote_closure，quote 钩帖闭环后由 update-quote-ledger.py 结算终态。
import sys, json, sqlite3, argparse
from datetime import datetime, timezone
from sqlite_path import shell_compatible_path

p = argparse.ArgumentParser()
p.add_argument("db")
for k in ("task","day","fact","rev","digest","draft-id","post-url","post-id","payload","outcome"):
    p.add_argument("--"+k, required=True)
a = p.parse_args()
now = datetime.now(timezone.utc).isoformat()
payload = json.load(open(a.payload, encoding="utf8"))
outcome = json.load(open(a.outcome, encoding="utf8"))
db = sqlite3.connect(shell_compatible_path(a.db))
rows = db.execute("""SELECT task,day,fact,channel,actor,account,profile,origin,due,granted,carrier
 FROM x_local_dispatch WHERE task=? OR (day=? AND fact=? AND channel='x_article')""",
 (int(a.task), a.day, a.fact)).fetchall()
if len(rows) > 1:
    raise SystemExit("ledger conflict: multiple dispatch rows match task/day/fact")
row = rows[0] if rows else None
if row and (row[0] != int(a.task) or row[1] != a.day or row[2] != a.fact or row[3] != "x_article"):
    raise SystemExit("ledger conflict: task and day/fact point at different dispatches")

if row:
    (_task, _day, _fact, _channel, actor, account, profile, origin, due, granted, old_carrier) = row
    if old_carrier != "article_workbench":
        raise SystemExit("ledger closeout conflict: existing dispatch is not a workbench schedule row")
    carrier = "article_workbench"
    payload["due_at"] = due
    payload["granted_at"] = granted
    payload["schedule_preserved"] = True
    payload["execution"] = "workbench_article_shell_auto"
    values = (int(a.rev), a.digest, f"https://x.com/compose/articles/edit/{a.draft_id}",
       "awaiting_quote_closure", now, json.dumps(payload, ensure_ascii=False), a.post_id,
       json.dumps(outcome, ensure_ascii=False), now, carrier, int(a.task))
    cur = db.execute("""UPDATE x_local_dispatch SET
      rev=?,digest=?,object=?,state=?,intent=?,payload=?,post=?,outcome=?,updated=?,carrier=?
      WHERE task=? AND state='shell_dispatching' AND intent IS NULL AND post IS NULL""", values)
    if cur.rowcount != 1:
        raise SystemExit("ledger closeout conflict: scheduled dispatch is no longer pending")
else:
    carrier = "x-article-publish-shell"
    db.execute("""INSERT INTO x_local_dispatch
     (task,day,fact,channel,rev,digest,actor,account,object,profile,origin,due,granted,state,intent,payload,post,outcome,updated,carrier)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
     (int(a.task), a.day, a.fact, "x_article", int(a.rev), a.digest, "CEO", "@ymtuanlive",
      f"https://x.com/compose/articles/edit/{a.draft_id}", "", "https://x.com",
      now, now, "awaiting_quote_closure", now, json.dumps(payload, ensure_ascii=False), a.post_id,
      json.dumps(outcome, ensure_ascii=False), now, carrier))
db.commit()
row = db.execute("select state,post,carrier from x_local_dispatch where day=? and fact=? and channel=\"x_article\"",(a.day,a.fact)).fetchone()
print("ledger:", dict(zip(("state","post","carrier"), row)))
