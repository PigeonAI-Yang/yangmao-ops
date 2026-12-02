"""Verify read-only Windows results and the actual task cards on loopback."""
from datetime import datetime
from hashlib import sha256
import json
from pathlib import Path
import sys

from playwright.sync_api import expect, sync_playwright
from operations import BIN, EDGE, port, request, server

TASKS = {"github_stars": "GitHub 星标扫描", "github_candidates": "GitHub 工具候选"}
ENDPOINT = "/api/task-admin"


def main(folder):
    number = port()
    url = f"http://127.0.0.1:{number}"
    replay = json.loads((folder/"offline-replay.json").read_text(encoding="utf-8"))
    native = {}
    rendered = {}
    with server(folder/"live-readonly.sqlite3", number):
        call = request(number)
        listing = call("GET", ENDPOINT)
        tasks = {row["id"]: row for row in listing["tasks"]}
        for name in TASKS:
            body = call("GET", f"{ENDPOINT}/{name}/external-result")
            assert body == tasks[name]["external_result"], body
            assert body["current_run"]["status"] == "completed", body
            assert body["latest_completed"]["timestamp_kind"] == "business_artifact_written", body
            assert body["current_run"]["started_at"] and body["current_run"]["exit_code"] == 0, body
            assert tasks[name]["last_actual_run"] is None and not tasks[name]["controllable"], tasks[name]
            assert datetime.fromisoformat(body["artifact_at"]) >= datetime.fromisoformat(body["current_run"]["started_at"])
            native[name] = {"external_result": body, "last_artifact": tasks[name]["last_artifact"]}
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=EDGE, headless=True)
            page = browser.new_page()
            page.route("**/*", lambda route: route.continue_() if route.request.url.startswith(url+"/") else route.abort())
            page.goto(url+"/?view=task-admin", wait_until="domcontentloaded")
            for name, label in TASKS.items():
                card = page.get_by_role("region", name=label, exact=True)
                expect(card).to_contain_text(native[name]["external_result"]["summary"])
                expect(card).to_contain_text("本轮 Windows 作业已完成")
                rendered[name] = card.inner_text()

            # Show the actual component with the real captured mid-run replay,
            # while keeping live endpoints and host files untouched.
            pending = replay["running"]
            stars = tasks["github_stars"]
            stars["external_result"] = pending
            stars["last_artifact"]["date"] = pending["artifact_date"]
            stars["reason"] = "由现有 Windows 作业执行"
            page.route(url+ENDPOINT, lambda route: route.fulfill(json=listing))
            page.reload(wait_until="domcontentloaded")
            card = page.get_by_role("region", name=TASKS["github_stars"], exact=True)
            expect(card).to_contain_text("本轮 Windows 作业运行中")
            expect(card).to_contain_text("最近已完成：更新 116 条星标记录")
            expect(card).to_contain_text("2026-11-28")
            rendered["stars_during_replay"] = card.inner_text()
            browser.close()
    evidence = {"scope":"read-only original Windows status and files; current static UI in isolated Edge",
                "binary_sha256":sha256(BIN.read_bytes()).hexdigest(), "native":native, "ui":rendered}
    target = folder/"native-product-readback.json"
    target.write_text(json.dumps(evidence, ensure_ascii=False, indent=2), encoding="utf-8")
    print(target)


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve())
