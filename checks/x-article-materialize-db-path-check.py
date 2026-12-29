#!/usr/bin/env python3
"""Regression check for issue #257: materialize must accept Windows extended-length db paths.

The fixture database lives only in the OS temporary directory. On Windows the subprocess
receives the same \\?\<drive>\ shape produced by Rust canonicalize; on other platforms the
path-normalization contract is still checked directly and the script is exercised with its
ordinary absolute path.
"""
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
TOOLS = ROOT / "tools" / "x-article-publish"
sys.path.insert(0, str(TOOLS))

import sqlite_path  # noqa: E402


def check_normalization():
    cases = {
        "\\\\?\\J:\\PigeonYang\\yangmao-ops\\state\\ops.sqlite3": "J:\\PigeonYang\\yangmao-ops\\state\\ops.sqlite3",
        "\\\\?\\UNC\\server\\share\\state\\ops.sqlite3": "\\\\server\\share\\state\\ops.sqlite3",
        "J:\\PigeonYang\\yangmao-ops\\state\\ops.sqlite3": "J:\\PigeonYang\\yangmao-ops\\state\\ops.sqlite3",
        "/srv/ops.sqlite3": "/srv/ops.sqlite3",
    }
    for raw, expected in cases.items():
        actual = sqlite_path.shell_compatible_path(raw)
        if actual != expected:
            raise AssertionError(f"normalize {raw!r}: got {actual!r}, want {expected!r}")
    uri_cases = {
        "\\\\?\\J:\\PigeonYang\\yangmao-ops\\state\\ops.sqlite3": "file:///J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro",
        "\\\\?\\UNC\\server\\share\\state\\ops.sqlite3": "file:////server/share/state/ops.sqlite3?mode=ro",
        "/srv/ops.sqlite3": "file:///srv/ops.sqlite3?mode=ro",
        "J:\\PigeonYang\\ops with space\\state#one\\ops.sqlite3": "file:///J:/PigeonYang/ops%20with%20space/state%23one/ops.sqlite3?mode=ro",
    }
    for raw, expected in uri_cases.items():
        actual = sqlite_path.sqlite_readonly_uri(raw)
        if actual != expected:
            raise AssertionError(f"sqlite uri {raw!r}: got {actual!r}, want {expected!r}")


def seed_fixture(db_path):
    db = sqlite3.connect(db_path)
    db.executescript(
        """
        CREATE TABLE draft_versions(day TEXT, fact TEXT, channel TEXT, rev INTEGER, title TEXT, body TEXT, saved_at TEXT);
        CREATE TABLE draft_layouts(day TEXT, fact TEXT, channel TEXT, rev INTEGER, body TEXT);
        CREATE TABLE local_media(day TEXT, fact TEXT, id TEXT, mime TEXT, bytes BLOB);
        """
    )
    db.execute(
        "INSERT INTO draft_versions VALUES(?,?,?,?,?,?,?)",
        ("2026-12-28", "F-extended-path", "x_article", 1, "路径回归", "第一段正文。\n\n第二段正文。", "2026-12-28T00:00:00Z"),
    )
    db.execute(
        "INSERT INTO draft_layouts VALUES(?,?,?,?,?)",
        (
            "2026-12-28",
            "F-extended-path",
            "x_article",
            1,
            json.dumps({"images": [], "quote_copy": "钩帖文案"}, ensure_ascii=False),
        ),
    )
    db.commit()
    db.close()


def check_materialize():
    with tempfile.TemporaryDirectory(prefix="ym-materialize-db-path-") as tmp:
        tmp_path = Path(tmp)
        db_path = tmp_path / "ops.sqlite3"
        out_path = tmp_path / "material.json"
        seed_fixture(str(db_path))
        db_arg = os.path.abspath(db_path)
        used_extended = False
        if os.name == "nt":
            db_arg = "\\\\?\\" + db_arg
            used_extended = True
        proc = subprocess.run(
            [
                sys.executable,
                str(TOOLS / "materialize-from-db.py"),
                db_arg,
                "2026-12-28",
                "F-extended-path",
                "1",
                str(out_path),
            ],
            cwd=TOOLS,
            text=True,
            capture_output=True,
        )
        if proc.returncode != 0:
            raise AssertionError(
                f"materialize failed rc={proc.returncode} extended={used_extended}\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
            )
        material = json.loads(out_path.read_text(encoding="utf8"))
        if material["title"] != "路径回归" or len(material["blocks"]) != 2 or material["quote_copy"] != "钩帖文案":
            raise AssertionError(f"material content mismatch: {material}")
        print(f"PASS materialize db path extended={used_extended} tmp={tmp_path}")
        check_package(out_path, tmp_path)


def check_package(material_json, tmp_path):
    """The package step receives the same plain Win32 paths the server now hands to node."""
    out_dir = tmp_path / "package"
    out_dir.mkdir()
    proc = subprocess.run(
        [
            "node",
            str(TOOLS / "materialize.mjs"),
            str(material_json),
            str(out_dir),
            "--api-base",
            "http://127.0.0.1:1",
        ],
        cwd=TOOLS,
        text=True,
        capture_output=True,
    )
    if proc.returncode != 0:
        raise AssertionError(
            f"materialize.mjs package failed rc={proc.returncode}\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
        )
    if not (out_dir / "note.md").is_file() or not (out_dir / "quote-copy.txt").is_file():
        raise AssertionError("materialize.mjs package did not write note.md / quote-copy.txt")
    print(f"PASS materialize.mjs package plain_path={out_dir}")


def check_overlapping_mark_roundtrip():
    with tempfile.TemporaryDirectory(prefix="ym-materialize-roundtrip-") as tmp:
        tmp_path = Path(tmp)
        material_path = tmp_path / "material.json"
        out_dir = tmp_path / "package"
        out_dir.mkdir()
        material = {
            "title": "重叠标记往返",
            "blocks": [
                {
                    "kind": "ul",
                    "text": "/anime：把文字剧本转化为长篇动漫片段。",
                    "marks": [
                        {"kind": "strong", "start": 0, "end": 6},
                        {"kind": "code", "start": 0, "end": 6},
                    ],
                },
                {
                    "kind": "p",
                    "text": "abcdef",
                    "marks": [
                        {"kind": "strong", "start": 0, "end": 4},
                        {"kind": "code", "start": 2, "end": 6},
                    ],
                },
                {"kind": "hr", "text": ""},
                {"kind": "p", "text": "收尾段落。"},
            ],
            "images": [],
            "quote_copy": "钩帖文案",
        }
        material_path.write_text(json.dumps(material, ensure_ascii=False), encoding="utf8")
        proc = subprocess.run(
            ["node", str(TOOLS / "materialize.mjs"), str(material_path), str(out_dir), "--api-base", "http://127.0.0.1:1"],
            cwd=TOOLS,
            text=True,
            capture_output=True,
        )
        if proc.returncode != 0:
            raise AssertionError(
                f"overlapping-mark materialize failed rc={proc.returncode}\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
            )
        report = json.loads((out_dir / "materialize-report.json").read_text(encoding="utf8"))
        expected = {"blocks": 4, "source_text_blocks": 3, "textless_blocks_omitted": 1, "roundtrip_blocks": 3}
        for key, value in expected.items():
            if report.get(key) != value:
                raise AssertionError(f"report {key}: got {report.get(key)!r}, want {value!r}; report={report}")
        if not report.get("ok") or report.get("problems"):
            raise AssertionError(f"overlapping-mark roundtrip rejected valid conversion: {report}")
        note = (out_dir / "note.md").read_text(encoding="utf8")
        if "- **`/anime`**：把文字剧本转化为长篇动漫片段。" not in note:
            raise AssertionError(f"exact-overlap strong/code markdown malformed:\n{note}")
        if "**ab****`cd`**`ef`" not in note:
            raise AssertionError(f"partial-overlap markdown is not split into non-crossing spans:\n{note}")
        print("PASS materialize overlapping-mark roundtrip")


def main():
    check_normalization()
    check_materialize()
    check_overlapping_mark_roundtrip()
    print("PASS x-article-materialize-db-path-check")


if __name__ == "__main__":
    main()
