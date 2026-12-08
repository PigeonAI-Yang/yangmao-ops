import sqlite3, json
db = sqlite3.connect("file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro", uri=True)
db.row_factory = sqlite3.Row
r = db.execute("SELECT receipt FROM browser_extension_jobs WHERE id=24").fetchone()
d = json.loads(r["receipt"])
print("account:", d.get("account"))
print("body:", (d.get("body") or "")[:90])
print("body_readback match:", d.get("body_readback") if not isinstance(d.get("body_readback"), str) else (d.get("body_readback") or "")[:90])
print("image:", d.get("image_count"), d.get("image_width"), "x", d.get("image_height"), "loaded:", d.get("image_loaded"))
print("link_card_count:", d.get("link_card_count"), "| target_verified:", d.get("link_card_target_verified"))
# also verify platform evidence writeback on authorization
rows = db.execute("SELECT id, role_task, state, substr(platform_evidence,1,90) ev FROM short_schedule_authorizations ORDER BY id DESC LIMIT 3").fetchall()
for x in rows: print("auth:", dict(x))
