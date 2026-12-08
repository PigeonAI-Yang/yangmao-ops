"""Exercise checked-in role API semantics on a disposable historical copy."""
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
DAY = "2026-12-01"
FACT = "P-20261201-09"
BASE = "/api/days/" + DAY
DRAFT = f"{BASE}/drafts/{FACT}/x"
FLOW = DRAFT + "/workflow"
WORK = BASE + "/role-work"
OPEN = "/api/role-work/open"


def run(number, tokens, db):
    def request(method, path, body=None, identity=None, status=200):
        headers = {"Content-Type": "application/json"} if body is not None else {}
        if identity is not None:
            headers["Authorization"] = "Bearer " + tokens[identity]
        with closing(HTTPConnection("127.0.0.1", number, timeout=8)) as client:
            client.request(method, path, json.dumps(body).encode("utf-8") if body is not None else None, headers)
            response = client.getresponse()
            value = json.loads(response.read())
            assert response.status == status, (method, path, identity, response.status, status, value)
            return value

    def draft():
        return next(d for d in request("GET", BASE)["drafts"] if d["fact"] == FACT and d["channel"] == "x")

    def review(rev):
        return next(v for v in request("GET", FLOW)["versions"] if v["revision"] == rev)

    def task(id_):
        result = request("GET", WORK + f"/{id_}")
        return result.get("task", result)

    def assign(kind, assignee, recipient, key, fact=FACT):
        value = {"action": "assign", "kind": kind, "actor": "CEO", "assignee": assignee,
                 "recipient": recipient, "fact": fact, "request_key": key,
                 "title": f"试车 {kind} {fact}", "brief": "角色试车，不连接外部发布"}
        result = request("POST", WORK, value, "CEO")
        id_ = next(t["id"] for t in result["tasks"] if t["fact"] == fact and t["kind"] == kind)
        assert next(t for t in request("GET", WORK)["tasks"] if t["id"] == id_)["state"] == "assigned"
        return id_, value

    title = "隔离权限试车短帖"
    body = "隔离短帖正文，第一版。"
    payload = {"title": title, "body": body, "expected_revision": 0}
    request("PUT", DRAFT, payload, status=401)
    request("PUT", DRAFT, payload, "BRAND", 403)
    request("PUT", DRAFT, payload, "NOT_A_ROLE", 401)
    assert not request("GET", FLOW)["versions"]
    first = request("PUT", DRAFT, payload, "WRITER")
    assert first["revision"] == 1 and draft()["body"] == body
    payload["expected_revision"] = 1
    payload["body"] = "隔离短帖正文，第二版。\n保留换行。"
    second = request("PUT", DRAFT, payload, "WRITER")
    assert second["revision"] == 2 and draft()["body"] == payload["body"]
    request("PUT", DRAFT, {**payload,"body":"旧标签覆盖"}, "WRITER", 409)
    assert draft()["revision"] == 2 and draft()["body"] == payload["body"]
    print("存稿：无凭据/错凭据/非写手被拒；独立回读正文原样，旧版写入不覆盖")

    opinion = {"action": "record_fact_check", "revision": 2, "note": "证据时间未获独立确认，请品牌负责人核对。"}
    request("POST", FLOW, {**opinion,"revision":1}, "FACT_CHECK", 409)
    request("POST", FLOW, opinion, "CEO", 403)
    request("POST", FLOW, opinion, "FACT_CHECK")
    checked = review(2)
    assert checked["review"] is None
    assert checked["fact_check"]["actor"] == "校对" and checked["fact_check"]["note"] == opinion["note"]
    request("POST", FLOW, opinion, "FACT_CHECK")
    assert review(2) == checked
    request("POST", FLOW, {**opinion,"note":"不同内容不覆盖"}, "FACT_CHECK", 409)
    approval = {"action": "approve", "revision": 2, "note": "品牌完成终审。"}
    request("POST", FLOW, approval, "FACT_CHECK", 403)
    request("POST", FLOW, {**approval,"action":"request_changes"}, "FACT_CHECK", 403)
    request("POST", FLOW, approval, "CEO", 403)
    request("POST", FLOW, {**approval,"revision":1}, "BRAND", 409)
    assert review(2) == checked

    delivery, assignment = assign("short", "写手", "CEO", f"role-trial:{FACT}:deliver")
    request("POST", WORK, assignment, "CEO")
    request("POST", WORK, {**assignment,"request_key":"rotated-key"}, "CEO", 409)
    assert sum(t["fact"] == FACT and t["kind"] == "short" for t in request("GET", WORK)["tasks"]) == 1
    claim = {"action":"claim","id":delivery,"actor":"写手"}
    request("POST", WORK, claim, "CEO", 403)
    request("POST", WORK, claim, "WRITER")
    hand = {"action":"deliver","id":delivery,"actor":"写手","result":"交付原已审稿",
            "binding":{"fact":FACT,"channel":"x","revision":2}}
    request("POST", WORK, hand, "WRITER", 409)
    assert not task(delivery)["packages"]
    request("POST", FLOW, approval, "BRAND")
    approved = review(2)
    assert approved["review"]["decision"] == "approved" and approved["review"]["reviewed_by"] == "品牌终审"
    assert approved["fact_check"] == checked["fact_check"]
    request("POST", FLOW, approval, "BRAND")
    assert review(2) == approved
    request("POST", WORK, {**hand,"binding":{**hand["binding"],"revision":1}}, "WRITER", 409)
    request("POST", WORK, hand, "WRITER")
    delivered = task(delivery)
    assert delivered["state"] == "delivered" and len(delivered["packages"]) == 1
    package = delivered["packages"][0]
    assert (package["fact"],package["revision"],package["current"]) == (FACT,2,True)
    request("POST", WORK, hand, "WRITER")
    assert task(delivery)["packages"] == delivered["packages"]
    request("POST", WORK, {**hand,"result":"换措辞也不能生成第二包"}, "WRITER", 409)
    assert task(delivery)["packages"] == delivered["packages"]
    row = next(t for t in request("GET", OPEN)["tasks"] if t["id"] == delivery)
    assert (row["day"], row["next_role"], row["next_action"]) == (DAY, "CEO", "receive")
    receive = {"action":"receive","id":delivery,"actor":"CEO","package":package["sequence"]}
    request("POST", WORK, receive, "WRITER", 403)
    request("POST", WORK, {**receive,"package":package["sequence"]+1}, "CEO", 409)
    assert task(delivery)["state"] == "delivered"
    request("POST", WORK, receive, "CEO")
    signed = task(delivery)
    assert signed["state"] == "received" and signed["packages"][0]["received_by"] == "CEO"
    request("POST", WORK, receive, "CEO")
    assert task(delivery)["packages"] == signed["packages"]
    assert not any(t["id"] == delivery for t in request("GET", OPEN)["tasks"])
    print(f"同稿同版：{DAY} {FACT} x r2 → 校对意见（无否决权）→ 品牌终审 → CEO 签收原岗位单 #{delivery} 包 {package['sequence']}；每环节独立回读")

    publish, _ = assign("publish", "CEO", "采集", f"role-trial:{FACT}:publish")
    request("POST", WORK, {"action":"claim","id":publish,"actor":"CEO"}, "CEO")
    handoff = DRAFT + "/x-handoff/2"
    request("POST", handoff, {"action":"prepare"}, "CEO")
    assert request("GET", handoff)["receipt"]["state"] == "prepared"
    # Discard the first authorization response as if the caller didn't know the result;
    # independent GET is the ledger, not another publication attempt.
    authorize = {"action":"authorize_schedule","actor":"CEO",
                 "at":(datetime.now(timezone(timedelta(hours=8))) + timedelta(hours=4)).isoformat(timespec="seconds"),
                 "evidence":"仅副本验证入队与防重"}
    request("POST", handoff, authorize, "WRITER", 403)
    request("POST", handoff, {**authorize,"actor":"统筹"}, "CEO", 403)
    request("POST", handoff, authorize, "CEO")
    queued = request("GET", handoff)["receipt"]["dispatch_queue"]
    assert queued["state"] == "queued" and queued["intent_at"] is None and queued["publish_task"] == publish
    request("POST", handoff, authorize, "CEO")
    assert request("GET", handoff)["receipt"]["dispatch_queue"] == queued
    with closing(sqlite3.connect(db.as_uri()+"?mode=ro", uri=True)) as conn:
        assert conn.execute("SELECT id,state,intent_at FROM browser_extension_jobs WHERE task=?",(publish,)).fetchall() == [
            (queued["job_id"], "queued", None)]
    print(f"副本放行：原发布单 #{publish} 的队列 #{queued['job_id']} 唯一、无提交意图；忽略首次回执后独立回读确认，无外部提交")

    stale_fact = "P-20261201-11"
    stale_draft = f"{BASE}/drafts/{stale_fact}/x"
    first = request("PUT", stale_draft, {"title":title,"body":"原版正文","expected_revision":0}, "WRITER")
    assert first["revision"] == 1
    request("POST", stale_draft+"/workflow", {**approval,"revision":1}, "BRAND")
    stale_task, _ = assign("short","写手","CEO","stale-signoff",stale_fact)
    request("POST", WORK, {"action":"claim","id":stale_task,"actor":"写手"}, "WRITER")
    request("POST", WORK, {**hand,"id":stale_task,"binding":{"fact":stale_fact,"channel":"x","revision":1}}, "WRITER")
    old_package = task(stale_task)["packages"][0]
    request("PUT", stale_draft, {"title":title,"body":"新稿正文","expected_revision":1}, "WRITER")
    request("POST", WORK, {**receive,"id":stale_task,"package":old_package["sequence"]}, "CEO", 409)
    still_open = task(stale_task)
    assert still_open["state"] == "delivered" and still_open["packages"][0]["received_by"] is None
    print(f"陈旧签收：#{stale_task} 交付后原稿升到 r2，CEO 签收 r1 原包返回 409，原包未签收")


@contextmanager
def start_trial(binary, fixture, queue_regression=False):
    binary, fixture = (Path(p).resolve(strict=True) for p in (binary,fixture))
    if fixture.name.casefold()=="ops.sqlite3" or fixture.with_name(fixture.name+"-wal").exists():
        raise ValueError("只接受已封存的独立副本，不能使用正式库或带 WAL 的活动库")
    trial_root = ROOT / "target/role-api-trials"
    trial_root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="roles-", dir=trial_root) as temp:
        home = Path(temp)
        db = home / "trial.sqlite3"
        shutil.copyfile(fixture, db)
        (home / "docs/operations").mkdir(parents=True)
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            number = probe.getsockname()[1]
        assert number != 8774
        tokens = {role:secrets.token_hex(32) for role in ("WRITER","FACT_CHECK","BRAND","CEO","NOT_A_ROLE")}
        env = dict(os.environ, **{"YANGMAO_TRIAL_"+role:token for role,token in tokens.items() if role!="NOT_A_ROLE"})
        args = [binary, "serve", "--isolated-api", "--role-api-trial", "--daily", "--port", str(number),
                "--db", db, "--site", home, "--reader", home, "--assets", home]
        if queue_regression:
            args.append("--role-api-trial-queue-regression")
        with subprocess.Popen(args, cwd=ROOT, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                              creationflags=subprocess.CREATE_NO_WINDOW) as proc:
            try:
                for _ in range(100):
                    if proc.poll() is not None:
                        raise RuntimeError(proc.stderr.read().decode("utf-8"))
                    try:
                        with socket.create_connection(("127.0.0.1", number), timeout=.15):
                            break
                    except OSError:
                        time.sleep(.1)
                else:
                    raise RuntimeError("trial not ready")
                yield number, tokens, db
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    proc.wait(timeout=8)

def main():
    with start_trial(*sys.argv[1:3],queue_regression=True) as (number,tokens,db):
        print(f"隔离调试端口 {number}，仅历史副本，测试身份临时生成", flush=True)
        run(number,tokens,db)

if __name__ == "__main__":
    main()
