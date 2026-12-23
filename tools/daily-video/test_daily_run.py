import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import daily_run as run


def make_rows(include_mainline=True):
    """Signed screen-captions rows: optional 4 mainlines + closing quick items."""
    rows = []
    if include_mainline:
        for i, cn in enumerate(("一", "二", "三", "四"), start=1):
            rows.append([(f"主线0{i}", cn), (f"主線0{i}", cn)])
    rows.append([("快讯01", "快讯一句"), ("快訊01", "快訊一句")])
    return rows


def mainlineshots(count=4):
    shots = []
    for i in range(1, count + 1):
        shots.append(dict(id=f"m0{i}-img", captions_key=f"主线0{i}", spoken="图"))
        shots.append(dict(id=f"m0{i}-line", captions_key=f"主线0{i}", spoken="正文"))
    return shots


def mainlinechoices(count=4):
    choices = {}
    for i in range(1, count + 1):
        choices[f"m0{i}-img"] = {"kind": "crop", "source": f"m{i}.png", "crop": [0.5, 0.5, 1]}
        choices[f"m0{i}-line"] = {"kind": "text", "line": i, "focus": None, "hant": None}
    return choices


def mainlinesources(count=4):
    return {f"主线0{i}": [f"m{i}.png"] for i in range(1, count + 1)}


class FixedDailyTest(unittest.TestCase):
    def test_layout_supports_six_mainlines(self):
        paragraphs = ["欢迎", "摘要"] + [f"正文{i}" for i in range(1, 7)] + [
            "免费工具\n第一", "社区资讯\n第一", "片尾"]
        captions = [{"text": f"正文{i}"} for i in range(1, 7)]
        plan = {
            "closing_sections": ["tools", "community"],
            "paragraphs": paragraphs,
            "caption_display": [c["text"] for c in captions],
        }
        timing = {"key": "clock", "captions": captions}
        budget = {
            "alignment_key": "clock",
            "caption_frames": [i * 60 for i in range(6)],
            "editorial_spans": [
                {"first": i * 60, "stop": (i + 1) * 60, "para": i + 2, "sentence": False}
                for i in range(6)
            ],
        }
        shots = run.layout(plan, timing, budget)
        self.assertEqual([s["captions_key"] for s in shots],
                         [f"主线{i:02}" for i in range(1, 7)])

    def test_all_main_cuts_fit_program_frames(self):
        for length in range(45, 2000):
            cuts = run.split_frames(1128, 1128 + length, range(1128, 3128, 47))
            self.assertEqual((cuts[0], cuts[-1]), (1128, 1128 + length))
            self.assertTrue(all(45 <= b - a <= 135 for a, b in zip(cuts, cuts[1:])))

    def test_short_section_stays_one_shot_and_too_short_is_misuse(self):
        # 62-134 帧的短段不切；签发分段开场可短到 1.5 秒，更短按误用拒绝。
        self.assertEqual(run.split_frames(9279, 9400, range(9279, 9500, 47)), [9279, 9400])
        self.assertEqual(run.split_frames(9279, 9338, range(9279, 9400, 47)), [9279, 9338])
        with self.assertRaisesRegex(ValueError, "不足一点五秒"):
            run.split_frames(9279, 9323, range(9279, 9400, 47))

    def test_manifest_media_entries_parse_markdown_and_table(self):
        """归一化清单解析器：markdown 列表行与竖线表格行都要解出（12-20 连环修复的归一点）。"""
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "画面素材清单.md"
            path.write_text(
                "## 主线\n"
                "1. **主线01 Inferway**\n"
                "   - `J:\\x\\shot-60.png`（官网实拍）\n"
                "   - 备选：`J:\\x\\alt.jpg`\n"
                "## 免费实用工具快闪\n"
                "1. **快讯01 Tool**：`J:\\x\\b.png`\n"
                "| 速览1 | title | J:\\x\\c.png | note |\n",
                encoding="utf-8",
            )
            entries = run.assembly._manifest_media_entries(path, allow_duplicates=True)
            kinds = {(kind, num) for (kind, num) in entries}
            self.assertIn(("主线", 1), kinds)
            paths = entries[("主线", 1)]
            flat = paths if isinstance(paths, list) else [paths]
            self.assertTrue(any("shot-60.png" in p for p in flat), flat)
            self.assertTrue(any("alt.jpg" in p for p in flat), flat)
            closing = run.assembly._manifest_media_entries(path, kinds={"快讯", "速览"}, allow_duplicates=True)
            self.assertTrue(any("b.png" in str(v) for v in closing.values()), closing)
            self.assertTrue(any("c.png" in str(v) for v in closing.values()), closing)

    def test_closing_rejects_time_and_structure_overrides(self):
        rows = make_rows(False)
        shot = dict(id="a", closing_sentence="快讯一句", media="q1.png",
                    captions_key="快讯01", spoken="快讯一句")
        for key in ("start", "end", "duration", "template", "needle", "script", "scene_media"):
            choice = {"kind": "crop", "crop": [0.5, 0.5, 1], key: 0 if key != "scene_media" else []}
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "多余键"):
                run.compose([dict(shot)], {"a": choice}, rows, {"快讯01": ["q1.png"]})

    def test_closing_media_is_fixed_by_signed_manifest(self):
        rows = make_rows(False)
        shot = dict(id="a", closing_sentence="快讯一句", media="q1.png",
                    captions_key="快讯01", spoken="快讯一句")
        out = run.compose([dict(shot)], {"a": {"kind": "crop", "crop": [0.5, 0.5, 1]}}, rows, {"快讯01": ["q1.png"]})
        self.assertEqual(out[0]["media"], "q1.png")
        with self.assertRaisesRegex(ValueError, "签发清单固定"):
            run.compose([dict(shot)], {"a": {"kind": "crop", "crop": [0.5, 0.5, 1], "source": "other.png"}},
                        rows, {"快讯01": ["q1.png", "other.png"]})

    def test_closing_rejects_video_and_scene_kinds(self):
        rows = make_rows(False)
        for kind in ("video", "scene"):
            shot = dict(id="a", closing_sentence="快讯一句", media="q1.png",
                        captions_key="快讯01", spoken="快讯一句")
            item = {"kind": kind}
            if kind == "video":
                item["source"] = "q1.mp4"
            else:
                item["file"] = "x.html"
            with self.subTest(kind=kind), self.assertRaisesRegex(ValueError, "只允许 crop/split"):
                run.compose([dict(shot)], {"a": item}, rows, {"快讯01": ["q1.png"]})

    def test_crop_requires_source_in_manifest_and_valid_crop(self):
        rows = make_rows()
        shots = mainlineshots()
        shots.append(dict(id="a", captions_key="主线01", spoken="正文"))
        sources = mainlinesources()
        choices = mainlinechoices()
        choices["a"] = {"kind": "crop", "source": "wrong.png", "crop": [0.5, 0.5, 1]}
        with self.assertRaisesRegex(ValueError, "不属于"):
            run.compose([dict(s) for s in shots], choices, rows, sources)
        choices["a"] = {"kind": "crop", "source": "m1.png", "crop": [0.5, 0.5]}
        with self.assertRaisesRegex(ValueError, "取景参数无效"):
            run.compose([dict(s) for s in shots], choices, rows, sources)
        choices["a"] = {"kind": "crop", "source": "m1.png", "crop": [0.5, 0.5, 1]}
        result = run.compose([dict(s) for s in shots], choices, rows, sources)
        self.assertEqual(result[-1]["media"], "m1.png")

    def test_mainline_without_any_media_is_rejected(self):
        rows = make_rows()
        shots = [dict(id=f"m0{i}-line", captions_key=f"主线0{i}", spoken="正文") for i in range(1, 5)]
        choices = {f"m0{i}-line": {"kind": "text", "line": i, "focus": None, "hant": None} for i in range(1, 5)}
        with self.assertRaisesRegex(ValueError, "无任何实证画面"):
            run.compose(shots, choices, rows, mainlinesources())

    def test_text_kind_requires_line_and_signed_membership(self):
        rows = make_rows()
        shots = mainlineshots()
        choices = mainlinechoices()
        choices["m01-line"] = {"kind": "text"}
        with self.assertRaisesRegex(ValueError, "需要 line"):
            run.compose([dict(s) for s in shots], choices, rows, mainlinesources())
        choices["m01-line"] = {"kind": "text", "line": 5}
        with self.assertRaisesRegex(ValueError, "不属于本条目"):
            run.compose([dict(s) for s in shots], choices, rows, mainlinesources())

    def test_focus_must_be_signed_verbatim(self):
        rows = make_rows()
        shots = mainlineshots()
        choices = mainlinechoices()
        choices["m01-line"] = {"kind": "text", "line": 1, "focus": "自创词", "hant": "自创词"}
        with self.assertRaisesRegex(ValueError, "重点不在签发原文"):
            run.compose([dict(s) for s in shots], choices, rows, mainlinesources())

    def test_split_requires_line_unless_closing(self):
        rows = make_rows()
        shots = mainlineshots()
        choices = mainlinechoices()
        choices["m01-line"] = {"kind": "split", "source": "m1.png"}
        with self.assertRaisesRegex(ValueError, "split 需要 line"):
            run.compose([dict(s) for s in shots], choices, rows, mainlinesources())
        choices["m01-line"] = {"kind": "split", "source": "m1.png", "line": 1, "focus": None, "hant": None}
        result = run.compose([dict(s) for s in shots], choices, rows, mainlinesources())
        target = next(s for s in result if s["id"] == "m01-line")
        self.assertEqual(target["kind"], "split")
        self.assertEqual(target["fields"]["detail"], "一")

    def test_video_kind_requires_video_extension_and_rate_bounds(self):
        rows = make_rows()
        shots = mainlineshots()
        choices = mainlinechoices()
        sources = mainlinesources()
        sources["主线01"].append("demo.mp4")
        choices["m01-line"] = {"kind": "video", "source": "m1.png"}
        with self.assertRaisesRegex(ValueError, "演示视频文件"):
            run.compose([dict(s) for s in shots], choices, rows, sources)
        choices["m01-line"] = {"kind": "video", "source": "demo.mp4", "rate": 4.0}
        with self.assertRaisesRegex(ValueError, "rate 超出"):
            run.compose([dict(s) for s in shots], choices, rows, sources)
        choices["m01-line"] = {"kind": "video", "source": "demo.mp4", "media_start": 1.5, "rate": 1.25}
        result = run.compose([dict(s) for s in shots], choices, rows, sources)
        target = next(s for s in result if s["id"] == "m01-line")
        self.assertEqual(target["kind"], "video")
        self.assertEqual(target["media"], "demo.mp4")
        self.assertEqual(target["media_start"], 1.5)
        self.assertEqual(target["rate"], 1.25)

    def test_scene_kind_validates_file_lines_and_media(self):
        rows = make_rows()
        shots = mainlineshots()
        with tempfile.TemporaryDirectory() as tmp:
            scene_file = Path(tmp) / "scene.html"
            scene_file.write_text("<template><div data-composition-id='x'>一</div></template>", encoding="utf-8")
            for choice, pattern in (
                ({"kind": "scene", "file": str(scene_file), "lines": [1]}, None),
                ({"kind": "scene", "file": str(scene_file), "lines": [5]}, "跨条目"),
                ({"kind": "scene", "file": str(scene_file), "lines": [1],
                  "scene_media": ["not-in-manifest.png"]}, "不属于"),
            ):
                choices = mainlinechoices()
                choices["m01-line"] = choice
                if pattern is None:
                    result = run.compose([dict(s) for s in shots], choices, rows, mainlinesources())
                    target = next(s for s in result if s["id"] == "m01-line")
                    self.assertEqual(target["kind"], "scene")
                    self.assertEqual(target["scene_lines"], ["一"])
                    self.assertEqual(target["scene_lines_hant"], ["一"])
                else:
                    with self.assertRaisesRegex(ValueError, pattern):
                        run.compose([dict(s) for s in shots], choices, rows, mainlinesources())

    def test_scene_requires_existing_file(self):
        rows = make_rows()
        shots = mainlineshots()
        choices = mainlinechoices()
        choices["m01-line"] = {"kind": "scene", "file": "no-such-file.html", "lines": [1]}
        with self.assertRaisesRegex(ValueError, "场景文件不存在"):
            run.compose([dict(s) for s in shots], choices, rows, mainlinesources())

    def test_summary_caption_uses_full_manifest_union(self):
        rows = make_rows()
        shots = mainlineshots()
        shots.append(dict(id="teaser", captions_key="摘要", spoken="预告"))
        choices = mainlinechoices()
        choices["teaser"] = {"kind": "crop", "source": "m4.png", "crop": [0.5, 0.5, 1]}
        result = run.compose(shots, choices, rows, mainlinesources())
        teaser = next(s for s in result if s["id"] == "teaser")
        self.assertEqual(teaser["media"], "m4.png")

    def test_completed_output_must_match_receipt(self):
        with tempfile.TemporaryDirectory() as tmp:
            video = Path(tmp) / "phone.mp4"
            self.assertFalse(run.completed(video, "p", "preview"))
            video.write_bytes(b"data")
            with self.assertRaises(ValueError):
                run.completed(video, "p", "preview")
            run.assembly.write(video.with_suffix(".openmotion.json"),
                               {"project_sha256": "p", "preview_sha256": run.digest(video)})
            self.assertTrue(run.completed(video, "p", "preview"))
            with self.assertRaises(ValueError):
                run.completed(video, "other", "preview")
            video.write_bytes(b"changed")
            with self.assertRaises(ValueError):
                run.completed(video, "p", "preview")

    def test_changed_tool_blocks_production(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "assemble_daily.py"
            p.write_text("changed")
            with patch.object(run, "TOOLS", [p]), patch.object(run, "PACKAGING", []), \
                    self.assertRaisesRegex(ValueError, "维护授权"):
                run.check_tools()

    def test_crop_zoom_up_to_three_accepted(self):
        # 取景 zoom 是放大倍数：1 = 铺幅宽，2-3 = 拉近局部。x/y 保持归一化。
        import daily_run as run
        rows = [(("主线01", "a b c"), ("主線01", "a b c"))]
        sources = {"主线01": ["x.png"]}
        shots = [dict(id="story-001", template="editorial-body", para=2, step=0, count=1,
                      start=0.0, end=3.0, duration=3.0, spoken="spoken",
                      needle="spoken", fields={}, captions_key="主线01")]
        choices = {"story-001": {"kind": "crop", "source": "x.png", "crop": [0.5, 0.4, 2.0]}}
        out = run.compose([dict(s) for s in shots], choices, rows, sources)
        self.assertEqual(out[0]["crop"], [0.5, 0.4, 2.0])
        bad = {"story-001": {"kind": "crop", "source": "x.png", "crop": [0.5, 0.4, 3.5]}}
        with self.assertRaises(ValueError):
            run.compose([dict(s) for s in shots], bad, rows, sources)

    def test_repository_inputs_match_production_lock(self):
        with patch.object(run, "PACKAGING", [p for p in run.PACKAGING if p.is_relative_to(run.HERE)]):
            run.check_tools()
