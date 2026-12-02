# -*- coding: utf-8 -*-
"""Phase-3: multi-image capability gap. Chain2 seg1 confirmed; seg2 has 2 media ids.
derive must skip it silently, no dispatch, and business view must not pretend progress."""
import os
import sys, time, json
from datetime import datetime, timezone
import requests

BASE = 'http://127.0.0.1:8899'
DAY = '2026-12-01'
TOKEN = os.environ['YANGMAO_TEST_PAIRING_TOKEN']
ACTOR = '发布'
TASK2 = 118
PERMA = 'https://x.com/ymtuanlive/status/2127400000000000101'
SEG1B = '第二串第一段，纯文本闭环验证。'

results = []
def check(name, cond, detail=''):
    results.append((name, bool(cond)))
    print(('PASS ' if cond else 'FAIL ') + name + ('' if cond else ' -- ' + str(detail)[:240]))

def post_transport(obj, expect_ok=True):
    return requests.post(f'{BASE}/api/x-thread-transport', json=obj,
        headers={'Content-Type':'application/json','X-YM-Extension-Pairing':TOKEN}, timeout=10)

def iso(dt):
    return dt.astimezone(timezone.utc).isoformat().replace('+00:00','Z')
def now_utc():
    return datetime.now(timezone.utc)

def poll():
    r = post_transport({"action":"next","version":"0.1.0","engine":"chrome","capability":"x-thread-transport-v1","attempt_echo":True})
    return r.json().get('job')

# finish whatever manual observe is pending for chain2 seg1: re-plan then reconcile
r = requests.post(f'{BASE}/api/days/{DAY}/role-work/{TASK2}/x-thread', json={"action":"plan_reconcile","actor":ACTOR,"release_id":2,"index":1}, timeout=10)
print('plan:', r.status_code)
job = poll()
check('observe offered for chain2 seg1', job is not None and job['action'] == 'thread_observe', json.dumps(job)[:150] if job else 'null')
if job:
    pkt = job['packet']
    obsv = {"account":"@ymtuanlive","body":SEG1B,"permalink":PERMA,"final_url":PERMA,"parent_url":None,
        "published_at":iso(now_utc()),"observed_at":iso(now_utc()),"image_count":0,"loaded_image_count":0}
    r = post_transport({"action":"command","run_action":"thread_observe","day":DAY,"task":TASK2,"actor":ACTOR,
        "command":{"step":"reconcile_segment","operation":job['operation'],"actor":ACTOR,"release_id":2,"index":1,
        "attempt_id":pkt['attempt_id'],"observation":obsv}}, expect_ok=False)
    check('chain2 seg1 reconciled', r.status_code == 200, f'{r.status_code} {r.text[:200]}')
    post_transport({"action":"report","operation":job['operation'],"run_action":"thread_observe","task":TASK2,
        "attempt":job['attempt'],"result":{"status":"completed"}})
    # now seg2 (two images) is next — must never dispatch
    offers = []
    for i in range(3):
        j = poll()
        offers.append(j)
        if j:
            finish = post_transport({"action":"report","operation":j['operation'],"run_action":j['action'],"task":j['task'],
                "attempt":j['attempt'],"result":{"status":"not_completed","reason":"should_not_happen"}})
    check('multi-image seg2 never dispatched', all(o is None for o in offers), json.dumps([o and o.get('operation') for o in offers]))
    # business view shows capability gap honestly: chain2 state should NOT be confirmed; segments show only seg1 progress
    rv = requests.get(f'{BASE}/api/days/{DAY}/role-work/{TASK2}/x-thread', timeout=10)
    v = rv.json()
    rel = v['releases'][0]
    check('view not confirmed', rel.get('state') != 'confirmed', rel.get('state'))
    segs = rel['segments']
    check('seg1 progress confirmed, seg2 untouched', segs[0]['progress'] and segs[0]['progress']['state'] == 'confirmed' and segs[1]['progress'] is None,
        json.dumps([s.get('progress') for s in segs])[:200])

fails = [x for x in results if not x[1]]
print()
print(f"{len(results)-len(fails)}/{len(results)} passed")
sys.exit(1 if fails else 0)
