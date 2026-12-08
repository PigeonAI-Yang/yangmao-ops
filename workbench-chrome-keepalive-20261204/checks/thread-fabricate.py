# -*- coding: utf-8 -*-
"""Fabricate a complete x_thread draft chain in a copy DB for closed-loop verification.
Writes only into checks/thread-loop.sqlite3 (copied from the production backup copy)."""
import sqlite3, json, hashlib, shutil, os

SRC = 'checks/copy-409-fresh.sqlite3'
DST = 'checks/thread-loop.sqlite3'
if os.path.exists(DST):
    os.remove(DST)
shutil.copyfile(SRC, DST)

con = sqlite3.connect(DST)
cur = con.cursor()

DAY = '2026-12-01'
FACT = 'C-20261201-THREADLOOP'
SNOW = '2026-12-01T01:40:00.000000000+00:00'

# --- media: reuse real image bytes from an existing local_media row (genuine image bytes, id=sha256) ---
row = cur.execute("SELECT day,fact,id,mime,bytes FROM local_media WHERE mime IN ('image/png','image/jpeg','image/webp') AND length(bytes)>1000 LIMIT 1").fetchone()
assert row, "no usable media in copy"
_, _, mid, mime, blob = row
assert hashlib.sha256(blob).hexdigest() == mid, "media id is not sha256 of bytes (unexpected)"
cur.execute("INSERT INTO local_media(day,fact,id,mime,bytes) VALUES(?,?,?,?,?)", (DAY, FACT, mid, mime, blob))
MEDIA_ID = mid
print('media id:', mid[:16], 'mime:', mime, 'bytes:', len(blob))

# --- author task (kind=thread) ---
cur.execute(
    "INSERT INTO role_work(day,request_key,kind,title,brief,fact,dispatcher,assignee,recipient,state,created_at) "
    "VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    (DAY, 'threadloop-author', 'thread', '闭环演练串帖撰写', '验证专用：两段串帖，一段纯文一段单图。',
     FACT, '统筹', '写手', '统筹', 'received', SNOW))
AUTHOR_ID = cur.lastrowid
print('author task id:', AUTHOR_ID)

# --- publish task ---
cur.execute(
    "INSERT INTO role_work(day,request_key,kind,title,brief,fact,dispatcher,assignee,recipient,state,created_at) "
    "VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    (DAY, 'threadloop-publish', 'publish', '闭环演练串帖发布', '验证专用：服务端端到端闭环，不发实帖。',
     FACT, '统筹', '发布', '统筹', 'claimed', SNOW))
PUBLISH_ID = cur.lastrowid
print('publish task id:', PUBLISH_ID)

# --- drafts + version ---
SEG1 = '串帖闭环验证第一段。这是一段纯文本，长度适中，不含空白首尾。'
SEG2 = '串帖闭环验证第二段，携带一张已登记的原图。'
body = json.dumps({"segments": [
    {"body": SEG1, "media_ids": []},
    {"body": SEG2, "media_ids": [MEDIA_ID]},
]}, ensure_ascii=False, separators=(',', ':'))
snapshot = json.dumps({"id": FACT, "title": "闭环演练素材", "body": "验证专用素材快照。", "evidence": "00", "links": []}, ensure_ascii=False)
cur.execute("INSERT INTO drafts(day,fact,channel,owner,fact_snapshot) VALUES(?,?,?,?,?)", (DAY, FACT, 'x_thread', 'X 写手', snapshot))
cur.execute("INSERT INTO draft_versions(day,fact,channel,rev,title,body,saved_at) VALUES(?,?,?,?,?,?,?)",
            (DAY, FACT, 'x_thread', 1, '闭环演练串帖', body, SNOW))
cur.execute("INSERT INTO draft_reviews(day,fact,channel,rev,decision,note,reviewed_at) VALUES(?,?,?,?,?,?,?)",
            (DAY, FACT, 'x_thread', 1, 'approved', '闭环演练审定。', SNOW))

# --- package: signed by publisher (received_by=发布, rev=max rev) ---
cur.execute(
    "INSERT INTO role_work_packages(task_id,seq,day,fact,channel,rev,result,artifact,delivered_at,received_by,received_at) "
    "VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    (AUTHOR_ID, 1, DAY, FACT, 'x_thread', 1, '闭环演练交付。', '闭环演练稿件。', SNOW, '发布', SNOW))

# --- task switch on ---
cur.execute("INSERT INTO task_configs(task,enabled,at,weekday,version,effective_at) VALUES('x_thread_local_dispatch',1,'',NULL,1,?)",
            ('2026-12-01T09:40:00+08:00',))

con.commit()
con.close()
print('fabricated OK ->', DST)
print('SEG1=', SEG1)
print('SEG2=', SEG2)
