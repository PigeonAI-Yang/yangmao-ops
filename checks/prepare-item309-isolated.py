import sqlite3
from pathlib import Path
root=Path(r"J:\PigeonYang\yangmao-ops\petrel")
out=root/"state"/"verification"/"item309-c-e01-20261215"
out.mkdir(parents=True, exist_ok=True)
src=Path(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
dst=out/"isolated.sqlite3"
if dst.exists(): dst.unlink()
ro=sqlite3.connect(f"file:{src}?mode=ro", uri=True)
backup=sqlite3.connect(dst)
ro.backup(backup)
backup.close(); ro.close()
c=sqlite3.connect(dst)
c.executescript("""
PRAGMA journal_mode=DELETE;
PRAGMA foreign_keys=OFF;
CREATE TABLE IF NOT EXISTS writing_handoff_notifications(notification_id TEXT PRIMARY KEY,handoff_id TEXT NOT NULL,action TEXT NOT NULL,recipient TEXT NOT NULL,request_key TEXT NOT NULL,target_task INTEGER,created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS writing_handoff_events(handoff_id TEXT NOT NULL,seq INTEGER NOT NULL,action TEXT NOT NULL,actor TEXT NOT NULL,revision INTEGER,request_key TEXT NOT NULL,at TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(handoff_id,seq));
CREATE TABLE IF NOT EXISTS writing_handoff_chain_steps(chain_id TEXT NOT NULL,step INTEGER NOT NULL,action TEXT NOT NULL,request_key TEXT NOT NULL,task_id INTEGER,state TEXT NOT NULL,recipient TEXT NOT NULL,created_at TEXT NOT NULL,completed_at TEXT,PRIMARY KEY(chain_id,step));
CREATE TABLE IF NOT EXISTS writing_handoff_chains(chain_id TEXT PRIMARY KEY,source_task INTEGER NOT NULL,day TEXT NOT NULL,fact TEXT NOT NULL,channel TEXT NOT NULL,revision INTEGER NOT NULL,state TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS writing_handoffs(handoff_id TEXT PRIMARY KEY,day TEXT NOT NULL,kind TEXT NOT NULL,source_task INTEGER NOT NULL,request_key TEXT NOT NULL UNIQUE,fact TEXT NOT NULL,channel TEXT NOT NULL,review_revision INTEGER NOT NULL,final_revision INTEGER,state TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
DELETE FROM browser_extension_jobs;
DELETE FROM x_post_metrics_jobs;
DELETE FROM writing_handoff_notifications;
DELETE FROM writing_handoff_events;
DELETE FROM writing_handoff_chain_steps;
DELETE FROM writing_handoff_chains;
DELETE FROM writing_handoffs;
DELETE FROM role_work_packages WHERE day='2026-12-15';
DELETE FROM role_work_events WHERE task_id IN (SELECT id FROM role_work WHERE day='2026-12-15');
DELETE FROM role_work WHERE day='2026-12-15';
DELETE FROM drafts WHERE day='2026-12-15' AND fact IN ('P-TEST-WH-01','D-20261215-9001','D-20261215-9002');
DELETE FROM draft_versions WHERE day='2026-12-15' AND fact IN ('P-TEST-WH-01','D-20261215-9001','D-20261215-9002');
DELETE FROM draft_layouts WHERE day='2026-12-15' AND fact IN ('P-TEST-WH-01','D-20261215-9001','D-20261215-9002');
DELETE FROM draft_reviews WHERE day='2026-12-15' AND fact IN ('P-TEST-WH-01','D-20261215-9001','D-20261215-9002');
DELETE FROM plan_item_links WHERE business_day='2026-12-15' AND fact IN ('P-TEST-WH-01','D-20261215-9001','D-20261215-9002');
DELETE FROM plan_items WHERE business_day='2026-12-15' AND request_key IN ('wh-x-01','wh-dup-x','wh-new-x');
DELETE FROM plan_item_versions WHERE plan_item_id IN ('PLAN-WH-01','PLAN-WH-DUP','PLAN-WH-NEW');
INSERT OR REPLACE INTO snapshots(day,body,rev) VALUES ('2026-12-15', json_object('date','2026-12-15','planned',1,'started',1,'facts',json_array(json_object('id','P-TEST-WH-01','title','脱敏试点事实卡','body','脱敏试点正文'))),1);
INSERT OR REPLACE INTO plan_items(plan_item_id,business_day,request_key,created_at,created_by,current_version) VALUES ('PLAN-WH-01','2026-12-15','wh-x-01','2026-12-15T00:00:00Z','哈基米',1);
INSERT OR REPLACE INTO plan_item_versions(plan_item_id,version,event,snapshot,actor,reason,changed_at) VALUES ('PLAN-WH-01',1,'create',json_object('request_key','wh-x-01','title','脱敏 X 稿','plan_item_id','PLAN-WH-01','plan_item_version',1,'materials',json_array('P-TEST-WH-01'),'carrier','X'),'哈基米','试点','2026-12-15T00:00:00Z');
""")
c.commit(); c.close()
print(dst)

