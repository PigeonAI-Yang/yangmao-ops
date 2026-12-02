"""Run the native Rust public reader against isolated loopback origins."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Event, Thread
import json
import sqlite3
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
BIN = ROOT / "target/loop/debug/yangmao-ops.exe"


@contextmanager
def origin():
    seen = []
    waiting, release = Event(), Event()

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            seen.append(self.path)
            if self.path == "/wait":
                waiting.set()
                release.wait(timeout=15)
            status = 429 if self.path == "/limit" else 200
            self.send_response(status)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            body = b"<html><title>Official terms</title><main>stable marker</main></html>"
            self.send_header("Content-Length", str(len(body)))
            try:
                self.end_headers()
                self.wfile.write(body)
            except OSError:
                pass

        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", seen, waiting, release
        finally:
            release.set()
            server.shutdown()
            thread.join(timeout=5)


def source(base, slug):
    return {"id": slug, "url": f"{base}/{slug}", "markers": ["stable marker"]}


def fixture(output, label, sources):
    folder = output / label
    folder.mkdir()
    plan = folder / "plan.json"
    plan.write_text(json.dumps({"date": "2026-11-28", "sources": sources}), encoding="utf-8")
    db = folder / "public.sqlite3"
    return [str(BIN), "public-read", "--fixture", "--plan", str(plan), "--db", str(db)], db


def run(args):
    r = subprocess.run(args, cwd=ROOT, check=True, capture_output=True, timeout=25, text=True, encoding="utf-8")
    return json.loads(r.stdout)


def states(data):
    return [(r["id"], r["state"]) for r in data["records"]]


def main():
    (ROOT / "state").mkdir(exist_ok=True)
    output = Path(tempfile.mkdtemp(prefix="native-public-read-", dir=ROOT / "state"))
    with origin() as (a, first, _, _), origin() as (b, other, _, _):
        command, db = fixture(output, "throttle", [
            source(a,"terms"), source(a,"limit"), source(a,"no-repeat"), source(b,"other"),
        ])
        before = run(command + ["--limit","1"])
        assert states(before) == [("terms","captured")]
        resumed = run(command)
        assert states(resumed) == [("terms","captured"),("limit","denied"),("no-repeat","protected_stop"),("other","captured")]
        assert run(command) == resumed
        assert first == ["/terms","/limit"] and other == ["/other"]
        with sqlite3.connect(db.as_uri()+"?mode=ro",uri=True) as c:
            assert b"stable marker" in c.execute("SELECT raw FROM captures WHERE id='terms'").fetchone()[0]
        request_receipt = {"first": before, "after": resumed, "hits": [list(first),list(other)]}

    with origin() as (a, first, waiting, release), origin() as (b, other, _, _):
        command,_ = fixture(output, "interrupted", [source(a,"wait"),source(a,"needs-review"),source(b,"continues")])
        with subprocess.Popen(command, cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                              creationflags=subprocess.CREATE_NO_WINDOW) as old:
            try:
                assert waiting.wait(10), "local request never reached the fixture"
                assert old.poll() is None
                current = run(command[:2] + ["status"] + command[2:])
                assert states(current) == [("wait","in_flight")]
                old.terminate()
                old.wait(timeout=5)
            finally:
                release.set()
                if old.poll() is None:
                    old.terminate()
                    old.wait(timeout=5)
        resumed = run(command)
        assert states(resumed) == [("wait","interrupted"),("needs-review","protected_stop"),("continues","captured")]
        assert run(command) == resumed and first == ["/wait"] and other == ["/continues"]
        interrupted = {"stopped_pid":old.pid,"before":current,"after":resumed,"hits":[list(first),list(other)]}

    receipt=output/"verification.json"
    receipt.write_text(json.dumps({"scope":"Rust WinHTTP; loopback only","429":request_receipt,
                                   "interrupted":interrupted},ensure_ascii=False,indent=2),encoding="utf-8")
    print(receipt)


if __name__ == "__main__":
    main()
