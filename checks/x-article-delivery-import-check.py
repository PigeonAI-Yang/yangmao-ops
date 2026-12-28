#!/usr/bin/env python3
"""Regression checks for the longreads delivery-package one-click import CLI.

`scripts/article-delivery-import.py` 只调用工作台本机 HTTP API。这里用本地
存根服务记录它实际发出的 PUT draft-slots / POST markdown 请求，固定住
「交付包 → x_article 稿位」的整条形状，含无卡 mode=external 铸槽。
"""
import base64
import hashlib
import json
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "article-delivery-import.py"
DAY = "2026-12-28"
PNG = b"\x89PNG\r\n\x1a\n" + b"delivery-import-cover"
FIGURE = b"\x89PNG\r\n\x1a\n" + b"delivery-import-figure"
HOOK = "这期长文的钩帖文案，先收藏再看 https://example.com/x\n\n第二段钩帖。\n"


def packet_for(day, fact, body, request, preview):
    """把请求体还原成工作台同形的导入回执，够 sample_script 生成预览。"""
    lines = [line.strip() for line in request["markdown"].splitlines()]
    title = lines[0][2:].strip() if lines and lines[0].startswith("# ") else ""
    files = {name: base64.b64decode(data) for name, data in request["files"].items()}
    blocks = []
    images = []
    for line in lines[1:]:
        if not line:
            continue
        if line.startswith("!["):
            alt, path = line[2:-1].split("](", 1)
            images.append({"path": path, "alt": alt, "after": len(blocks),
                           "id": hashlib.sha256(files[path]).hexdigest()})
        else:
            blocks.append({"kind": "p", "text": line})
    cover = request["cover"]
    return {
        "day": day, "fact": fact, "preview": preview,
        "revision": None if preview else 1, "unchanged": False, "registered": True,
        "digest": "f" * 64, "title": title, "blocks": blocks,
        "cover": {"id": hashlib.sha256(files[cover]).hexdigest(), "path": cover},
        "images": images, "stream_eligible": bool(images),
        "quote_copy_chars": len(request.get("quote_copy") or ""),
    }


class Stub:
    """记录请求的本地工作台存根。"""

    def __init__(self, plan_item, day_drafts=()):
        self.requests = []
        stub = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def reply(self, payload):
                body = json.dumps(payload, ensure_ascii=False).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                stub.requests.append(("GET", self.path, None))
                if self.path.startswith(f"/api/days/{DAY}/creative-plan"):
                    self.reply({"items": [plan_item],
                                "page": {"total": 1, "offset": 0}})
                elif self.path == f"/api/days/{DAY}":
                    self.reply({"drafts": list(day_drafts)})
                else:
                    self.send_error(404)

            def do_PUT(self):
                length = int(self.headers.get("Content-Length") or 0)
                request = json.loads(self.rfile.read(length))
                stub.requests.append(("PUT", self.path, request))
                assert self.headers.get("Origin") == f"http://127.0.0.1:{stub.port}"
                self.reply({"key": "D-20261228-0001", "revision": 0, "slot_index": 1,
                            "reused": False, "slot_source": {}, "source": {}})

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                request = json.loads(self.rfile.read(length))
                stub.requests.append(("POST", self.path, request))
                fact = self.path.split("/drafts/")[1].split("/")[0]
                self.reply(packet_for(DAY, fact, None, request, request["preview"]))

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()

    def posted(self):
        return [r for r in self.requests if r[0] == "POST"]

    def put(self):
        return [r for r in self.requests if r[0] == "PUT"]


class DeliveryImportTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name) / "longreads" / DAY / "demo-slug"
        (self.dir / "cover").mkdir(parents=True)
        (self.dir / "images").mkdir()
        (self.dir / "cover" / "cover-21x9.png").write_bytes(PNG)
        (self.dir / "images" / "fig01.png").write_bytes(FIGURE)
        (self.dir / "hook-x.txt").write_text(HOOK, encoding="utf-8")
        (self.dir / "FINAL-TEXT.md").write_text(
            "# 交付包导入回归稿\n\n第一段正文。\n\n![第一张正文图](images/fig01.png)\n\n第二段正文。\n",
            encoding="utf-8",
        )
        self.plan_item = {
            "plan_item_id": "P-20261228-01", "plan_item_version": 2,
            "carrier": "X", "format": "长文", "materials": [],
            "withdrawn": False, "superseded_by": None, "draft": None,
        }
        self.stubs = []

    def tearDown(self):
        for stub in self.stubs:
            stub.close()
        self.tmp.cleanup()

    def run_script(self, stub, *extra):
        html = Path(self.tmp.name) / f"preview-{len(self.stubs)}-{id(extra)}.html"
        result = subprocess.run(
            [sys.executable, "-X", "utf8", str(SCRIPT), "--day", DAY,
             "--dir", str(self.dir), "--html", str(html), "--port", str(stub.port), *extra],
            capture_output=True, text=True, encoding="utf-8",
        )
        return result, html

    def stub(self, **kwargs):
        stub = Stub(self.plan_item, **kwargs)
        self.stubs.append(stub)
        return stub

    def test_cardless_external_longread_mints_slot_and_imports(self):
        stub = self.stub()
        result, html = self.run_script(
            stub, "--external-source-kind", "longreads_push",
            "--external-source-ref", "https://example.com/longread")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("D-20261228-0001", result.stdout)
        self.assertIn("quote 钩帖", result.stdout)
        self.assertTrue(html.is_file(), "预览页须落盘")
        self.assertEqual(len(stub.put()), 1)
        _, path, slot = stub.put()[0]
        self.assertEqual(path, f"/api/days/{DAY}/draft-slots")
        self.assertEqual(slot, {
            "channel": "x_article", "mode": "external",
            "source_kind": "longreads_push", "source_ref": "https://example.com/longread",
            "plan_item_id": "P-20261228-01", "plan_item_version": 2,
        })
        posted = stub.posted()
        self.assertEqual(len(posted), 1)
        _, post_path, body = posted[0]
        self.assertEqual(post_path, f"/api/days/{DAY}/drafts/D-20261228-0001/x_article/markdown")
        self.assertEqual(body["cover"], "cover/cover-21x9.png")
        self.assertEqual(sorted(body["files"]), ["cover/cover-21x9.png", "images/fig01.png"])
        self.assertEqual(base64.b64decode(body["files"]["images/fig01.png"]), FIGURE)
        self.assertEqual(body["quote_copy"], HOOK.strip())
        self.assertEqual(body["expected_revision"], 0)
        self.assertFalse(body["preview"])
        self.assertTrue(body["markdown"].startswith("# 交付包导入回归稿"))

    def test_bound_draft_imports_without_minting(self):
        self.plan_item = dict(self.plan_item, materials=["P-20261228-01"],
                              draft={"channel": "x_article", "fact": "D-20261228-0007"})
        stub = self.stub(day_drafts=[{"channel": "x_article", "fact": "D-20261228-0007",
                                      "slot_source": {"source_key": "P-20261228-01"}}])
        result, _ = self.run_script(
            stub, "--plan", "P-20261228-01", "--plan-version", "2",
            "--source-key", "P-20261228-01", "--revision", "3")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(stub.put(), [], "已有稿件不应再铸槽")
        posted = stub.posted()
        self.assertEqual(len(posted), 1)
        self.assertEqual(posted[0][1], f"/api/days/{DAY}/drafts/D-20261228-0007/x_article/markdown")
        self.assertEqual(posted[0][2]["expected_revision"], 3)

    def test_card_path_normalizes_padded_source_key(self):
        """有卡长文：清单 materials 是无空格编号，带空白的 --source-key 归一后再核对与铸槽。"""
        self.plan_item = dict(self.plan_item, materials=["P-20261228-02"])
        stub = self.stub()
        result, _ = self.run_script(
            stub, "--plan", "P-20261228-01", "--plan-version", "2",
            "--source-key", "  P-20261228-02  ")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(stub.put()), 1)
        _, path, slot = stub.put()[0]
        self.assertEqual(path, f"/api/days/{DAY}/draft-slots")
        self.assertEqual(slot, {
            "channel": "x_article", "source_day": DAY,
            "source_key": "P-20261228-02",
            "plan_item_id": "P-20261228-01", "plan_item_version": 2,
        })
        posted = stub.posted()
        self.assertEqual(len(posted), 1)
        self.assertEqual(posted[0][1], f"/api/days/{DAY}/drafts/D-20261228-0001/x_article/markdown")

    def test_card_path_rejects_key_outside_plan_materials(self):
        self.plan_item = dict(self.plan_item, materials=["P-20261228-02"])
        stub = self.stub()
        result, _ = self.run_script(
            stub, "--plan", "P-20261228-01", "--plan-version", "2",
            "--source-key", " P-20261228-03 ")
        self.assertEqual(result.returncode, 1)
        self.assertIn("素材", result.stderr)
        self.assertEqual(stub.put() + stub.posted(), [], "清单素材不符时不得占用稿位")

    def test_missing_hook_fails_before_any_workbench_call(self):
        (self.dir / "hook-x.txt").unlink()
        stub = self.stub()
        result, _ = self.run_script(
            stub, "--external-source-kind", "longreads_push",
            "--external-source-ref", "https://example.com/longread")
        self.assertEqual(result.returncode, 1)
        self.assertIn("hook-x.txt", result.stderr)
        self.assertEqual(stub.requests, [], "缺钩帖时不得占用稿位或写稿")

    def test_slug_locates_delivery_package(self):
        stub = self.stub()
        html = Path(self.tmp.name) / "slug-preview.html"
        result = subprocess.run(
            [sys.executable, "-X", "utf8", str(SCRIPT), "--day", DAY,
             "--root", str(Path(self.tmp.name) / "longreads"), "--slug", "demo-slug",
             "--external-source-kind", "longreads_push",
             "--external-source-ref", "https://example.com/longread",
             "--html", str(html), "--port", str(stub.port)],
            capture_output=True, text=True, encoding="utf-8",
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(html.is_file())

    def test_external_flags_require_source_and_forbid_card_key(self):
        stub = self.stub()
        for extra in (
            ("--external-source-kind", "longreads_push", "--external-source-ref", "x",
             "--source-key", "P-20261228-01"),
            ("--external-source-kind", "longreads_push"),
            ("--external-source-kind", "longreads_push", "--external-source-ref", "x",
             "--plan", "P-20261228-01"),
        ):
            result, _ = self.run_script(stub, *extra)
            self.assertEqual(result.returncode, 1, extra)
        self.assertEqual(stub.requests, [])


if __name__ == "__main__":
    unittest.main()
