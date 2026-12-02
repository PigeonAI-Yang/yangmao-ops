"""Verify the real publication receipts through the timeline API and Edge."""
from pathlib import Path
from tempfile import mkdtemp
import argparse
import json
import sqlite3

from playwright.sync_api import expect, sync_playwright
from operations import ROOT, isolated_browser, port, request
from role_versions import local_server


def verify(number):
    read = request(number)
    days = read("GET", "/api/timeline")
    events = {r["url"]:r for day in days for r in day["publications"]}
    expected = {
        "https://www.bilibili.com/video/BV1841tztEE3/": ("bilibili", "2026-11-27T14:27:10Z"),
        "https://x.com/ymtuanlive/status/2126322833676792270": ("x", "2026-11-27T14:30:43Z"),
    }
    for url, (platform, time) in expected.items():
        event = events[url]
        assert "TypingMind 买断四折" in event["title"]
        assert (event["platform"], event["kind"], event["day"], event["published_at"]) == (
            platform, "video", "2026-11-27", time)
    assert len(events) == sum(len(d["publications"]) for d in days)
    scheduled = [r for d in days for r in d["schedule"]["items"] if r["id"] in ("6", "7")]
    assert {r["id"] for r in scheduled} == {"6", "7"}
    assert all(r["at"] and "published_at" not in r for r in scheduled)
    assert all(r.get("archive_only",True) is True for r in scheduled)
    assert "PigeonYang" not in json.dumps(days)
    with sync_playwright() as pw:
        browser, page, base = isolated_browser(pw, number)
        try:
            page.goto(base+"?date=2026-11-28&view=timeline")
            expect(page.get_by_role("heading",name="时间线",exact=True)).to_be_visible()
            zoom=page.get_by_role("slider",name="时间尺度",exact=False)
            expect(zoom).to_be_visible()
            bands=page.locator(".tl-dayband-label")
            expect(bands).to_have_count(7)
            dates=bands.all_text_contents()
            height=page.locator(".tl-body").evaluate("(el) => el.getBoundingClientRect().height")
            zoom.focus()
            zoom.press("ArrowRight")
            assert page.locator(".tl-body").evaluate("(el) => el.getBoundingClientRect().height") > height
            assert bands.all_text_contents()==dates
            expect(page.get_by_text("旧排期 · 仅留档",exact=True).first).to_be_visible()
            for url in expected:
                card = page.get_by_role("button", name=events[url]["title"], exact=False)
                expect(card).to_have_count(1)
                card.scroll_into_view_if_needed()
                card.click()
                expect(card.get_by_role("link",name="打开原帖",exact=False)).to_have_attribute("href",url)
        finally:
            browser.close()
    return {"business_days":len(days),"observed_publications":len(events),
            "typingmind":[events[u] for u in expected],"schedule_6_7_separate":True,"edge":True}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port",type=int)
    args = parser.parse_args()
    sample = Path(mkdtemp(prefix="timeline-",dir=ROOT/"state"))
    if args.port:
        result = verify(args.port)
    else:
        db = sample/"timeline.sqlite3"
        with sqlite3.connect((ROOT/"state/ops.sqlite3").as_uri()+"?mode=ro",uri=True) as origin, sqlite3.connect(db) as copy:
            origin.backup(copy)
        number = port()
        with local_server(db,number):
            result = verify(number)
    proof = sample/"verification.json"
    proof.write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf-8")
    print(proof)
