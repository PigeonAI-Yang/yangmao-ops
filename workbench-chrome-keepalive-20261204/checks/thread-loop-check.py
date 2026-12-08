# -*- coding: utf-8 -*-
"""x-thread transport closed-loop verification against the copy-DB candidate server on 8899.
Simulates: release -> worker poll -> root write + intent -> candidate capture -> readback reconcile
-> reply write + intent -> readback reconcile -> full chain. Plus negative-shape probes.
Prints PASS/FAIL lines; exits non-zero on any failure."""
import os
import json, sys, time, hashlib
from datetime import datetime, timezone, timedelta
import requests

BASE = 'http://127.0.0.1:8899'
DAY = '2026-12-01'
TASK = 113
TOKEN = os.environ['YANGMAO_TEST_PAIRING_TOKEN']
PUBLISHER = '发布'
ACCOUNT = '@ymtuanlive'
SEG1 = '串帖闭环验证第一段。这是一段纯文本，长度适中，不含空白首尾。'
SEG2 = '串帖闭环验证第二段，携带一张已登记的原图。'
PERMA1 = 'https://x.com/ymtuanlive/status/2127400000000000001'
PERMA2 = 'https://x.com/ymtuanlive/status/2127400000000000002'

results = []
def check(name, cond, detail=''):
    results.append((name, bool(cond), detail if not cond else ''))
    print(('PASS ' if cond else 'FAIL ') + name + ('' if cond else ' -- ' + str(detail)[:240]))

def post_business(action_obj, expect=None):
    r = requests.post(f'{BASE}/api/days/{DAY}/role-work/{TASK}/x-thread', json=action_obj, timeout=10)
    return r

def post_transport(obj, token=TOKEN, expect_ok=True):
    headers = {'Content-Type': 'application/json'}
    if token:
        headers['X-YM-Extension-Pairing'] = token
    r = requests.post(f'{BASE}/api/x-thread-transport', json=obj, headers=headers, timeout=10)
    if expect_ok:
        return r
    return r

def iso(dt):
    return dt.astimezone(timezone.utc).isoformat().replace('+00:00', 'Z')

def now_utc():
    return datetime.now(timezone.utc)

# ---------- business: release ----------
opens = now_utc() - timedelta(minutes=5)
closes = now_utc() + timedelta(hours=12)
r = post_business({"action":"release","actor":"统筹","revision":1,"confirmed":True,
    "opens_at":iso(opens),"expires_at":iso(closes),"note":"闭环演练放行。"})
check('release accepted', r.status_code == 200, f'{r.status_code} {r.text[:200]}')
view = r.json() if r.status_code == 200 else {}
rels = view.get('releases', [])
check('release visible in view', len(rels) == 1 and rels[0].get('state') in ('ready_for_next_segment','waiting_window'), json.dumps(view)[:200])
RID = rels[0]['id'] if rels else 0
print('  release id:', RID, 'state:', rels[0].get('state') if rels else None)

# ---------- negative: unpaired transport rejected ----------
r = requests.post(f'{BASE}/api/x-thread-transport', json={"action":"next","version":"0.1.0","engine":"chrome","capability":"x-thread-transport-v1","attempt_echo":True}, timeout=10)
check('unpaired transport rejected', r.status_code in (401, 403), f'{r.status_code} {r.text[:150]}')

# ---------- negative: old client capability rejected ----------
r = post_transport({"action":"next","version":"0.1.0","engine":"chrome","capability":"old-cap","attempt_echo":True}, expect_ok=False)
check('old capability rejected 409', r.status_code == 409, f'{r.status_code} {r.text[:150]}')

# ---------- negative: client without attempt_echo gets nothing ----------
r = post_transport({"action":"next","version":"0.1.0","engine":"chrome","capability":"x-thread-transport-v1","attempt_echo":False})
check('no-attempt-echo client gets job null', r.status_code == 200 and r.json().get('job') is None, json.dumps(r.json())[:200])

# ---------- worker: poll -> expect thread_root ----------
r = post_transport({"action":"next","version":"0.1.0","engine":"chrome","capability":"x-thread-transport-v1","attempt_echo":True})
job = r.json().get('job')
check('next returns thread_root job', job is not None and job.get('action') == 'thread_root', json.dumps(r.json())[:200])
if job:
    check('job envelope has actor', bool(job.get('actor')), f"keys: {list(job.keys())}")
    check('job envelope has day', bool(job.get('day')), f"keys: {list(job.keys())}")
    pkt = job.get('packet', {})
    check('packet is prepare_thread_root', pkt.get('execution') == 'prepare_thread_root', pkt.get('execution'))
    check('packet body seg1 exact', pkt.get('body') == SEG1, repr(pkt.get('body'))[:100])
    check('packet index 1, parent null', pkt.get('index') == 1 and pkt.get('parent_url') is None, f"index={pkt.get('index')} parent={pkt.get('parent_url')}")
    check('packet has fact', pkt.get('fact') == 'C-20261201-THREADLOOP', pkt.get('fact'))

# ---------- negative: non-permitted command rejected ----------
if job:
    r = post_transport({"action":"command","run_action":"thread_root","day":DAY,"task":TASK,"actor":job.get('actor') or '发布',
        "command":{"step":"release","operation":job['operation'],"actor":"x"}}, expect_ok=False)
    check('non-permitted step rejected', r.status_code in (400, 403), f'{r.status_code} {r.text[:150]}')
    # wrong actor rejected
    r = post_transport({"action":"command","run_action":"thread_root","day":DAY,"task":TASK,"actor":"冒名者",
        "command":{"step":"begin_root","operation":job['operation'],"actor":"冒名者","release_id":RID,"revision":1,
        "fingerprint":"x","observed":{}}}, expect_ok=False)
    check('imposter actor rejected', r.status_code in (400, 403, 404, 409), f'{r.status_code} {r.text[:150]}')

# ---------- worker: begin_root with observed evidence ----------
ACTOR = (job or {}).get('actor') or PUBLISHER
if job:
    fp = job['packet'].get('fingerprint')
    obs = {"account":ACCOUNT,"url":"https://x.com/compose/post","body":SEG1,"form":"thread_root",
        "observed_at":iso(now_utc()),"tab_id":4242,"document_id":"abcdef0123456789abcdef0123456789",
        "media_ids":[],"image_count":0,"loaded_image_count":0,"upload_error":False}
    r = post_transport({"action":"command","run_action":"thread_root","day":DAY,"task":TASK,"actor":ACTOR,
        "command":{"step":"begin_root","operation":job['operation'],"actor":ACTOR,"release_id":RID,"revision":1,
        "fingerprint":fp,"observed":obs}}, expect_ok=False)
    ok = r.status_code == 200
    check('begin_root accepted (intent registered)', ok, f'{r.status_code} {r.text[:250]}')
    if ok:
        data = r.json()
        sub = data.get('submission', {})
        check('submission intent_recorded', sub.get('intent_recorded') is True, json.dumps(sub)[:200])
        disp = data.get('dispatch', {})
        ATTEMPT1 = disp.get('attempt_id')
        check('attempt_id issued', isinstance(ATTEMPT1, str) and len(ATTEMPT1) == 48, str(ATTEMPT1)[:60])
    else:
        ATTEMPT1 = None

    # ---------- worker: report root write complete with candidate permalink ----------
    r = post_transport({"action":"report","operation":job['operation'],"run_action":"thread_root","task":TASK,
        "attempt":job['attempt'],"result":{"status":"awaiting_public_readback","permalink":PERMA1,"note":"closed-loop"}})
    check('root write report accepted', r.status_code == 200, f'{r.status_code} {r.text[:150]}')
    # duplicate replay identical accepted
    r2 = post_transport({"action":"report","operation":job['operation'],"run_action":"thread_root","task":TASK,
        "attempt":job['attempt'],"result":{"status":"awaiting_public_readback","permalink":PERMA1,"note":"closed-loop"}})
    check('identical replay report tolerated', r2.status_code == 200, f'{r2.status_code} {r2.text[:150]}')
    # conflicting replay rejected
    r3 = post_transport({"action":"report","operation":job['operation'],"run_action":"thread_root","task":TASK,
        "attempt":job['attempt'],"result":{"status":"different","x":1}}, expect_ok=False)
    check('conflicting replay rejected', r3.status_code != 200, f'{r3.status_code}')

    # ---------- worker: poll -> expect thread_observe for seg1 ----------
    r = post_transport({"action":"next","version":"0.1.0","engine":"chrome","capability":"x-thread-transport-v1","attempt_echo":True})
    job2 = r.json().get('job')
    check('next returns thread_observe job', job2 is not None and job2.get('action') == 'thread_observe', json.dumps(r.json())[:200])
    if job2:
        pkt = job2['packet']
        check('observe packet reconcile_thread_root_only', pkt.get('execution') == 'reconcile_thread_root_only', pkt.get('execution'))
        check('observe packet candidate permalink', pkt.get('public_url') == PERMA1 and pkt.get('public_url_candidate') is True, f"url={pkt.get('public_url')} cand={pkt.get('public_url_candidate')}")
        check('observe packet carries attempt_id', pkt.get('attempt_id') == ATTEMPT1, str(pkt.get('attempt_id'))[:60])

        # ---------- worker: reconcile_segment with full readback evidence ----------
        published = now_utc()
        obsv = {"account":ACCOUNT,"body":SEG1,"permalink":PERMA1,"final_url":PERMA1,"parent_url":None,
            "published_at":iso(published),"observed_at":iso(now_utc()),"image_count":0,"loaded_image_count":0}
        r = post_transport({"action":"command","run_action":"thread_observe","day":DAY,"task":TASK,"actor":ACTOR,
            "command":{"step":"reconcile_segment","operation":job2['operation'],"actor":ACTOR,"release_id":RID,"index":1,
            "attempt_id":pkt['attempt_id'],"observation":obsv}}, expect_ok=False)
        check('reconcile_segment accepted', r.status_code == 200, f'{r.status_code} {r.text[:250]}')
        if r.status_code == 200:
            view2 = r.json()
            seg1 = view2['releases'][0]['segments'][0]['progress']
            check('seg1 confirmed with permalink', seg1 and seg1.get('state') == 'confirmed' and seg1.get('permalink') == PERMA1, json.dumps(seg1)[:200])
        r = post_transport({"action":"report","operation":job2['operation'],"run_action":"thread_observe","task":TASK,
            "attempt":job2['attempt'],"result":{"status":"completed","note":"reconciled"}})
        check('observe report accepted', r.status_code == 200, f'{r.status_code} {r.text[:150]}')

        # ---------- worker: poll -> expect segment_reply ----------
        r = post_transport({"action":"next","version":"0.1.0","engine":"chrome","capability":"x-thread-transport-v1","attempt_echo":True})
        job3 = r.json().get('job')
        check('next returns segment_reply job', job3 is not None and job3.get('action') == 'segment_reply', json.dumps(r.json())[:200])
        if job3:
            pkt = job3['packet']
            check('reply packet execution', pkt.get('execution') == 'thread_segment_reply', pkt.get('execution'))
            check('reply parent is perma1', pkt.get('parent_url') == PERMA1, str(pkt.get('parent_url')))
            check('reply body seg2 exact', pkt.get('body') == SEG2, repr(pkt.get('body'))[:100])
            media = pkt.get('media') or []
            check('reply media 1 item with href', len(media) == 1 and '/media/' in (media[0].get('href') or ''), json.dumps(media)[:150])

            # ---------- media endpoint: sha-verified bytes ----------
            mid = media[0]['id'] if media else ''
            fact = pkt.get('fact')
            url = f"{BASE}/api/x-thread-transport/media/{DAY}/{fact}/{mid}?task={TASK}&operation={job3['operation']}"
            rm = requests.get(url, headers={'X-YM-Extension-Pairing': TOKEN}, timeout=10)
            check('media endpoint serves bytes', rm.status_code == 200 and len(rm.content) > 1000, f'{rm.status_code} len={len(rm.content)}')
            if rm.status_code == 200:
                check('media bytes sha matches id', hashlib.sha256(rm.content).hexdigest() == mid, hashlib.sha256(rm.content).hexdigest()[:16])
            # media without pairing rejected
            rm2 = requests.get(url, timeout=10)
            check('media unpaired rejected', rm2.status_code in (401, 403), f'{rm2.status_code}')

            # ---------- worker: begin_reply ----------
            fp3 = pkt.get('fingerprint')
            obs3 = {"account":ACCOUNT,"url":PERMA1,"body":SEG2,"form":"thread_reply",
                "observed_at":iso(now_utc()),"tab_id":4242,"document_id":"abcdef0123456789abcdef0123456789",
                "media_ids":[mid],"image_count":1,"loaded_image_count":1,"upload_error":False}
            r = post_transport({"action":"command","run_action":"segment_reply","day":DAY,"task":TASK,"actor":ACTOR,
                "command":{"step":"begin_reply","operation":job3['operation'],"actor":ACTOR,"release_id":RID,"index":2,
                "revision":1,"fingerprint":fp3,"observed":obs3}}, expect_ok=False)
            check('begin_reply accepted (intent registered)', r.status_code == 200, f'{r.status_code} {r.text[:250]}')
            ATTEMPT2 = None
            if r.status_code == 200:
                disp = r.json().get('dispatch', {})
                ATTEMPT2 = disp.get('attempt_id')
                check('reply attempt issued', isinstance(ATTEMPT2, str), str(ATTEMPT2)[:60])
            r = post_transport({"action":"report","operation":job3['operation'],"run_action":"segment_reply","task":TASK,
                "attempt":job3['attempt'],"result":{"status":"awaiting_public_readback","permalink":PERMA2}})
            check('reply write report accepted', r.status_code == 200, f'{r.status_code}')

            # ---------- worker: poll -> observe seg2 -> reconcile ----------
            r = post_transport({"action":"next","version":"0.1.0","engine":"chrome","capability":"x-thread-transport-v1","attempt_echo":True})
            job4 = r.json().get('job')
            check('next returns observe for seg2', job4 is not None and job4.get('action') == 'thread_observe' and job4['packet'].get('index') == 2, json.dumps(r.json())[:200])
            if job4:
                pkt4 = job4['packet']
                obsv2 = {"account":ACCOUNT,"body":SEG2,"permalink":PERMA2,"final_url":PERMA2,"parent_url":PERMA1,
                    "published_at":iso(now_utc()),"observed_at":iso(now_utc()),"image_count":1,"loaded_image_count":1}
                r = post_transport({"action":"command","run_action":"thread_observe","day":DAY,"task":TASK,"actor":ACTOR,
                    "command":{"step":"reconcile_segment","operation":job4['operation'],"actor":ACTOR,"release_id":RID,"index":2,
                    "attempt_id":pkt4['attempt_id'],"observation":obsv2}}, expect_ok=False)
                check('seg2 reconcile accepted', r.status_code == 200, f'{r.status_code} {r.text[:250]}')
                if r.status_code == 200:
                    v3 = r.json()
                    rel = v3['releases'][0]
                    check('release state confirmed', rel.get('state') == 'confirmed', rel.get('state'))
                    segs = rel['segments']
                    check('both segments confirmed', all(s.get('progress') and s['progress'].get('state') == 'confirmed' for s in segs), json.dumps([s.get('progress',{}).get('state') for s in segs]))
                    check('seg2 parent chain recorded', segs[1]['progress'].get('parent_url') == PERMA1, str(segs[1]['progress'].get('parent_url')))
                r = post_transport({"action":"report","operation":job4['operation'],"run_action":"thread_observe","task":TASK,
                    "attempt":job4['attempt'],"result":{"status":"completed"}})
                check('seg2 observe report accepted', r.status_code == 200, f'{r.status_code}')

                # ---------- negative: reconcile replay conflicts rejected ----------
                obsv_bad = dict(obsv2); obsv_bad['permalink'] = 'https://x.com/ymtuanlive/status/2127400000000000099'
                obsv_bad['final_url'] = obsv_bad['permalink']
                r = post_transport({"action":"command","run_action":"thread_observe","day":DAY,"task":TASK,"actor":ACTOR,
                    "command":{"step":"reconcile_segment","operation":job4['operation'],"actor":ACTOR,"release_id":RID,"index":2,
                    "attempt_id":pkt4['attempt_id'],"observation":obsv_bad}}, expect_ok=False)
                check('perm rewriting rejected (no unfinished dispatch)', r.status_code != 200, f'unexpected accept {r.status_code}')

                # ---------- nothing further to dispatch ----------
                r = post_transport({"action":"next","version":"0.1.0","engine":"chrome","capability":"x-thread-transport-v1","attempt_echo":True})
                check('chain complete -> no further jobs', r.json().get('job') is None, json.dumps(r.json())[:200])

fails = [x for x in results if not x[1]]
print()
print(f"{len(results)-len(fails)}/{len(results)} passed")
sys.exit(1 if fails else 0)
