"""Local short-post regression: plan → draft → handoff → schedule. Synthetic data only."""

import hashlib
import json
import sqlite3
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory

from operations import ROOT, expect, isolated_browser, port, render_fixture, request, server, sync_playwright

day = "2026-12-24"
api = "/api/days/" + day


def now():
    return datetime.now(timezone.utc)


def seed(c):
    with c:
        stamp = now().isoformat()
        facts = [
            dict(
                id="P-20261224-%02d" % i,
                title=f"隔离选题 {i}",
                body=f"仅限本机测试 {i}",
                summary="测试",
                source_ids=[],
                asset_links=[],
            )
            for i in range(1, 5)
        ]
        doc = dict(
            date=day,
            planned=day + "T07:30:00+08:00",
            complete=True,
            selection_allowed=True,
            collection_owner="隔离",
            facts=facts,
            counts=dict(facts=len(facts), candidates=0),
            stages=[],
            pools=[],
            candidates=[],
            inbox=[],
            work=[],
            schedule=dict(status="missing", items=[]),
            interaction=dict(status="missing", items=[]),
        )
        c.execute("insert into snapshots values(?,?,1)", (day, json.dumps(doc)))
        for i, row in enumerate(facts, 1):
            key = "fixture-%d" % i
            body = dict(
                request_key=key,
                priority="P1",
                carrier="X",
                title=row["title"],
                format="短帖",
                direction="用于本地验证",
                section="X",
                materials=[row["id"]],
                withdrawn=False,
            )
            c.execute("insert into plan_items values(?,?,?,?,?,1)", (key, day, key, stamp, "哈基米"))
            c.execute(
                "insert into plan_item_versions values(?,1,?,?,?,?,?)",
                (key, "create", json.dumps(body), "哈基米", "隔离试验", stamp),
            )
        c.execute("insert into desktop_browser_preferences values(?,?,?)", ("global", "chrome", stamp))
        c.execute(
            "insert into desktop_browser_identities values(?,?,?,?,?,?)",
            (
                "global",
                "test-instance",
                "test-profile",
                r"\\?\C:\Program Files\Google\Chrome\Application\chrome.exe",
                "yangmao-ops",
                stamp,
            ),
        )


def begin(c, call, i=1, n=3, floor=None):
    src = "P-20261224-%02d" % i
    bind = dict(plan_item_id=f"fixture-{i}", plan_item_version=1)
    slot = call("PUT", api + "/draft-slots", dict(channel="x", source_key=src, source_day=day, **bind))
    fact = slot["key"]
    path = api + "/drafts/" + fact + "/x"
    media = api + "/media/" + fact
    req = dict(title=f"测试稿 {i}", body="本机隔离试验：短帖图片顺序与回执。", expected_revision=0)
    assert "plan_item_required" in call("PUT", path, req, 409)["error"]
    assert "版本" in call("PUT", path, {**req, **bind, "plan_item_version": 2}, 409)["error"]
    ids = []
    for size in [48, 16, 32, 128][:n]:
        data = (ROOT / "desktop/icons" / ("icon-%d.png" % size)).read_bytes()
        mid = call("POST", media, data, mime="image/png")["id"]
        assert mid == hashlib.sha256(data).hexdigest()
        assert call("GET", media + "/" + mid) == data
        ids.append(mid)
    if floor is not None:
        layout = dict(cover=None, images=[], min_images=floor)
        req["expected_revision"] = call("PUT", path, {**req, **bind, "layout": layout})["revision"]
    if ids:
        call("PUT", path, {**req, **bind, "attachment_ids": [ids[0], ids[0]]}, 400)
    saved = call("PUT", path, {**req, **bind, "attachment_ids": ids})
    rev = saved["revision"]
    assert saved["attachment_ids"] == ids and rev == 1 + (floor is not None)
    if floor is not None:
        assert saved["layout"]["min_images"] == floor
    print("原稿", fact, rev, "附件", len(ids), "最低", floor, flush=True)
    handoff = path + "/writing-handoff"
    start = call("POST", handoff, dict(action="submit_saved", actor="写手", revision=rev, material_refs=[src]))
    hid = start["handoff"]["handoff_id"]
    return fact, path, req, ids, rev, hid


def deliver(c, call, fact, path, req, ids, rev, hid, via_ui=False):
    handoff = path + "/writing-handoff"

    def task(suffix):
        row = c.execute("select * from role_work where request_key=?", ("writing:" + hid + ":" + suffix,)).fetchone()
        assert row is not None, suffix
        return row

    def advance(row, op):
        actor = row["recipient" if op == "receive" else "assignee"]
        p = api + "/role-work/%d/advance-writing" % row["id"]
        return call(
            "POST",
            p,
            dict(
                action=op,
                actor=actor,
                session=f"lab-{actor}-{row['id']}",
                result="核对隔离结果",
                artifact=hid,
                binding=dict(fact=fact, channel="x", revision=rev),
                package=1,
            ),
        )

    def do(suffix, receive=False):
        row = task(suffix)
        advance(row, "claim")
        advance(row, "deliver")
        if receive:
            advance(row, "receive")

    prereq = dict(handoff_id=hid, expected_revision=rev)
    do("proof")
    call(
        "POST",
        handoff,
        dict(
            action="record_proof",
            actor="校对",
            hard_errors=[],
            fact_bottom_lines=["本地模拟"],
            scope="隔离核对",
            checked_media=ids,
            evidence_refs=["本地样本"],
            **prereq,
        ),
    )
    do("signoff")
    call("POST", path + "/workflow", dict(action="approve", actor="CEO", note="隔离样本批准", revision=rev))
    call(
        "POST",
        handoff,
        dict(
            action="sign_off",
            actor="哈基米",
            final_revision=rev,
            title=req["title"],
            body=req["body"],
            change_category="unchanged",
            basis="隔离",
            signed_scope="正文与配图",
            **prereq,
        ),
    )
    do("ceo-register", True)
    call(
        "POST",
        handoff,
        dict(
            action="ceo_register",
            actor="CEO",
            target_platform="X",
            existing_authorization="本机模拟",
            receipt_ref="CEO-TEST",
            receive_package_owner="CEO",
            **prereq,
        ),
    )
    if via_ui:
        return task("delivery")["id"]
    do("delivery", True)
    publish = task("publish")
    advance(publish, "claim")
    return publish["id"]


def schedule(c, call, i=1, n=3, floor=3):
    fact, path, req, ids, rev, hid = begin(c, call, i, n, floor)
    pub = deliver(c, call, fact, path, req, ids, rev, hid)
    short = path + "/x-handoff/" + str(rev)
    call("POST", short, dict(action="prepare"))
    decide = dict(
        action="authorize_schedule",
        actor="CEO",
        at=(now() + timedelta(days=2, minutes=i)).isoformat(),
        evidence="本机隔离测试，不外发",
    )
    call("POST", short, {**decide, "actor": "其他人"}, 409)
    if n < (floor if floor is not None else 1):
        error = call("POST", short, decide, 409)["error"]
        assert c.execute("select count(*) from short_schedule_authorizations where fact=?", (fact,)).fetchone()[0] == 0
        assert c.execute("select count(*) from browser_extension_jobs where task=?", (pub,)).fetchone()[0] == 0
        print("拒绝", error)
        return
    first = call("POST", short, decide)
    again = call("POST", short, decide)
    assert first == again
    jobs = c.execute("select * from browser_extension_jobs where task=?", (pub,)).fetchall()
    assert len(jobs) == 1
    pkg = json.loads(jobs[0]["package"])
    images = pkg.get("images", [pkg.get("media")])
    assert [r["id"] for r in images] == ids
    for r in images:
        assert hashlib.sha256(call("GET", r["href"])).hexdigest() == r["id"]
    assert jobs[0]["intent_at"] is None and jobs[0]["state"] == "queued"
    print("单次排期已核", len(images), "图，字节与次序一致")
    return pub, short, decide, first


def render(base):
    entry = """import React from 'react';
import {createRoot} from 'react-dom/client';
import {RoleWork} from './ui/role-work';
import {ShortDelivery} from './ui/short-delivery';
import {CreativePlan} from './workbench-next/creative-plan';
import './workbench-next/reference.css';
import './workbench-next/data-table.css';
import './workbench-next/workbench.css';
const focus=Number(new URLSearchParams(location.search).get('task'));
fetch('/api/days/2026-12-24').then(r=>r.json()).then(day=>{
 const draft=day.drafts[0];
 createRoot(document.getElementById('root')).render(<>
 <RoleWork date={day.date} facts={day.facts} drafts={day.drafts} focus={focus}/>
 <ShortDelivery day={day.date} fact={draft.fact} revision={draft.revision} onReady={()=>{}}/>
 <CreativePlan date={day.date}/></>);
});"""
    render_fixture(base, entry)


def exercise_roles(c, call, page, url):
    fact, path, req, ids, rev, hid = begin(c, call, 1, 3, 3)
    assert deliver(c, call, fact, path, req, ids, rev, hid, via_ui=True) == 4
    page.goto(url + "?task=4")
    t = page.locator('[data-task-id="4"]')
    role = page.get_by_label("我使用的角色名")
    role.fill("写手")

    def op(name, state):
        with page.expect_response(lambda r: r.request.method == "POST" and r.url.endswith("/4/advance-writing")) as r:
            t.get_by_role("button", name=name, exact=True).click()
        assert r.value.status == 200 and r.value.json()["role_work"]["state"] == state, (
            r.value.status,
            r.value.text()[:120],
        )

    op("领取", "claimed")
    page.reload()
    role.fill("写手")
    t.get_by_role("button", name="交付产物", exact=True).click()
    t.get_by_label("绑定已保存稿版").select_option(index=1)
    t.get_by_label("产物内容或交接说明").fill("本机合成三图稿")
    op("交给 CEO", "delivered")
    role.fill("CEO")
    op("签收", "received")
    assert c.execute("select count(*) from role_work where kind='publish'").fetchone()[0] == 1
    section = page.get_by_role("region", name="短帖交付进度")
    section.get_by_role("button", name="刷新交付进度").click()
    expect(section.get_by_role("link", name="到岗位原单办理：领取发布单")).to_have_attribute(
        "href", "/?date=2026-12-24&view=work&task=5"
    )
    print("浏览器原领取、刷新交付、CEO签收发布派单通过")
    page.goto(url + "?task=5")
    t = page.locator('[data-task-id="5"]')
    page.get_by_label("我使用的角色名").fill("CEO")
    with page.expect_response(lambda r: r.request.method == "POST" and r.url.endswith("/5/advance-writing")) as r:
        t.get_by_role("button", name="领取", exact=True).click()
    assert r.value.status == 200 and r.value.json()["role_work"]["state"] == "claimed"
    assert c.execute("select count(*) from role_work where kind='publish'").fetchone()[0] == 1
    section = page.get_by_role("region", name="短帖交付进度")
    section.get_by_role("button", name="刷新交付进度").click()
    expect(section).to_contain_text("可以登记本版交接")
    page.reload()
    page.get_by_label("操作人（记账用）").fill("CEO")
    target = page.locator('input[aria-label="排期时间"]:not(.dt-probe *)')
    expect(target).to_have_count(1)
    target.fill((datetime.now() + timedelta(days=2)).strftime("%Y-%m-%dT%H:%M"))
    with page.expect_response(
        lambda r: r.request.method == "POST" and "authorize_schedule" in (r.request.post_data or "")
    ) as r:
        page.get_by_role("button", name="排期", exact=True).click()
    assert r.value.status == 200, (r.value.status, r.value.text()[:170])
    expect(page.locator(".cp-scheduled:not(.dt-probe *)")).to_contain_text("已入队")
    assert (
        c.execute("select count(*) from browser_extension_jobs where state='queued' and intent_at is null").fetchone()[
            0
        ]
        == 1
    )


def exercise_replay(c, call):
    schedule(c, call, 2, 1, 3)
    schedule(c, call, 3, 0, None)
    schedule(c, call, 4, 1, None)
    pub, short, decide, first = schedule(c, call)
    with c:
        c.execute(
            """insert into role_work (id,day,request_key,kind,title,brief,fact,dispatcher,assignee,recipient,state,created_at)
    select -1,day,'older-version',kind,title,brief,fact,dispatcher,assignee,recipient,'received',created_at from role_work where id=?""",
            (pub,),
        )
    result = call("POST", short, decide)
    assert (
        result == first
        and c.execute("select count(*) from browser_extension_jobs where task=?", (pub,)).fetchone()[0] == 1
    )
    print("历史单重放幂等")
    call("POST", short, {**decide, "at": (now() + timedelta(days=3)).isoformat()}, 409)
    fact = short.split("/")[-4]
    choices = call("GET", api + "/draft-slots?channel=x&fact=" + fact)
    assert choices["bound_version"] == 1 and [r["plan_item_id"] for r in choices["items"]] == ["fixture-1"]


def main():
    with TemporaryDirectory(prefix="short-handoff-") as folder:
        base = Path(folder)
        render(base)
        site = base / "site"
        (site / "docs/operations").mkdir(parents=True)
        for case in ["roles", "replay"]:
            number = port()
            db = base / (case + ".sqlite3")
            with server(db, number, site=site, isolated_daily=True, assets=base), closing(sqlite3.connect(db)) as c:
                c.row_factory = sqlite3.Row
                seed(c)
                call = request(number)
                if case == "replay":
                    exercise_replay(c, call)
                else:
                    with sync_playwright() as pw:
                        browser, page, url = isolated_browser(pw, number)
                        try:
                            exercise_roles(c, call, page, url)
                        finally:
                            browser.close()


if __name__ == "__main__":
    main()
