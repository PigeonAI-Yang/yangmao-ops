"""Read the real November 28 archive through the CLI and an isolated Edge."""

from pathlib import Path
import json
import shutil
import socket
import subprocess
import tempfile
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
EXE = ROOT / "target/debug/yangmao-ops.exe"
EDGE = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")
DAY = "2026-11-28"
FACT = "P-20261128-01"


def call(*args):
    result = subprocess.run([EXE, *args, "--date", DAY], cwd=ROOT, check=True, capture_output=True,
                            text=True, encoding="utf-8", timeout=20)
    return json.loads(result.stdout)


def read(url, **headers):
    with urlopen(Request(url, headers=headers), timeout=3) as reply:
        return json.load(reply)


def main():
    state = ROOT / "state"
    state.mkdir(exist_ok=True)
    sample = Path(tempfile.mkdtemp(prefix="replay-", dir=state))
    db = sample / "replay.sqlite3"
    initial = call("import", "--db", str(db))
    repeated = call("import", "--db", str(db))
    assert initial["changed"] and initial["revision"] == repeated["revision"] == 1 and not repeated["changed"]
    assert initial["counts"]["pools_complete"] and initial["counts"]["x_count_complete"]
    assert [initial["counts"][key] for key in ("x_unique_observed", "candidates", "facts")] == [499, 42, 9]
    old = call("morning", "status", "--db", str(db))
    assert old["state"] == "legacy_observed"

    missing_site = sample / "missing-community"
    pool = missing_site / "docs/operations/sources/pool"
    pool.mkdir(parents=True)
    original = ROOT.parent / "yangmao-web/docs/operations/sources/pool" / f"{DAY}.md"
    shutil.copyfile(original, pool / original.name)
    less = call("import", "--db", str(sample / "missing.sqlite3"), "--site", str(missing_site))
    assert not less["counts"]["pools_complete"] and less["counts"]["candidates"] == 18
    assert not less["counts"]["x_count_complete"]

    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = str(probe.getsockname()[1])
    base = f"http://127.0.0.1:{port}"
    endpoint = f"{base}/api/days/{DAY}"
    with subprocess.Popen([EXE, "serve", "--db", str(db), "--port", port], stdout=subprocess.DEVNULL,
                          stderr=subprocess.PIPE, cwd=ROOT, creationflags=subprocess.CREATE_NO_WINDOW) as server:
        try:
            for _ in range(30):
                try:
                    actual = read(endpoint)
                    break
                except OSError:
                    time.sleep(0.2)
            else:
                raise AssertionError("read-only API did not start")
            try:
                read(endpoint, Host=f"untrusted.test:{port}")
                raise AssertionError("unexpected Host served private data")
            except HTTPError as e:
                assert e.code == 403
            today = call("today", "--port", port)
            assert today["counts"] == actual["counts"]
            assert today["planned"].endswith("07:30:00+08:00") and "07:42:08" in today["started"]
            assert len(today["stages"]) == 13 and today["complete"] is False
            assert [(p["id"], p["count"]) for p in today["pools"]] == [("主池", 18), ("社区工具池", 24)]
            assert any(s["id"] == "W2" and s["status"] == "complete" for s in today["stages"])
            linux = next(s for s in today["stages"] if s["id"] == "linux-do-welfare")
            assert linux["status"] == "access_stop" and linux["evidence"]
            assert actual["schedule"]["items"] and actual["interaction"]["items"]
            assert any("#74" in row["summary"] for row in actual["work"])
            assert len(actual["inbox"]) >= 3

            with sync_playwright() as p:
                browser = p.chromium.launch(executable_path=EDGE, headless=True, args=["--disable-background-networking"])
                try:
                    context = browser.new_context(viewport={"width": 1240, "height": 850})
                    context.route("**/*", lambda route: route.continue_() if route.request.url.startswith(base + "/") else route.abort())
                    page = context.new_page()
                    errors = []
                    page.on("pageerror", lambda error: errors.append(str(error)))
                    page.goto(f"{base}/?date={DAY}")
                    expect(page.locator(".metrics strong").nth(0)).to_have_text("499")
                    expect(page.locator(".metrics strong").nth(1)).to_have_text("42")
                    expect(page.locator(".metrics strong").nth(2)).to_have_text("9")
                    expect(page.get_by_text("07:42:08", exact=True)).to_be_visible()
                    page.screenshot(path=sample / "today.png")
                    with page.expect_popup() as opened:
                        page.locator(".rows li").filter(has_text="Linux DO 福利羊毛").get_by_role("link").click()
                    raw = opened.value
                    raw.wait_for_load_state()
                    assert linux["evidence"] in raw.url and "linux.do" in raw.locator("body").inner_text()
                    raw.close()

                    page.get_by_role("button", name="收件箱").click()
                    page.get_by_role("button", name=FACT, exact=True).click()
                    expect(page.get_by_role("heading", name="网站草稿")).to_be_visible()
                    page.get_by_label("标题", exact=True).fill("网站：Qoder 资格与申请路线")
                    page.get_by_label("正文", exact=True).fill("网站草稿演练，来源是 P-20261128-01，本地保存。")
                    page.get_by_role("button", name="保存本地草稿").click()
                    expect(page.get_by_role("status")).to_have_text("已保存 · 第 1 版")
                    page.get_by_role("button", name="X", exact=True).click()
                    page.get_by_label("标题", exact=True).fill("X：开源贡献者怎么申请 Qoder")
                    page.get_by_label("正文", exact=True).fill("X 草稿演练，切入点是判断自己是否符合资格。")
                    page.get_by_role("button", name="保存本地草稿").click()
                    expect(page.get_by_role("status")).to_have_text("已保存 · 第 1 版")
                    page.get_by_role("button", name="网站", exact=True).click()
                    page.get_by_label("正文", exact=True).fill("网站第二版：确认项目和申请条件后再申请。")
                    page.get_by_role("button", name="保存本地草稿").click()
                    expect(page.get_by_role("status")).to_have_text("已保存 · 第 2 版")
                    page.close()
                    drafts = call("drafts", "--port", port)
                    assert [(d["channel"], d["revision"]) for d in drafts] == [("web", 2), ("x", 1)]
                    assert all(d["source"]["id"] == FACT and d["source"]["body"] for d in drafts)
                    reopened = context.new_page()
                    reopened.goto(base)
                    expect(reopened.locator(".metrics strong").first).to_have_text("499")
                    reopened.get_by_role("button", name="收件箱").click()
                    expect(reopened.get_by_text("网站编辑 · 第 2 版")).to_be_visible()
                    expect(reopened.get_by_text("X 写手 · 第 1 版")).to_be_visible()
                    assert not errors, errors
                finally:
                    browser.close()
            receipt = {"initial":initial, "repeat":repeated, "missing_pool":less, "legacy":old,
                       "stages":[{"id":s["id"],"status":s["status"]} for s in today["stages"]],
                       "drafts":[{k:d[k] for k in ("fact","channel","title","revision","owner")} for d in drafts],
                       "launch":{"planned":today["planned"],"started":today["started"]},
                       "ledgers":{"schedule":len(actual["schedule"]["items"]),"interactions":len(actual["interaction"]["items"])},
                       "readback":{"cli_api":True,"edge":True,"clicked_original":True,"unexpected_host_denied":True}}
            dest = sample / "replay-receipt.json"
            dest.write_text(json.dumps(receipt, ensure_ascii=False, indent=2), encoding="utf-8")
            print(dest)
            print(json.dumps(receipt["readback"]))
        finally:
            server.terminate()
            server.wait(timeout=10)


if __name__ == "__main__":
    main()
