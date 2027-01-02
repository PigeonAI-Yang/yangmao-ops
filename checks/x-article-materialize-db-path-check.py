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


def check_soft_newline_marks_image_anchor_roundtrip():
    """CTO acceptance supplement: soft newlines with strong/link/code marks and image anchor."""
    with tempfile.TemporaryDirectory(prefix="ym-materialize-marks-image-") as tmp:
        tmp_path = Path(tmp)
        material_path = tmp_path / "material.json"
        out_dir = tmp_path / "package"
        out_dir.mkdir()
        png_data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNw7VwOAAKMAXZVdRMUAAAAAElFTkSuQmCC"
        png_id = "20bf686b97f826cf39e973cd772a0349843dac13322191c0cd0006eab40693ba"
        material = {
            "title": "软换行标记图位往返",
            "blocks": [
                {
                    "kind": "p",
                    "text": "strong前\nstrong后",
                    "marks": [{"kind": "strong", "start": 5, "end": 10}],
                },
                {
                    "kind": "p",
                    "text": "link前\nlink后",
                    "marks": [{"kind": "link", "start": 3, "end": 8, "href": "https://example.com"}],
                },
                {
                    "kind": "p",
                    "text": "code前\ncode后",
                    "marks": [{"kind": "code", "start": 2, "end": 7}],
                },
                {"kind": "p", "text": "图后收尾。"},
            ],
            "images": [{"after": 3, "id": png_id, "mime": "image/png", "data": png_data}],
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
                f"soft-newline marks/image materialize failed rc={proc.returncode}\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
            )
        report = json.loads((out_dir / "materialize-report.json").read_text(encoding="utf8"))
        expected = {
            "blocks": 4,
            "source_text_blocks": 4,
            "roundtrip_blocks": 4,
            "images": 1,
            "roundtrip_images": 1,
            "source_image_positions": [3],
            "roundtrip_image_positions": [3],
        }
        for key, value in expected.items():
            if report.get(key) != value:
                raise AssertionError(f"report {key}: got {report.get(key)!r}, want {value!r}; report={report}")
        if not report.get("ok") or report.get("problems"):
            raise AssertionError(f"soft-newline marks/image roundtrip rejected valid conversion: {report}")
        note = (out_dir / "note.md").read_text(encoding="utf8")
        hard_break = chr(92) + chr(10)
        for fragment in (
            "stron**g前**" + hard_break + "**st**rong后",
            "lin[k前](https://example.com)" + hard_break + "[li](https://example.com)nk后",
            "co`de前`" + hard_break + "`c`ode后",
        ):
            if fragment not in note:
                raise AssertionError(f"soft-newline inline mark was dropped or malformed: {fragment!r}\n{note}")
        image_at = note.index("![[images/inline-after3-")
        tail_at = note.index("图后收尾。")
        if not image_at < tail_at:
            raise AssertionError(f"image anchor drifted after the closing paragraph:\n{note}")
        print("PASS materialize soft-newline marks/image-anchor roundtrip")


def check_issue406_em_mark_roundtrip():
    """Issue #406: em marks must round-trip as italics, never as empty links."""

    def u16_len(text):
        return len(text.encode("utf-16-le")) // 2

    def span(text, fragment):
        start = u16_len(text[: text.index(fragment)])
        return start, start + u16_len(fragment)

    incident_text = "(如果你的工作习惯是先写初稿再找人查错，照样可以按「找资料 → 写初稿 → 核查打回」来拆，道理完全一样——重点是顺着你原本就有的标准流程切，不要让两个 Bot 干同一件事。)"
    if u16_len(incident_text) != 88:
        raise AssertionError("task15640 incident block no longer has the production UTF-16 length")

    local_text = "开头局部斜体结尾。"
    local_start, local_end = span(local_text, "局部斜体")
    partial_text = "一二三四五六"
    whitespace_text = "前面 带空白 后面"
    whitespace_start, whitespace_end = span(whitespace_text, " 带空白 ")
    ascii_text = "abcitalicdef"
    ascii_start, ascii_end = span(ascii_text, "italic")
    blocks = [
        {
            "kind": "p",
            "text": incident_text,
            "marks": [{"kind": "em", "start": 0, "end": u16_len(incident_text)}],
        },
        {
            "kind": "p",
            "text": local_text,
            "marks": [{"kind": "em", "start": local_start, "end": local_end}],
        },
        {
            "kind": "p",
            "text": "斜体加粗组合",
            "marks": [
                {"kind": "strong", "start": 0, "end": u16_len("斜体加粗组合")},
                {"kind": "em", "start": 0, "end": u16_len("斜体加粗组合")},
            ],
        },
        {
            "kind": "p",
            "text": "斜体代码组合",
            "marks": [
                {"kind": "code", "start": 0, "end": u16_len("斜体代码组合")},
                {"kind": "em", "start": 0, "end": u16_len("斜体代码组合")},
            ],
        },
        {
            "kind": "p",
            "text": "斜体链接组合",
            "marks": [
                {"kind": "link", "start": 0, "end": u16_len("斜体链接组合"), "href": "https://example.com"},
                {"kind": "em", "start": 0, "end": u16_len("斜体链接组合")},
            ],
        },
        {
            "kind": "p",
            "text": partial_text,
            "marks": [
                {"kind": "strong", "start": 0, "end": 4},
                {"kind": "em", "start": 2, "end": 6},
            ],
        },
        {
            "kind": "p",
            "text": whitespace_text,
            "marks": [{"kind": "em", "start": whitespace_start, "end": whitespace_end}],
        },
        {
            "kind": "p",
            "text": ascii_text,
            "marks": [{"kind": "em", "start": ascii_start, "end": ascii_end}],
        },
        {
            "kind": "p",
            "text": "内部*星号",
            "marks": [{"kind": "em", "start": 0, "end": u16_len("内部*星号")}],
        },
        {
            "kind": "p",
            "text": "未知标记保持原文",
            "marks": [{"kind": "mystery", "start": 0, "end": u16_len("未知标记保持原文")}],
        },
        {
            "kind": "p",
            "text": "无效链接保持原文",
            "marks": [{"kind": "link", "start": 0, "end": u16_len("无效链接保持原文"), "href": "notaurl"}],
        },
    ]
    with tempfile.TemporaryDirectory(prefix="ym-issue406-em-roundtrip-") as tmp:
        tmp_path = Path(tmp)
        material_path = tmp_path / "material.json"
        out_dir = tmp_path / "package"
        out_dir.mkdir()
        material = {"title": "em 标记往返", "blocks": blocks, "images": [], "quote_copy": "钩帖文案"}
        material_path.write_text(json.dumps(material, ensure_ascii=False), encoding="utf8")
        proc = subprocess.run(
            ["node", str(TOOLS / "materialize.mjs"), str(material_path), str(out_dir), "--api-base", "http://127.0.0.1:1"],
            cwd=TOOLS,
            text=True,
            capture_output=True,
        )
        if proc.returncode != 0:
            raise AssertionError(
                f"issue-406 em materialize failed rc={proc.returncode}\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
            )
        report = json.loads((out_dir / "materialize-report.json").read_text(encoding="utf8"))
        expected = {"blocks": len(blocks), "source_text_blocks": len(blocks), "roundtrip_blocks": len(blocks)}
        for key, value in expected.items():
            if report.get(key) != value:
                raise AssertionError(f"issue-406 report {key}: got {report.get(key)!r}, want {value!r}; report={report}")
        if not report.get("ok") or report.get("problems"):
            raise AssertionError(f"issue-406 em roundtrip rejected valid conversion: {report}")
        note = (out_dir / "note.md").read_text(encoding="utf8")
        for fragment in (
            f"*{incident_text}*",
            "*局部斜体*",
            "*带空白*",
            "abcitalicdef",
            "内部*星号",
            "未知标记保持原文",
            "无效链接保持原文",
            "https://example.com",
        ):
            if fragment not in note:
                raise AssertionError(f"issue-406 expected fragment missing: {fragment!r}\n{note}")
        for forbidden in ("[()", "]()", "***", "abc*italic*def", "[未知标记保持原文]", "[无效链接保持原文]"):
            if forbidden in note:
                raise AssertionError(f"issue-406 forbidden markdown artifact present: {forbidden!r}\n{note}")
        print("PASS issue-406 em-mark task15640 roundtrip")


def check_issue332_fixture_roundtrip():
    """Issue #332: exact 75 signed text blocks with 11 intra-block soft newlines.

    The fixture keeps the real task-12330 text/image positions. Media bytes are
    minimized deterministic PNGs so the regression can run in CI without copying
    production images; package output still goes only to the OS temp directory.
    """
    fixture_path = ROOT / "checks" / "fixtures" / "issue-332-material.json"
    fixture = json.loads(fixture_path.read_text(encoding="utf8"))
    if len(fixture["blocks"]) != 75 or len(fixture["images"]) != 8:
        raise AssertionError("issue-332 fixture shape changed unexpectedly")
    if sum(1 for block in fixture["blocks"] if "\n" in block["text"]) != 11:
        raise AssertionError("issue-332 fixture no longer carries the 11 soft-newline blocks")
    with tempfile.TemporaryDirectory(prefix="ym-issue332-roundtrip-") as tmp:
        out_dir = Path(tmp) / "package"
        out_dir.mkdir()
        proc = subprocess.run(
            ["node", str(TOOLS / "materialize.mjs"), str(fixture_path), str(out_dir), "--api-base", "http://127.0.0.1:1"],
            cwd=TOOLS,
            text=True,
            capture_output=True,
        )
        if proc.returncode != 0:
            raise AssertionError(
                f"issue-332 fixture materialize failed rc={proc.returncode}\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
            )
        report = json.loads((out_dir / "materialize-report.json").read_text(encoding="utf8"))
        expected = {
            "blocks": 75,
            "source_text_blocks": 75,
            "textless_blocks_omitted": 0,
            "images": 8,
            "roundtrip_blocks": 75,
            "roundtrip_images": 8,
            "source_image_positions": [5, 10, 15, 20, 25, 30, 35, 40],
            "roundtrip_image_positions": [5, 10, 15, 20, 25, 30, 35, 40],
        }
        for key, value in expected.items():
            if report.get(key) != value:
                raise AssertionError(f"issue-332 report {key}: got {report.get(key)!r}, want {value!r}; report={report}")
        if not report.get("ok") or report.get("problems"):
            raise AssertionError(f"issue-332 fixture roundtrip rejected valid conversion: {report}")
        note = (out_dir / "note.md").read_text(encoding="utf8")
        if "**真实边界**" + chr(92) + chr(10) + "2B 参数虽然不算庞然大物" not in note:
            raise AssertionError("soft newline inside a signed paragraph is not serialized as an explicit markdown hard break")
        first = note.index("1. 先拿一句 30 字以内")
        second = note.index("1. 固定好满意的描述词模板")
        if "\n\n" in note[first:second]:
            raise AssertionError("adjacent ordered-list items must remain in one markdown list")
        print("PASS issue-332 75-block soft-newline/list fixture roundtrip")


def check_issue360_fixture_roundtrip():
    """Issue #360: exact task-13072 material keeps a bullet list split by inline images.

    The production failure was not a materialize error; this fixture locks the
    authoritative note/material pair so the article-shell regression always uses
    the incident's real 19 blocks and image anchors. Media bytes are minimized
    deterministic images, so only the content hash portion of each image name
    differs from production.
    """
    fixture_path = ROOT / "checks" / "fixtures" / "issue-360-material.json"
    fixture = json.loads(fixture_path.read_text(encoding="utf8"))
    if len(fixture["blocks"]) != 19 or len(fixture["images"]) != 4:
        raise AssertionError("issue-360 fixture shape changed unexpectedly")
    if [im["after"] for im in fixture["images"]] != [2, 4, 6, 8]:
        raise AssertionError("issue-360 fixture no longer carries the production image anchors")
    with tempfile.TemporaryDirectory(prefix="ym-issue360-roundtrip-") as tmp:
        out_dir = Path(tmp) / "package"
        out_dir.mkdir()
        proc = subprocess.run(
            ["node", str(TOOLS / "materialize.mjs"), str(fixture_path), str(out_dir), "--api-base", "http://127.0.0.1:1"],
            cwd=TOOLS,
            text=True,
            capture_output=True,
        )
        if proc.returncode != 0:
            raise AssertionError(
                f"issue-360 fixture materialize failed rc={proc.returncode}\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
            )
        report = json.loads((out_dir / "materialize-report.json").read_text(encoding="utf8"))
        expected = {
            "blocks": 19,
            "source_text_blocks": 19,
            "textless_blocks_omitted": 0,
            "images": 4,
            "roundtrip_blocks": 19,
            "roundtrip_images": 4,
            "source_image_positions": [2, 4, 6, 8],
            "roundtrip_image_positions": [2, 4, 6, 8],
        }
        for key, value in expected.items():
            if report.get(key) != value:
                raise AssertionError(f"issue-360 report {key}: got {report.get(key)!r}, want {value!r}; report={report}")
        if not report.get("ok") or report.get("problems"):
            raise AssertionError(f"issue-360 fixture roundtrip rejected valid conversion: {report}")
        note = (out_dir / "note.md").read_text(encoding="utf8")
        xs8 = note.index("- **XS-8GB 档**")
        xs = note.index("- **XS 档**")
        image = note.index("![[images/inline-after6-")
        small = note.index("- **S 档**")
        medium = note.index("- **M 档**")
        if not (xs8 < xs < image < small < medium):
            raise AssertionError("issue-360 material no longer serializes the split bullet list in production order")
        import re
        normalize = lambda text: re.sub(r"(inline-after\d+-)[0-9a-f]{8}", r"\1<hash>", text)
        incident_note = (ROOT / "checks" / "fixtures" / "issue-360-note.md").read_text(encoding="utf8")
        if normalize(note) != normalize(incident_note):
            raise AssertionError("issue-360 material fixture does not round-trip to the incident note fixture")
        print("PASS issue-360 task13072 material/note fixture roundtrip")


def main():
    check_normalization()
    check_materialize()
    check_overlapping_mark_roundtrip()
    check_soft_newline_marks_image_anchor_roundtrip()
    check_issue406_em_mark_roundtrip()
    check_issue332_fixture_roundtrip()
    check_issue360_fixture_roundtrip()
    print("PASS x-article-materialize-db-path-check")


if __name__ == "__main__":
    main()
