# -*- coding: utf-8 -*-
"""x_list_intake 全量冒烟 v2:业务日约束/身份预验/停点分级/届满结算/串行/撤销。"""
import sqlite3, json, urllib.request, urllib.error, datetime, sys

BASE = "http://127.0.0.1:8775"
bj = datetime.datetime.utcnow() + datetime.timedelta(hours=8)
shifted = bj - datetime.timedelta(hours=7, minutes=30)
DAY = shifted.date().isoformat()
print("business day:", DAY)
results = []
def report(name, ok, detail=""):
    results.append((name, ok, detail))
    print(("PASS " if ok else "FAIL ") + name + ((" :: " + str(detail)[:130]) if detail else ""))

def post(body):
    req = urllib.request.Request(BASE + "/api/x-list-intake",
        data=json.dumps(body).encode(), headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        try: return e.code, json.loads(e.read())
        except Exception: return e.code, {"raw": True}

def get(day):
    with urllib.request.urlopen(BASE + f"/api/days/{day}/x-list-intake", timeout=15) as r:
        return json.loads(r.read())

def clean():
    db = sqlite3.connect("state/scratch-verify.sqlite3")
    db.execute("INSERT OR REPLACE INTO task_configs VALUES('x_list_intake',1,'',NULL,1,'2026-11-30T00:00:00+08:00')")
    db.execute("DELETE FROM x_list_intake_jobs")
    db.execute("DELETE FROM x_list_intake_lane")
    db.commit(); db.close()

L1, L2, L3 = "2082851520417255750", "2082167563086151821", "2083262800521224237"
L4 = "2082177169078251627"
clean()

# 1. 跨业务日 grant 拒绝
st, r = post({"action": "grant", "day": "2026-11-29", "actor": "采集", "lists": [L3]})
report("跨业务日授单拒绝(昨天)", st == 409, str(r)[:110])
st, r = post({"action": "grant", "day": "2026-12-01", "actor": "采集", "lists": [L3]})
report("跨业务日授单拒绝(明天)", st == 409, str(r)[:110])

# 2. 交出清单语义
st, r = post({"action": "grant", "day": DAY, "actor": "采集"})
report("grant 缺 lists 拒绝", st == 409, str(r)[:110])
st, r = post({"action": "grant", "day": DAY, "actor": "采集", "lists": [L3]})
g = r.get("granted", [])
ok = (st == 200 and len(g) == 1 and g[0]["list_id"] == L3
      and any(s["reason"] == "not_handed_over" for s in r.get("skipped", [])))
report("指定清单授单+未指定不授", ok, f"granted={len(g)}")
job = g[0]["job_id"] if g else None

# 3. 交出依据持久化进原单(库里可查,不止当场响应)
db = sqlite3.connect("state/scratch-verify.sqlite3")
hv = db.execute("SELECT handover FROM x_list_intake_jobs WHERE id=?", (job,)).fetchone()[0]
db.close()
hv = json.loads(hv) if hv else {}
report("交出依据持久化", hv.get("specified_by") == "采集" and "at" in hv, str(hv)[:110])

# 4. claim 回执含 due_at/deadline
st, r = post({"action": "claim", "id": job})
j = r.get("job") or {}
report("claim 回执含执行窗", bool(j.get("lease")) and bool(j.get("due_at")) and bool(j.get("deadline")),
       f"due={j.get('due_at')} deadline={j.get('deadline')}")
lease = j.get("lease", "")
packet = j.get("packet") or {}

# 5. 在办时 claim 另一单被拒 + next 为空
st, r = post({"action": "next"})
report("在办时 next 空", st == 200 and r.get("job") is None, str(r)[:80])

# 6. 车道开关关闭时 claim 被拒(同事务重守)
db = sqlite3.connect("state/scratch-verify.sqlite3")
db.execute("UPDATE task_configs SET enabled=0 WHERE task='x_list_intake'")
db.commit(); db.close()
st, r = post({"action": "claim", "id": job})
report("开关关闭后 claim 拒绝", st == 409, str(r)[:100])
db = sqlite3.connect("state/scratch-verify.sqlite3")
db.execute("UPDATE task_configs SET enabled=1 WHERE task='x_list_intake'")
db.commit(); db.close()

# 7. 身份不符的 capture 不落盘(错窗口)
bad = {
  "success": True, "collected_at": datetime.datetime.utcnow().isoformat() + "Z",
  "list_url": "https://x.com/i/lists/" + L3, "final_url": "https://x.com/i/lists/" + L3,
  "count": 0, "posts": [],
  "morning": {"date": DAY, "start": "2000-01-01T07:30:00+08:00", "daily_start": packet["window"]["daily_start"],
              "end": packet["window"]["end"], "previous_receipt": None, "history_gaps_before_read": []},
  "boundary": {"until": "2000-01-01T07:30:00+08:00", "complete": False, "stop_reason": "scroll_stalled",
               "timeline_gap": False, "batches": [], "older_tail": [], "scroll_trace": [], "timeline_url_verified": True}
}
st, r = post({"action": "finish", "id": job, "lease": lease, "outcome": "capture", "capture": bad})
db = sqlite3.connect("state/scratch-verify.sqlite3")
fn = db.execute("SELECT file_name,state FROM x_list_intake_jobs WHERE id=?", (job,)).fetchone()
db.close()
report("身份不符 capture 拒绝落盘", st == 409 and fn[0] is None and fn[1] == "claimed", f"st={st} file={fn[0]}")

# 8. 正确身份的 capture 落盘,且 posts 为空 stop=empty_timeline 是真实局部结果照样保留
good = dict(bad)
good["morning"] = dict(bad["morning"])
good["morning"]["start"] = packet["window"]["start"]
good["boundary"] = dict(bad["boundary"])
good["boundary"]["until"] = packet["window"]["start"]
good["boundary"]["stop_reason"] = "empty_timeline"
st, r = post({"action": "finish", "id": job, "lease": lease, "outcome": "capture", "capture": good})
rec = r.get("receipt") or {}
import re
hashpart = (rec.get("file") or "").rsplit("-", 1)[-1].replace(".json", "")
report("正确身份 capture 落盘 hash8", st == 200 and len(hashpart) == 8, f"file={rec.get('file','')[-40:]}")
report("局部结果 stop_scope=job", rec.get("stop_scope") == "job", f"scope={rec.get('stop_scope')}")
fn_check = rec.get("file")

# 9. 30 秒间隔:刚交回后 claim 新单被拒
st, r = post({"action": "grant", "day": DAY, "actor": "采集", "lists": [L4]})
job4 = [g["job_id"] for g in r.get("granted", []) if g["list_id"] == L4][0]
st, r = post({"action": "claim", "id": job4})
report("30 秒间隔内 claim 拒绝", st == 409, str(r)[:100])

# 10. 等间隔耗尽后直接测试级别finish stop:job 级 vs account 级
import time
time.sleep(31)
st, r = post({"action": "claim", "id": job4})
j4 = r.get("job") or {}
if j4.get("lease"):
    st, r = post({"action": "finish", "id": job4, "lease": j4["lease"], "outcome": "stop",
                  "reason": "x_safety_cooldown",
                  "detail": {"network_evidence": {"http_status": 429, "endpoint": "/i/api/graphql/abc/ListLatestTweetsTimeline",
                                                  "request_type": "page_api"}}})
    rec = (r.get("receipt") or {})
    report("分页429 是 job 级", st == 200 and rec.get("stop_scope") == "job", f"scope={rec.get('stop_scope')}")
    v = get(DAY)
    report("job 级不持有车道", not v.get("lane_hold"), f"lane_hold={v.get('lane_hold')}")
else:
    report("分页429 是 job 级", False, "claim 被拒:" + str(r)[:100])
    report("job 级不持有车道", False, "同上")

# 11. account 级:x_captcha_required 持有车道,next/claim/grant 全挡
time.sleep(31)
st, r = post({"action": "grant", "day": DAY, "actor": "采集", "lists": [L1]})
job1 = [g["job_id"] for g in r.get("granted", []) if g["list_id"] == L1]
if job1:
    st, r = post({"action": "claim", "id": job1[0]})
    j1 = r.get("job") or {}
    st, r = post({"action": "finish", "id": job1[0], "lease": j1.get("lease", ""), "outcome": "stop",
                  "reason": "x_captcha_required", "detail": {}})
    rec = r.get("receipt") or {}
    v = get(DAY)
    hold = v.get("lane_hold")
    report("账户挑战持有车道", rec.get("stop_scope") == "account" and bool(hold) and hold.get("reason") == "x_captcha_required",
           f"scope={rec.get('stop_scope')} hold={str(hold)[:90]}")
    st, r = post({"action": "next"})
    report("持有时 next 空且带 lane_hold", r.get("job") is None and bool(r.get("lane_hold")), str(r)[:110])
    st, r = post({"action": "grant", "day": DAY, "actor": "采集", "lists": [L2]})
    report("持有时 grant 拒绝", st == 409, str(r)[:100])
    # clear_hold 解除
    st, r = post({"action": "clear_hold", "actor": "采集"})
    ok = st == 200 and r.get("ok") is True
    st2, r2 = post({"action": "next"})
    report("clear_hold 解除", ok, str(r)[:90])
else:
    report("账户挑战持有车道", False, "L1 未授:" + str(r.get("skipped"))[:100])

# 12. 届满结算 + 迟到交回 + revoke
st, r = post({"action": "grant", "day": DAY, "actor": "采集", "lists": [L2]})
job2 = [g["job_id"] for g in r.get("granted", []) if g["list_id"] == L2]
if job2:
    job2 = job2[0]
    time.sleep(31)
    st, r = post({"action": "claim", "id": job2})
    j2 = r.get("job") or {}
    db = sqlite3.connect("state/scratch-verify.sqlite3")
    past = (datetime.datetime.utcnow() - datetime.timedelta(hours=1)).isoformat() + "Z"
    db.execute("UPDATE x_list_intake_jobs SET deadline=? WHERE id=?", (past, job2))
    db.commit(); db.close()
    v = get(DAY)
    l2row = next((l for l in v["lists"] if l["list_id"] == L2), {}).get("job") or {}
    report("届满结算 undelivered", l2row.get("state") == "undelivered"
           and (l2row.get("receipt") or {}).get("reason") == "claim_expired_without_receipt",
           f"state={l2row.get('state')}")
    st, r = post({"action": "finish", "id": job2, "lease": j2.get("lease", ""), "outcome": "stop", "reason": "x_safety_cooldown"})
    v = get(DAY)
    l2row = next((l for l in v["lists"] if l["list_id"] == L2), {}).get("job") or {}
    late = ((l2row.get("receipt") or {}).get("late_delivery") or {})
    report("迟到交回记证据不改单", st == 200 and r.get("late") is True
           and late.get("outcome") == "stop_arrived_after_settlement" and l2row.get("state") == "undelivered",
           f"late={late.get('outcome')}")
else:
    report("届满结算 undelivered", False, "L2 未授")

# 13. revoke
st, r = post({"action": "grant", "day": DAY, "actor": "采集", "lists": ["2082167416352579643"]})
job5 = [g["job_id"] for g in r.get("granted", [])]
if job5:
    st, r = post({"action": "revoke", "id": job5[0], "actor": "采集", "reason": "测试撤销"})
    rec = r.get("receipt") or {}
    report("revoke 留痕", st == 200 and rec.get("reason") == "operator_revoked" and rec.get("revoked_by") == "采集",
           str(rec)[:110])
else:
    report("revoke 留痕", False, "job5 未授")

# 14. 幂等重交
st, r = post({"action": "finish", "id": job, "lease": lease, "outcome": "capture", "capture": good})
report("幂等重交", st == 200 and r.get("idempotent") is True, str(r)[:80])

fails = [n for n, ok, _ in results if not ok]
print()
print("TOTAL:", len(results), "PASS:", len(results) - len(fails), "FAIL:", len(fails))
if fails: print("FAILED:", fails)
sys.exit(1 if fails else 0)
