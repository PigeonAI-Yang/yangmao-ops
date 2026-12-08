import json
import sqlite3
from pathlib import Path

db = Path(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
con.row_factory = sqlite3.Row


def q(sql, params=()):
    return [dict(r) for r in con.execute(sql, params).fetchall()]


def jprint(title, value):
    print(f"\n## {title}")
    print(json.dumps(value, ensure_ascii=False, indent=2, default=str))


def safe(table, cols="*", where="", order="rowid desc", limit=10):
    try:
        sql = f"select {cols} from {table} {where} order by {order} limit ?"
        return q(sql, (limit,))
    except sqlite3.Error as e:
        return {"error": str(e)}


jprint("time", q("select datetime('now') as utc_now"))

jprint(
    "browser jobs concise",
    q(
        """
        select id, day, task, rev, purpose, engine, state, due_at, claimed_at, intent_at,
               substr(coalesce(receipt,''),1,220) as receipt_head
        from browser_extension_jobs
        order by id desc limit 16
        """
    ),
)

jprint("thread releases", safe("x_thread_releases", limit=20))
jprint("thread segments", safe("x_thread_segments", limit=20))

for table in [
    "article_transport_driver",
    "article_transport_runs",
    "article_workbench_receipts",
    "article_repairs",
    "article_repair_events",
]:
    jprint(table, safe(table, limit=20))

jprint(
    "stops concise",
    q(
        """
        select number, account, task, reason, at, not_before, cleared_at,
               substr(coalesce(review,''),1,220) as review_head,
               substr(coalesce(evidence,''),1,220) as evidence_head
        from firefox_account_stops
        order by number desc limit 20
        """
    ),
)

jprint("stop scopes", safe("firefox_account_stop_scopes", limit=50))

jprint(
    "task configs rows",
    q(
        """
        select rowid, * from task_configs
        order by rowid desc limit 80
        """
    ),
)

jprint(
    "x short budget decisions",
    safe("x_short_post_budget_decisions", limit=20),
)
jprint("x local dispatch", safe("x_local_dispatch", limit=20))

con.close()
