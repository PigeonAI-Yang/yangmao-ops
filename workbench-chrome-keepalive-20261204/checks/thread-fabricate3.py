# -*- coding: utf-8 -*-
"""Phase-4: record_stop evidence path. Fresh chain 3, pure text.
Covers: stop accepted after offer, lane hold on subsequent poll, premature stop rejected."""
import sqlite3, json, sys
from datetime import datetime, timezone, timedelta
import requests

# fabricate chain 3
con = sqlite3.connect('checks/thread-loop.sqlite3')
cur = con.cursor()
DAY = '2026-12-01'
FACT = 'C-20261201-THREADLOOP3'
SNOW = '2026-12-01T02:00:00.000000000+00:00'
cur.execute("INSERT INTO role_work(day,request_key,kind,title,brief,fact,dispatcher,assignee,recipient,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    (DAY, 'threadloop3-author', 'thread', '闭环演练串帖三撰写', '验证专用。', FACT, '统筹', '写手', '统筹', 'received', SNOW))
AUTHOR_ID = cur.lastrowid
cur.execute("INSERT INTO role_work(day,request_key,kind,title,brief,fact,dispatcher,assignee,recipient,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    (DAY, 'threadloop3-publish', 'publish', '闭环演练串帖三发布', '验证专用。', FACT, '统筹', '发布', '统筹', 'claimed', SNOW))
PUBLISH_ID = cur.lastrowid
SEG = '第三串第一段，纯文本停点路径验证。'
body = json.dumps({"segments":[{"body":SEG,"media_ids":[]},{"body":"第三串第二段。","media_ids":[]}]}, ensure_ascii=False, separators=(',',':'))
snapshot = json.dumps({"id":FACT,"title":"闭环演练素材三","body":"验证专用。","evidence":"00","links":[]}, ensure_ascii=False)
cur.execute("INSERT INTO drafts(day,fact,channel,owner,fact_snapshot) VALUES(?,?,?,?,?)", (DAY, FACT, 'x_thread', 'X 写手', snapshot))
cur.execute("INSERT INTO draft_versions(day,fact,channel,rev,title,body,saved_at) VALUES(?,?,?,?,?,?,?)", (DAY, FACT, 'x_thread', 1, '闭环演练串帖三', body, SNOW))
cur.execute("INSERT INTO draft_reviews(day,fact,channel,rev,decision,note,reviewed_at) VALUES(?,?,?,?,?,?,?)", (DAY, FACT, 'x_thread', 1, 'approved', '闭环演练审定。', SNOW))
cur.execute("INSERT INTO role_work_packages(task_id,seq,day,fact,channel,rev,result,artifact,delivered_at,received_by,received_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    (AUTHOR_ID, 1, DAY, FACT, 'x_thread', 1, '交付。', '稿件。', SNOW, '发布', SNOW))
con.commit()
con.close()
print('chain3 publish task:', PUBLISH_ID)
