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


for table, sql in {
    "stops": "select number,reason,at,not_before,cleared_at,substr(coalesce(review,''),1,160) review from firefox_account_stops order by number desc limit 6",
    "growth_chrome_samples": "select rowid,* from growth_chrome_samples order by rowid desc limit 6",
    "growth_chrome_home": "select rowid,* from growth_chrome_home order by rowid desc limit 6",
    "growth_browser_threads": "select rowid,* from growth_browser_threads order by rowid desc limit 6",
    "growth_browser_observations": "select rowid,* from growth_browser_observations order by rowid desc limit 6",
    "relationship_follow_queue": "select rowid,* from relationship_follow_queue order by rowid desc limit 10",
    "relationship_follow_auto": "select rowid,* from relationship_follow_auto order by rowid desc limit 10",
    "relationship_follow_authorizations": "select rowid,* from relationship_follow_authorizations order by rowid desc limit 10",
    "relationship_manual_actions": "select rowid,* from relationship_manual_actions order by rowid desc limit 6",
    "relationship_observations": "select rowid,* from relationship_observations order by rowid desc limit 6",
    "growth_policy_versions": "select rowid,* from growth_policy_versions order by rowid desc limit 4",
    "task_runs_growth": "select * from task_runs where task like '%follow%' or task like '%growth%' or task like '%relationship%' order by id desc limit 8",
}.items():
    try:
        rows = q(sql)
        # Trim big json columns for readability
        for r in rows:
            for k, v in list(r.items()):
                if isinstance(v, str) and len(v) > 400:
                    r[k] = v[:400] + "…[TRUNC]"
        jprint(table, rows)
    except sqlite3.Error as e:
        jprint(table, {"error": str(e)})

con.close()
