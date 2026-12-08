# -*- coding: utf-8 -*-
"""Fabricate second chain (2 images in segment 2) into the existing thread-loop.sqlite3."""
import sqlite3, json, hashlib

con = sqlite3.connect('checks/thread-loop.sqlite3')
cur = con.cursor()
DAY = '2026-12-01'
FACT = 'C-20261201-THREADLOOP2'
SNOW = '2026-12-01T01:50:00.000000000+00:00'

row = cur.execute("SELECT id,mime,bytes FROM local_media WHERE day=? AND fact=? LIMIT 1", (DAY, 'C-20261201-THREADLOOP')).fetchone()
mid1, mime, blob = row
blob2 = blob + b'\x00'
mid2 = hashlib.sha256(blob2).hexdigest()
for mid, b in [(mid1, blob), (mid2, blob2)]:
    cur.execute("INSERT OR IGNORE INTO local_media(day,fact,id,mime,bytes) VALUES(?,?,?,?,?)", (DAY, FACT, mid, mime, b))

cur.execute(
    "INSERT INTO role_work(day,request_key,kind,title,brief,fact,dispatcher,assignee,recipient,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    (DAY, 'threadloop2-author', 'thread', '闭环演练串帖二撰写', '验证专用：第二段双图，验证能力边界。',
     FACT, '统筹', '写手', '统筹', 'received', SNOW))
AUTHOR_ID = cur.lastrowid
cur.execute(
    "INSERT INTO role_work(day,request_key,kind,title,brief,fact,dispatcher,assignee,recipient,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    (DAY, 'threadloop2-publish', 'publish', '闭环演练串帖二发布', '验证专用。', FACT, '统筹', '发布', '统筹', 'claimed', SNOW))
PUBLISH_ID = cur.lastrowid
print('chain2 author/publish:', AUTHOR_ID, PUBLISH_ID)

SEG1B = '第二串第一段，纯文本闭环验证。'
SEG2B = '第二串第二段，双图能力边界验证。'
body = json.dumps({"segments": [
    {"body": SEG1B, "media_ids": []},
    {"body": SEG2B, "media_ids": [mid1, mid2]},
]}, ensure_ascii=False, separators=(',', ':'))
snapshot = json.dumps({"id": FACT, "title": "闭环演练素材二", "body": "验证专用。", "evidence": "00", "links": []}, ensure_ascii=False)
cur.execute("INSERT INTO drafts(day,fact,channel,owner,fact_snapshot) VALUES(?,?,?,?,?)", (DAY, FACT, 'x_thread', 'X 写手', snapshot))
cur.execute("INSERT INTO draft_versions(day,fact,channel,rev,title,body,saved_at) VALUES(?,?,?,?,?,?,?)",
            (DAY, FACT, 'x_thread', 1, '闭环演练串帖二', body, SNOW))
cur.execute("INSERT INTO draft_reviews(day,fact,channel,rev,decision,note,reviewed_at) VALUES(?,?,?,?,?,?,?)",
            (DAY, FACT, 'x_thread', 1, 'approved', '闭环演练审定。', SNOW))
cur.execute(
    "INSERT INTO role_work_packages(task_id,seq,day,fact,channel,rev,result,artifact,delivered_at,received_by,received_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    (AUTHOR_ID, 1, DAY, FACT, 'x_thread', 1, '闭环演练交付。', '闭环演练稿件。', SNOW, '发布', SNOW))
con.commit()
con.close()
print('fabricate2 OK; publish task:', PUBLISH_ID)
print('SEG1B=', SEG1B)
print('SEG2B=', SEG2B)
print('mid1=', mid1[:16], 'mid2=', mid2[:16])
