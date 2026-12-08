# -*- coding: utf-8 -*-
import os
import json, sys
from datetime import datetime, timezone, timedelta
import requests

BASE = 'http://127.0.0.1:8899'
DAY = '2026-12-01'
TOKEN = os.environ['YANGMAO_TEST_PAIRING_TOKEN']
ACTOR = '发布'
TASK3 = 120

results = []
def check(name, cond, detail=''):
    results.append((name, bool(cond)))
    print(('PASS ' if cond else 'FAIL ') + name + ('' if cond else ' -- ' + str(detail)[:240]))

def post_transport(obj):
    return requests.post(f'{BASE}/api/x-thread-transport', json=obj,
        headers={'Content-Type':'application/json','X-YM-Extension-Pairing':TOKEN}, timeout=10)
def iso(dt):
    return dt.astimezone(timezone.utc).isoformat().replace('+00:00','Z')
def now_utc():
    return datetime.now(timezone.utc)
def poll():
    r = post_transport({"action":"next","version":"0.1.0","engine":"chrome","capability":"x-thread-transport-v1","attempt_echo":True})
    return r.json()

opens = now_utc() - timedelta(minutes=5)
closes = now_utc() + timedelta(hours=12)
r = requests.post(f'{BASE}/api/days/{DAY}/role-work/{TASK3}/x-thread', json={"action":"release","actor":"统筹","revision":1,"confirmed":True,
    "opens_at":iso(opens),"expires_at":iso(closes),"note":"闭环演练放行三。"}, timeout=10)
check('chain3 release accepted', r.status_code == 200, f'{r.status_code} {r.text[:150]}')

data = poll()
job = data.get('job')
check('chain3 root offered', job is not None and job['task'] == TASK3, json.dumps(data)[:150])
if job:
    # premature stop (before offer) rejected
    past = iso(now_utc() - timedelta(hours=1))
    r = post_transport({"action":"command","run_action":"thread_root","day":DAY,"task":TASK3,"actor":ACTOR,
        "command":{"step":"record_stop","operation":job['operation'],"reason":"rate_limit","observed_at":past,"http_status":429}})
    check('premature stop rejected', r.status_code != 200, f'unexpected accept {r.status_code}')
    # bogus reason rejected
    r = post_transport({"action":"command","run_action":"thread_root","day":DAY,"task":TASK3,"actor":ACTOR,
        "command":{"step":"record_stop","operation":job['operation'],"reason":"invented_reason","observed_at":iso(now_utc()),"http_status":429}})
    check('bogus stop reason rejected', r.status_code != 200, f'unexpected accept {r.status_code}')
    # genuine stop accepted
    r = post_transport({"action":"command","run_action":"thread_root","day":DAY,"task":TASK3,"actor":ACTOR,
        "command":{"step":"record_stop","operation":job['operation'],"reason":"rate_limit","observed_at":iso(now_utc()),"http_status":429}})
    check('genuine stop accepted', r.status_code == 200, f'{r.status_code} {r.text[:200]}')
    # finish the run honestly
    post_transport({"action":"report","operation":job['operation'],"run_action":"thread_root","task":TASK3,
        "attempt":job['attempt'],"result":{"status":"access_stop","stop":"rate_limit","stop_recorded":True}})
    # subsequent poll: lane hold visible, no dispatch
    data2 = poll()
    lane = data2.get('lane_hold')
    check('lane hold visible after stop', lane is not None and lane is not False, json.dumps(data2)[:200])
    check('no dispatch under lane hold', data2.get('job') is None, json.dumps(data2)[:150])

fails = [x for x in results if not x[1]]
print()
print(f"{len(results)-len(fails)}/{len(results)} passed")
sys.exit(1 if fails else 0)
