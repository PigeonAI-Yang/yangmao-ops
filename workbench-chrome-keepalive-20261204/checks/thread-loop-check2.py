# -*- coding: utf-8 -*-
"""Phase-2 negative-path verification against the same copy server.
Chain 1 already confirmed from phase 1 (intent rows exist). Exercises:
auto-cap, manual re-authorization lifecycle, ghost-intent protection,
multi-image capability gap, release validation, observe-flow retry semantics."""
import os
import json, sys, time
from datetime import datetime, timezone, timedelta
import requests

BASE = 'http://127.0.0.1:8899'
DAY = '2026-12-01'
TOKEN = os.environ['YANGMAO_TEST_PAIRING_TOKEN']
ACTOR = '发布'
TASK1 = 113
TASK2 = 118
SEG1B = '第二串第一段，纯文本闭环验证。'

results = []
def check(name, cond, detail=''):
    results.append((name, bool(cond)))
    print(('PASS ' if cond else 'FAIL ') + name + ('' if cond else ' -- ' + str(detail)[:240]))

def post_transport(obj, expect_ok=True):
    return requests.post(f'{BASE}/api/x-thread-transport', json=obj,
        headers={'Content-Type':'application/json','X-YM-Extension-Pairing':TOKEN}, timeout=10)

def post_business(task, action_obj):
    return requests.post(f'{BASE}/api/days/{DAY}/role-work/{task}/x-thread', json=action_obj, timeout=10)

def iso(dt):
    return dt.astimezone(timezone.utc).isoformat().replace('+00:00','Z')
def now_utc():
    return datetime.now(timezone.utc)

def poll():
    r = post_transport({"action":"next","version":"0.1.0","engine":"chrome","capability":"x-thread-transport-v1","attempt_echo":True})
    return r.json().get('job')

def finish(job, result):
    return post_transport({"action":"report","operation":job['operation'],"run_action":job['action'],"task":job['task'],
        "attempt":job['attempt'],"result":result})

# ---------- chain 2 release ----------
opens = now_utc() - timedelta(minutes=5)
closes = now_utc() + timedelta(hours=12)

# negative: publisher cannot release own task
r = post_business(TASK2, {"action":"release","actor":"发布","revision":1,"confirmed":True,
    "opens_at":iso(opens),"expires_at":iso(closes),"note":"x"})
check('publisher self-release rejected', r.status_code != 200, f'{r.status_code}')

r = post_business(TASK2, {"action":"release","actor":"统筹","revision":1,"confirmed":True,
    "opens_at":iso(opens),"expires_at":iso(closes),"note":"闭环演练放行二。"})
check('chain2 release accepted', r.status_code == 200, f'{r.status_code} {r.text[:150]}')
RID2 = r.json()['releases'][0]['id'] if r.status_code == 200 else 0
print('  chain2 release id:', RID2)

# negative: same rev with altered note rejected (no rewrite)
r = post_business(TASK2, {"action":"release","actor":"统筹","revision":1,"confirmed":True,
    "opens_at":iso(opens),"expires_at":iso(closes),"note":"改写的备注"})
check('altered re-release rejected', r.status_code != 200, f'unexpected accept')
# exact same release idempotent-accepted
r = post_business(TASK2, {"action":"release","actor":"统筹","revision":1,"confirmed":True,
    "opens_at":iso(opens),"expires_at":iso(closes),"note":"闭环演练放行二。"})
check('identical re-release tolerated', r.status_code == 200, f'{r.status_code}')

# ---------- write path auto-retry + cap ----------
job = poll()
check('chain2 seg1 thread_root offered', job is not None and job['action'] == 'thread_root' and job['task'] == TASK2, json.dumps(job)[:150] if job else 'null')
if job:
    check('job attempt 1', job['attempt'] == 1, job['attempt'])
    # fail attempt 1 without intent (transport failure)
    finish(job, {"status":"not_completed","reason":"thread_typing_incomplete","intent_recorded":False})
    job2 = poll()
    check('auto retry offered as attempt 2', job2 is not None and job2['action'] == 'thread_root' and job2['attempt'] == 2, json.dumps(job2)[:150] if job2 else 'null')
    if job2:
        finish(job2, {"status":"not_completed","reason":"composer_unconfirmed","intent_recorded":False})
        job3 = poll()
        check('cap reached -> chain2 not auto-offered (but chain1 done means null)', job3 is None or job3['operation'] != job2['operation'], json.dumps(job3)[:150] if job3 else 'null (correct)')

        # ---------- ghost-intent protection: wrong body must NOT register intent ----------
        fp = job2['packet']['fingerprint']
        bad_obs = {"account":"@ymtuanlive","url":"https://x.com/compose/post","body":"被篡改的正文","form":"thread_root",
            "observed_at":iso(now_utc()),"tab_id":4242,"document_id":"abcdef0123456789abcdef0123456789",
            "media_ids":[],"image_count":0,"loaded_image_count":0,"upload_error":False}
        r = post_transport({"action":"command","run_action":"thread_root","day":DAY,"task":TASK2,"actor":ACTOR,
            "command":{"step":"begin_root","operation":job2['operation'],"actor":ACTOR,"release_id":RID2,"revision":1,
            "fingerprint":fp,"observed":bad_obs}}, expect_ok=False)
        # require_offer: attempt rows exist but are finished -> no unfinished dispatch -> 4xx
        check('command without live offer rejected', r.status_code != 200, f'unexpected accept {r.status_code}')

        # ---------- manual re-authorization (PlanReconcile) ----------
        r = post_business(TASK2, {"action":"plan_reconcile","actor":ACTOR,"release_id":RID2,"index":1})
        check('plan_reconcile accepted', r.status_code == 200, f'{r.status_code} {r.text[:200]}')
        job4 = poll()
        check('manual recheck offered', job4 is not None and job4['action'] == 'thread_root' and job4.get('manual_recheck') is True, json.dumps(job4)[:200] if job4 else 'null')
        check('manual recheck attempt 3', job4 is not None and job4['attempt'] == 3, job4 and job4['attempt'])
        if job4:
            # now the live offer exists: ghost-intent probe with wrong body
            r = post_transport({"action":"command","run_action":"thread_root","day":DAY,"task":TASK2,"actor":ACTOR,
                "command":{"step":"begin_root","operation":job4['operation'],"actor":ACTOR,"release_id":RID2,"revision":1,
                "fingerprint":fp,"observed":bad_obs}}, expect_ok=False)
            data = None
            if r.status_code == 200:
                data = r.json()
                sub = data.get('submission', {})
                check('ghost intent refused with not_submitted', sub.get('state') == 'not_submitted' and sub.get('intent_recorded') is False, json.dumps(data)[:250])
            else:
                check('ghost intent refused with not_submitted', False, f'http {r.status_code} {r.text[:200]}')
            # correct observed -> intent registered
            good_obs = dict(bad_obs); good_obs['body'] = SEG1B
            r = post_transport({"action":"command","run_action":"thread_root","day":DAY,"task":TASK2,"actor":ACTOR,
                "command":{"step":"begin_root","operation":job4['operation'],"actor":ACTOR,"release_id":RID2,"revision":1,
                "fingerprint":fp,"observed":good_obs}}, expect_ok=False)
            check('correct evidence registers intent', r.status_code == 200 and r.json().get('submission',{}).get('intent_recorded') is True, f'{r.status_code} {r.text[:250]}')
            finish(job4, {"status":"awaiting_public_readback"})
            # manual grant consumed: no further auto thread_root for chain2 seg1
            time.sleep(0.2)
            job5 = poll()
            if job5 and job5['operation'] == job4['operation'] and job5['action'] == 'thread_root':
                check('manual grant consumed (no thread_root re-offer)', False, 're-offered')
            else:
                check('manual grant consumed (no thread_root re-offer)', True)
                # whatever came back should be thread_observe for the intent
                check('post-intent poll offers observe', job5 is not None and job5['action'] == 'thread_observe', json.dumps(job5)[:150] if job5 else 'null')
                if job5 and job5['action'] == 'thread_observe':
                    # leave it unfinished, verify no duplicate observe offer while inflight
                    job6 = poll()
                    check('inflight observe blocks duplicate', job6 is None or job6['operation'] != job5['operation'], json.dumps(job6)[:150] if job6 else 'null (correct)')
                    # observe failure once: retryable (not_completed)
                    finish(job5, {"status":"not_completed","reason":"page_not_ready"})
                    job7 = poll()
                    check('observe auto-retried once', job7 is not None and job7['action'] == 'thread_observe' and job7['attempt'] == 2, json.dumps(job7)[:150] if job7 else 'null')
                    if job7:
                        finish(job7, {"status":"not_completed","reason":"page_not_ready"})
                        job8 = poll()
                        check('observe cap reached', job8 is None or job8['operation'] != job7['operation'], json.dumps(job8)[:150] if job8 else 'null (correct)')
                        # deterministic wrong_account never retried: probe auto_retryable deterministic branch
                        # (re-plan manually for observe)
                        r = post_business(TASK2, {"action":"plan_reconcile","actor":ACTOR,"release_id":RID2,"index":1})
                        check('observe manual re-plan accepted', r.status_code == 200, f'{r.status_code} {r.text[:150]}')
                        job9 = poll()
                        check('manual observe offered', job9 is not None and job9['action'] == 'thread_observe' and job9.get('manual_recheck') is True, json.dumps(job9)[:150] if job9 else 'null')
                        if job9:
                            finish(job9, {"status":"not_completed","reason":"wrong_account"})
                            job10 = poll()
                            blocked = job10 is None or not (job10['operation'] == job9['operation'] and job10['action'] == 'thread_observe')
                            check('wrong_account observe never auto-retried', blocked, json.dumps(job10)[:150] if job10 else 'null (correct)')

fails = [x for x in results if not x[1]]
print()
print(f"{len(results)-len(fails)}/{len(results)} passed")
sys.exit(1 if fails else 0)
