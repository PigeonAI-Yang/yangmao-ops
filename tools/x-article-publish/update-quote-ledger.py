#!/usr/bin/env python3
# update-quote-ledger.py：长文初次落账后，把 quote 钩帖结果合入同一 x_local_dispatch  outcome。
# 终态只有两类：文章+钩帖齐 = published；缺一或核验未闭环 = awaiting_reconciliation（漏发/缺陷事故待裁）。
import sys, json, sqlite3, argparse, re
from datetime import datetime, timezone
from sqlite_path import shell_compatible_path

p = argparse.ArgumentParser()
p.add_argument("db")
for k in ("task","day","fact","quote"):
    p.add_argument("--"+k, required=True)
a = p.parse_args()
quote = json.load(open(a.quote, encoding="utf8"))
db = sqlite3.connect(shell_compatible_path(a.db))
row = db.execute("""SELECT outcome,post FROM x_local_dispatch
 WHERE task=? AND day=? AND fact=? AND channel='x_article'""",
 (int(a.task), a.day, a.fact)).fetchone()
if not row:
    raise SystemExit("quote ledger closeout refused: dispatch row missing")
outcome = json.loads(row[0])
post = row[1]
quote_url = quote.get("quoteUrl")
if quote_url and not re.fullmatch(r"https://x\.com/ymtuanlive/status/\d{15,20}", quote_url, re.I):
    quote_url = None
    quote = dict(quote, quoteUrl=None, invalid_quote_url=True)

if quote_url:
    qstatus, quote_complete = "published", True
elif quote.get("disabled"):
    # --no-quote 是明示跳过，不是钩帖交付完成；长文交付永远是文章+钩帖。
    qstatus, quote_complete = "disabled", False
elif quote.get("held_for_cover_defect"):
    qstatus, quote_complete = "held_for_cover_defect", False
elif quote.get("missing_copy"):
    qstatus, quote_complete = "missing_copy", False
elif not quote.get("ran"):
    qstatus, quote_complete = "not_run", False
else:
    qstatus, quote_complete = "unconfirmed", False

cover = ((outcome.get("public_media") or {}).get("cover") or "unknown")
cover_ok = cover in ("live_verified", "none", "no_cover", "not_required")
complete = quote_complete and cover_ok
if not cover_ok:
    incident = "article_cover_live_unverified"
elif not quote_complete:
    incident = "quote_hook_missing"
else:
    incident = None

outcome["quote"] = {
    "status": qstatus,
    "url": quote_url,
    "ran": bool(quote.get("ran")),
    "exit": quote.get("exit"),
    "error": quote.get("error"),
    "tail": quote.get("tail"),
    "closed_at": datetime.now(timezone.utc).isoformat(),
}
if isinstance(quote.get("readback"), dict):
    outcome["quote"]["readback"] = quote["readback"]
outcome["delivery"] = {
    "article": "published" if post else "unconfirmed",
    "quote_hook": qstatus,
    "complete": complete,
    "incident": incident,
}
state = "published" if complete else "awaiting_reconciliation"
db.execute("UPDATE x_local_dispatch SET state=?,outcome=?,updated=? WHERE task=?",
 (state, json.dumps(outcome, ensure_ascii=False), datetime.now(timezone.utc).isoformat(), int(a.task)))
db.commit()
print("quote-ledger:", {"state": state, "quote": qstatus, "incident": incident})
