import sqlite3, json
db = sqlite3.connect("J:/PigeonYang/yangmao-ops/target/writeoff-20261202/state/ops.sqlite3")
db.row_factory = sqlite3.Row
# regrants ledger
rows = db.execute("SELECT * FROM browser_extension_regrants WHERE job=26").fetchall()
for r in rows: print("regrant:", {k: str(v)[:60] for k, v in dict(r).items()})
# job row now
r = db.execute("SELECT state, claimed_at, lease, receipt, due_at, deadline, intent_at, actor FROM browser_extension_jobs WHERE id=26").fetchone()
print("job26:", dict(r))
# events chain
rows = db.execute("SELECT kind, at FROM browser_extension_preparation_events WHERE job=26 ORDER BY id").fetchall()
print("events:", [(x["kind"], x["at"][:19]) for x in rows])
# auth state final
r = db.execute("SELECT state, target_at, platform_evidence FROM short_schedule_authorizations WHERE rowid=26").fetchone()
print("auth rowid26:", dict(r))
# package preserved & frozen body intact?
r = db.execute("SELECT package FROM browser_extension_jobs WHERE id=26").fetchone()
p = json.loads(r["package"])
print("frozen body intact:", len(p["body"]) > 0, "| body head:", p["body"][:40])
