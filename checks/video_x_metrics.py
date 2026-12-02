"""One real workbench clock in an isolated database; Firefox reads loopback only."""
from contextlib import contextmanager, ExitStack
from datetime import datetime, timedelta
from hashlib import sha256
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import shutil
import sqlite3
import subprocess
from tempfile import mkdtemp
from threading import Thread
import time

from firefox_draft import FIREFOX, listener, wait_for
from operations import ASSETS, BIN, CN, ROOT, SITE, port
from video_live_clock import BACKEND, BV, TASKS, UID, URL, configure

ACCOUNT = "@ymtuanlive"
TYPING = "2126322833676792270"
MAGI = "2125608220341448999"
EPISODES = {
    TYPING: ("2026-11-27", "2026-11-27T14:30:43.000Z"),
    MAGI: ("2026-11-25", "2026-11-25T15:11:06.000Z"),
}


def post(work):
    return f"https://x.com/ymtuanlive/status/{work}"


@contextmanager
def serve(db, origin, site, clock):
    number = port()
    flags = ["--video-live-clock"] if clock else []
    with subprocess.Popen([BIN, "serve", "--daily", "--db", db, "--port", str(number),
                           "--site", site, "--assets", ASSETS, "--video-x-live",
                           "--firefox-observer", FIREFOX, "--firefox-fixture-origin", origin, *flags],
                          cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                          creationflags=subprocess.CREATE_NO_WINDOW) as process:
        try:
            wait_for(lambda: listener(number) or process.poll() is not None)
            if process.poll() is not None:
                raise AssertionError(process.stderr.read().decode("utf-8", errors="replace"))

            def call(verb, path, body=None, status=200):
                conn = HTTPConnection("127.0.0.1", number, timeout=30)
                try:
                    payload = json.dumps(body).encode() if body is not None else None
                    conn.request(verb, path, payload, {"Content-Type": "application/json",
                                 "Origin": f"http://127.0.0.1:{number}"})
                    response = conn.getresponse()
                    data = response.read()
                    assert response.status == status, (verb, path, response.status, data[:2000])
                    return json.loads(data) if response.getheader("Content-Type", "").startswith("application/json") else data
                finally:
                    conn.close()
            yield call
        finally:
            process.terminate()
            process.wait(timeout=12)


def configure_x(db, profile, prefs):
    profile.mkdir()
    (profile / "prefs.js").touch()
    (profile / "user.js").write_bytes(prefs)
    subprocess.run([BIN, "browser-work", "configure", "--lane", "x-metrics", "--account",
                    ACCOUNT, "--profile", profile, "--db", db],
                   cwd=ROOT, capture_output=True, check=True, timeout=15)


def main():
    folder = Path(mkdtemp(prefix="video-x-metrics-", dir=ROOT / "state"))
    db = folder / "workbench.sqlite3"
    negative = folder / "negative.sqlite3"
    site = folder / "site"
    originals = [
        "src/data/published-videos.ts",
        "docs/operations/runs/2026-11-26/x-close-1900-magi-detail.json",
        "docs/operations/runs/2026-11-27/x-close-2345-typingmind-detail.json",
    ]
    for name in originals:
        dest = site / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(SITE / name, dest)
    assert not list(site.rglob("*analytics.json"))
    with sqlite3.connect(f"{(ROOT / 'state/ops.sqlite3').as_uri()}?mode=ro", uri=True) as production:
        stop = production.execute("""SELECT number,account,task,reason,evidence,at,not_before,cleared_at,review
             FROM firefox_account_stops WHERE number=1 AND account=?""", (ACCOUNT,)).fetchone()
    assert stop and stop[3] == "rate_limit" and stop[7] is None, stop

    profile = folder / "shared-profile"
    configure(db, profile)
    prefs = (profile / "user.js").read_bytes()
    configure_x(db, folder / "registered-x-profile", prefs)
    configure_x(negative, folder / "negative-profile", prefs)
    visits = []
    mode = "normal"

    class Page(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == BACKEND:
                visits.append({"platform": "bilibili", "at": datetime.now(CN).isoformat(), "path": self.path})
                html = f"""<header><a href="https://space.bilibili.com/{UID}">创作者</a></header>
                <main><article data-bvid="{BV}"><a href="{URL}">TypingMind</a>
                <span>播放量</span><span>1248</span></article></main>"""
            elif self.path.endswith("/analytics"):
                work = self.path.split("/")[-2]
                assert self.path == f"/ymtuanlive/status/{work}/analytics" and work in EPISODES
                with sqlite3.connect(db) as con:
                    bili_targets = con.execute("SELECT COUNT(*) FROM video_bili_targets").fetchone()[0]
                visits.append({"platform": "x", "at": datetime.now(CN).isoformat(), "path": self.path,
                               "bili_target_count_at_x_navigation": bili_targets, "mode": mode})
                own = "@someoneelse" if mode == "wrong_account" else ACCOUNT
                visible = MAGI if mode == "wrong_work" else work
                html = f"""<button data-testid="SideNav_AccountSwitcher_Button">{own}</button>
                <aside><span>展示量</span><span>999999</span></aside>
                <section aria-label="Post analytics">
                  <article data-testid="tweet"><div data-testid="User-Name">{ACCOUNT}<a
                   href="/ymtuanlive/status/{visible}"><time datetime="{EPISODES[work][1]}">the post</time></a></div>
                   <p>展示量 888888</p></article>
                  <dl><dt>展示量</dt><dd>601 次</dd><dt>视频浏览量</dt><dd>252</dd>
                  <dt>独立浏览量</dt><dd>180 人</dd></dl>
                </section>"""
            else:
                self.send_error(404)
                return
            body = ("<!doctype html><meta charset='utf-8'>" + html).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    def manual(call, day, work, key, **changes):
        payload = {"episode": EPISODES[work][0], "url": post(work), "run_key": key, **changes}
        return call("POST", f"/api/days/{day}/video-metrics/x", payload)

    def latest(call, day, slot):
        rows = call("GET", f"{TASKS}/video_{slot}/runs?date={day}")
        return rows[0] if rows and rows[0]["finished_at"] is not None else None

    def until_finished(call, at, slot):
        day = at.date().isoformat()
        deadline = time.monotonic() + max(0, (at-datetime.now(CN)).total_seconds()) + 45
        while (result := latest(call, day, slot)) is None:
            assert time.monotonic() < deadline, (slot, visits)
            time.sleep(.4)
        return result

    with ExitStack() as cleanup:
        peer = cleanup.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), Page))
        thread = Thread(target=peer.serve_forever, daemon=True)
        thread.start()
        cleanup.callback(thread.join, 5)
        cleanup.callback(peer.shutdown)
        origin = f"http://127.0.0.1:{peer.server_port}"
        # Create tables before the server records navigation counts.
        with serve(db, origin, site, False):
            pass
        with serve(negative, origin, site, False) as call:
            day = datetime.now(CN).date().isoformat()
            path = f"/api/days/{day}/video-metrics/x"
            wrong_binding = call("POST", path, {"episode": EPISODES[MAGI][0], "url": post(TYPING),
                                 "run_key": "wrong-binding"}, 409)
            assert not visits
            neg = {}
            for mode, reason in [("wrong_account", "account_mismatch"), ("wrong_work", "work_unconfirmed")]:
                observed = manual(call, day, TYPING, mode.replace("_", "-"))["receipt"]
                assert observed["result"]["status"] == reason, observed
                assert observed["platforms"][0]["samples"] == [], observed
                neg[mode] = observed
        mode = "normal"
        with serve(db, origin, site, True) as clock:
            for lane in ("bilibili-metrics", "x-metrics"):
                clock("POST", "/api/browser-routing", {"lane": lane, "engine": "auto", "strategy": "shared",
                      "profile_lane": "bilibili-metrics", "group": "yangmao-work"})
            now = datetime.now(CN)
            at = (now + timedelta(minutes=1)).replace(second=0, microsecond=0)
            if at-now < timedelta(seconds=12):
                at += timedelta(minutes=1)
            late_at = at + timedelta(minutes=1)
            day = at.date().isoformat()
            assert late_at.date() == now.date(), "fixture avoids crossing Beijing midnight"
            for name, planned in (("evening", at), ("late", late_at)):
                route = TASKS + "/video_" + name
                setting = clock("POST", route, {"action": "set_schedule", "at": planned.strftime("%H:%M"),
                                "weekday": None, "expected_version": 0})
                clock("POST", route, {"action": "set_enabled", "enabled": True, "expected_version": setting["version"]})

            evening = until_finished(clock, at, "evening")
            both = {row["platform"]: row for row in evening["result"]["platforms"]}
            assert evening["planned_at"] == at.isoformat(), evening
            assert [s["value"] for s in both["x"]["samples"]] == [601, 252, 180], evening
            assert [s["unit"] for s in both["x"]["samples"]] == ["次", None, "人"], evening
            assert [s["work_id"] for s in both["x"]["samples"]] == [TYPING]*3, evening
            assert [s["episode"] for s in both["x"]["samples"]] == [EPISODES[TYPING][0]]*3, evening
            assert both["bilibili"]["samples"][0]["episode"] == both["x"]["samples"][0]["episode"], evening
            assert both["bilibili"]["samples"][0]["work_id"] == BV, evening
            assert not both["youtube"].get("samples") and not both["wechat"].get("samples"), evening
            first_visits = visits[2:]
            assert [v["platform"] for v in first_visits] == ["x", "bilibili"], visits
            assert first_visits[0]["bili_target_count_at_x_navigation"] == 0, visits
            assert all(datetime.fromisoformat(v["at"]) >= at for v in first_visits), visits

            metrics = clock("GET", f"/api/days/{day}")["video_metrics"]
            tabs = {job["slot"]: job["result"]["result"]["managed_tab"] for job in metrics["jobs"]}
            x_tab, b_tab = (tabs["scheduled-x-evening"], tabs["scheduled-bili-evening"])
            assert x_tab["window"] == b_tab["window"] and x_tab["context"] != b_tab["context"], tabs
            stored = both["x"]["samples"][0]
            raw = clock("GET", stored["original_url"])
            assert sha256(raw).hexdigest() == stored["original"], stored
            assert json.loads(raw)["target"]["url"] == post(TYPING)
            assert any(row.get("label") == "展示量" and row.get("unit") == "次" for row in metrics["samples"]), metrics

            magi = manual(clock, day, MAGI, "first-magi")
            assert magi["receipt"]["target"]["episode"] == "2026-11-25", magi
            assert all(s["work_id"] == MAGI for s in magi["receipt"]["platforms"][0]["samples"]), magi
            assert len(magi["receipt"]["platforms"][0]["samples"]) == 3, magi
            magi_tab = magi["receipt"]["result"]["managed_tab"]
            assert magi_tab["window"] == b_tab["window"] and magi_tab["context"] != b_tab["context"], magi_tab
            repeated = manual(clock, day, MAGI, "first-magi")
            assert repeated["deduplicated"] and repeated["receipt"] == magi["receipt"], repeated
            assert len(visits) == 5, visits

            assert datetime.now(CN) < late_at
            with sqlite3.connect(db) as con:
                con.execute("INSERT INTO firefox_account_stops VALUES(?,?,?,?,?,?,?,?,?)", stop)
            late = until_finished(clock, late_at, "late")
            lanes = {row["platform"]: row for row in late["result"]["platforms"]}
            assert lanes["x"]["probe_status"] == "account_stop" and lanes["x"]["hold"]["id"] == 1, late
            assert not lanes["x"]["samples"] and lanes["bilibili"]["samples"][0]["work_id"] == BV, late
            assert [v["platform"] for v in visits[5:]] == ["bilibili"], visits
            assert datetime.fromisoformat(visits[-1]["at"]) >= late_at
            held = clock("GET", f"/api/days/{day}")["video_metrics"]["jobs"]
            held = next(j["result"]["result"] for j in held if j["slot"] == "scheduled-x-late")
            assert held["navigation_sent"] is False and "managed_tab" not in held, held

        with sqlite3.connect(db) as con:
            before = con.execute("SELECT COUNT(*) FROM video_samples WHERE platform='x'").fetchone()[0]
            con.execute("UPDATE task_runs SET status='running',finished=NULL,reason='',body='{}' WHERE id=?",
                        (int(evening["run_id"]),))
        with serve(db, origin, site, True) as restarted:
            recovered = latest(restarted, day, "evening")
            again = {row["platform"]: row for row in recovered["result"]["platforms"]}
            assert recovered["run_id"] == evening["run_id"], recovered
            for lane in ("x", "bilibili"):
                assert again[lane]["samples"] == both[lane]["samples"], recovered
            assert latest(restarted, day, "late") == late
            time.sleep(2)
        with sqlite3.connect(db) as con:
            after = con.execute("SELECT COUNT(*) FROM video_samples WHERE platform='x'").fetchone()[0]
        assert before == after == 6 and len(visits) == 6, (before, after, visits)

    evidence = folder / "verification.json"
    evidence.write_text(json.dumps({"binary_sha256": sha256(BIN.read_bytes()).hexdigest(),
        "scope":"isolated Rust clock, loopback Firefox, read-only copied raw post receipts and catalogue, no stored analytics",
        "binding_inputs": {name: sha256((site / name).read_bytes()).hexdigest() for name in originals},
        "wrong_binding": wrong_binding, "negative": neg, "visits": visits,
        "evening": evening, "late": late, "account_stop": held, "managed_tabs": tabs,
        "magi_manual_first": magi, "magi_repeat_deduplicated": repeated["deduplicated"],
        "samples_before_restart": before, "samples_after_restart": after, "recovered": recovered},
        ensure_ascii=False, indent=2), encoding="utf-8")
    print(evidence)


if __name__ == "__main__":
    main()
