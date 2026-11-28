"""Terminate only this check's Rust monitor, then adopt its live fixture process."""

from pathlib import Path
import json
import os
import signal
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
EXE = ROOT / "target/debug/yangmao-ops.exe"
STATE = ROOT / "state"
DAY = "2026-11-28"


def collect(args, **kwargs):
    return subprocess.run(args, check=True, capture_output=True, text=True, encoding="utf-8", timeout=20, **kwargs)


def read(process_result):
    return json.loads(process_result.stdout)


def until(check, timeout=24):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        value = check()
        if value:
            return value
        time.sleep(0.25)
    raise AssertionError("condition did not arrive before timeout")


def main():
    STATE.mkdir(exist_ok=True)
    sample = Path(tempfile.mkdtemp(prefix="restart-", dir=STATE))
    db = sample / "jobs.sqlite3"
    def command(action, *extra, date=DAY):
        return [str(EXE), "morning", action, "--date", date, "--db", str(db), *extra]

    def call(action, *extra, date=DAY):
        return read(collect(command(action, *extra, date=date)))

    started = call("start", "--fixture-seconds", "35")
    receipt = Path(started["evidence"])
    trigger = receipt.with_suffix(".trigger.json")

    def live():
        status = call("status")
        exe = status.get("executor") or {}
        if status["state"] == "running" and exe.get("birth") and trigger.is_file():
            return status

    before = until(live)
    assert before["mode"] == "fixture" and before["pid"] == started["pid"] and before["attempt"] == 1
    assert before["executor"]["pid"] != before["pid"]
    duplicate = call("start", "--fixture-seconds", "35")
    assert duplicate["pid"] == before["pid"] and duplicate["attempt"] == 1

    assert not receipt.exists(), "executor completed before restart was exercised"
    os.kill(before["pid"], signal.SIGTERM)
    missing = call("status")
    assert missing["state"] == "monitor_missing" and missing["executor"] == before["executor"]
    pending = call("start", "--fixture-seconds", "35")
    assert pending["state"] == "monitor_missing" and pending["attempt"] == 1

    with subprocess.Popen(command("adopt"), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          text=True, encoding="utf-8", creationflags=subprocess.CREATE_NO_WINDOW) as adopted:
        def after_started():
            row = call("status")
            if row["state"] == "running" and row["pid"] == adopted.pid:
                return row
        after = until(after_started)
        assert after["pid"] != before["pid"] and after["birth"] != before["birth"]
        assert after["executor"] == before["executor"] and after["attempt"] == before["attempt"]
        stdout, stderr = adopted.communicate(timeout=60)
        assert adopted.returncode == 0, stderr
        assert json.loads(stdout)["state"] == "complete", stdout

    completed = call("status")
    assert completed["state"] == "complete" and completed["executor"] == before["executor"]
    assert completed["attempt"] == call("start", "--fixture-seconds", "35")["attempt"] == 1
    assert len(list(receipt.parent.glob("*.trigger.json"))) == 1
    source = json.loads(receipt.read_text(encoding="utf-8"))
    trigger_body = json.loads(trigger.read_text(encoding="utf-8"))
    assert source == {"fixture": True, "day": DAY, "attempt": 1, "result": "complete"}
    assert trigger_body["pid"] == before["executor"]["pid"]

    unknown_day = "2026-11-27"
    call("start", "--fixture-seconds", "0", "--fixture-unknown", date=unknown_day)
    def wait_state(date, state):
        def read_state():
            row = call("status", date=date)
            return row if row["state"] == state else None
        return until(read_state)

    unknown = wait_state(unknown_day, "reconcile")
    held = call("start", "--fixture-seconds", "0", date=unknown_day)
    assert held["state"] == "reconcile" and held["attempt"] == 1
    reconciled = call("reconcile-fixture", date=unknown_day)
    assert reconciled["state"] == "complete" and reconciled["attempt"] == 1
    assert len(list(Path(reconciled["evidence"]).parent.glob("*.trigger.json"))) == 1

    partial_day = "2026-11-26"
    call("start", "--fixture-seconds", "0", "--fixture-partial", date=partial_day)
    partial = wait_state(partial_day, "partial")
    assert partial["exit_code"] == 2 and call("start", "--fixture-seconds", "0", date=partial_day)["attempt"] == 1
    call("resume", "--fixture-seconds", "0", date=partial_day)
    resumed = wait_state(partial_day, "complete")
    assert resumed["attempt"] == 2
    out = {"mode": "isolated fixture; no network", "db": str(db), "before": before, "monitor_stopped": missing,
           "after": after, "completed": completed, "driver_trigger_count": 1, "trigger": trigger_body, "receipt": source,
           "unknown": unknown, "reconciled": reconciled, "partial": partial, "resumed": resumed}
    dest = sample / "restart-receipt.json"
    dest.write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
    print(dest)
    print(json.dumps({"monitor_before":before["pid"], "monitor_after":after["pid"],"executor":trigger_body["pid"],
        "executor_birth":before["executor"]["birth"],"key":DAY,"attempt":1,"triggers":1,"result":"complete"}))


if __name__ == "__main__":
    main()
