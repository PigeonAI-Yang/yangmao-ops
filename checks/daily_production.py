"""Exercise signed-package import, role handoff and conflict recovery on loopback."""

import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from operations import expect, isolated_browser, port, render_fixture, request, server, sync_playwright

DAY = "2026-12-24"
API = f"/api/days/{DAY}/daily-production"
EDIT = "剪辑师"
DESIGN = "平面设计师"


def package():
    def ref(name):
        return {"path": name, "sha256": hashlib.sha256(name.encode()).hexdigest()}

    names = "口播 繁体口播 屏显 繁体屏显 封面文字 繁体封面 简介 素材清单 标题-B站 X视频帖"
    return dict(
        day=DAY, approval="隔离签发", revision="daily-v4", signoff="隔离重签",
        files={name: ref(name) for name in names.split()},
        shots=[
            dict(section=part, line=f"文案 {index}", label=f"{part}-{index}", image=ref(f"{part}-{index}.png"))
            for part, count in [("主线", 6), ("工具", 7), ("社区", 7)] for index in range(count)
        ],
    )


def exercise(page, call):
    def step(n):
        expect(page.get_by_text(f"步骤 {n} ·")).to_be_visible()
        return call("GET", API)

    def upload(editor, part):
        editor.get_by_label("选择该产物的真实文件").set_input_files(
            dict(name=part + ".txt", mimeType="text/plain", buffer=part.encode())
        )
        editor.get_by_label("检查证据").fill("本地核对 " + part)

    pack = package()
    page.get_by_text("从真实签发包建单").click()
    source = page.locator('input[accept*="application/json"]')
    source.set_input_files(dict(name="pack.json", mimeType="application/json", buffer=json.dumps(pack).encode()))
    expect(page.locator('input[accept="image/*"]')).to_have_count(20)
    page.get_by_text("建单并派设计与剪辑").click()
    s = step(1)
    assert s["package"] == pack and len(s["tasks"]) == 2
    editor = page.locator(".dp-role").filter(has_text=EDIT)
    editor.get_by_label("我的办理会话").fill("edit-1")
    editor.get_by_role("button", name="领取", exact=True).click()
    step(2)
    upload(editor, "配音对齐")
    editor.get_by_text("登记检查点 配音对齐").click()
    s = step(3)
    button = editor.get_by_role("button", name="登记检查点 画面")
    expect(button).to_be_disabled()
    upload(editor, "画面")
    claim = dict(action="claim", actor=DESIGN, role=DESIGN, task_id=s["tasks"][DESIGN]["id"],
                 request_key="design-1", expected_seq=3, session="design")
    assert call("POST", API, claim)["seq"] == 4
    button.click()
    s = step(4)
    assert "画面" not in s["outputs"]
    expect(editor.get_by_role("alert")).to_contain_text("进度已变化")
    expect(button).to_be_enabled()
    button.click()
    s = step(5)
    assert s["outputs"]["画面"]["file"]["sha256"] == hashlib.sha256("画面".encode()).hexdigest()
    expect(editor.get_by_label("检查点产物")).to_have_value("简体标准")
    expect(editor.get_by_label("检查证据")).to_have_value("")
    expect(editor.get_by_label("选择该产物的真实文件")).to_have_value("")


def main():
    with TemporaryDirectory(prefix="daily-production-") as folder:
        base = Path(folder)
        site = base / "site"
        (site / "docs/operations").mkdir(parents=True)
        render_fixture(base, """import React from 'react';
import {createRoot} from 'react-dom/client';
import {DailyProduction} from './workbench-next/daily-production';
import './workbench-next/daily-production.css';
createRoot(document.getElementById("root")).render(<DailyProduction date="2026-12-24"/>);""")
        number = port()
        with server(base / "isolated.db", number, site=site, isolated_daily=True, assets=base), sync_playwright() as pw:
            browser, page, url = isolated_browser(pw, number)
            try:
                page.goto(url)
                exercise(page, request(number))
            finally:
                browser.close()
    print("Daily production: complete manifest, checkpoint selection, cross-role refresh and manual retry passed")


if __name__ == "__main__":
    main()
