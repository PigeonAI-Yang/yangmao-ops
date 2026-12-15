import sqlite3
from pathlib import Path

root = Path(r"J:\PigeonYang\yangmao-ops\petrel")
out = root / "state" / "verification" / "item309-c-e01-20261215"
out.mkdir(parents=True, exist_ok=True)
dst = out / "isolated.sqlite3"
if dst.exists():
    dst.unlink()

c = sqlite3.connect(dst)
c.executescript("""
PRAGMA journal_mode=DELETE;
CREATE TABLE IF NOT EXISTS snapshots(day TEXT NOT NULL, body TEXT NOT NULL, rev INTEGER NOT NULL, PRIMARY KEY(day,rev));
CREATE TABLE IF NOT EXISTS plan_items(plan_item_id TEXT PRIMARY KEY, business_day TEXT NOT NULL, request_key TEXT NOT NULL, created_at TEXT NOT NULL, created_by TEXT NOT NULL, current_version INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS plan_item_versions(plan_item_id TEXT NOT NULL, version INTEGER NOT NULL, event TEXT NOT NULL, snapshot TEXT NOT NULL, actor TEXT NOT NULL, reason TEXT NOT NULL, changed_at TEXT NOT NULL, PRIMARY KEY(plan_item_id,version));
INSERT INTO snapshots(day,body,rev) VALUES ('2026-12-15', json_object('date','2026-12-15','planned',1,'started',1,'facts',json_array(json_object('id','P-TEST-WH-01','title','脱敏试点事实卡','body','脱敏试点正文'))),1);
INSERT INTO plan_items(plan_item_id,business_day,request_key,created_at,created_by,current_version) VALUES ('PLAN-WH-01','2026-12-15','wh-x-01','2026-12-15T00:00:00Z','哈基米',1);
INSERT INTO plan_item_versions(plan_item_id,version,event,snapshot,actor,reason,changed_at) VALUES ('PLAN-WH-01',1,'create',json_object('request_key','wh-x-01','title','脱敏 X 稿','plan_item_id','PLAN-WH-01','plan_item_version',1,'materials',json_array('P-TEST-WH-01'),'carrier','X'),'哈基米','脱敏试点','2026-12-15T00:00:00Z');
""")
c.commit()
c.close()
print(dst)

