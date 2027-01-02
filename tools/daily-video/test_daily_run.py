import io
import json
import subprocess
import sys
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

    def test_tools_do_not_reference_retired_script_tree(self):
        retired_repo = "yangmao" + "-web"
        retired_script_dir = "scripts" + "/video"
        for path in run.HERE.iterdir():
            if path.suffix not in {".py", ".mjs", ".md"}:
                continue
            text = path.read_text(encoding="utf-8")
            self.assertNotIn(retired_repo, text, path.name)
            self.assertNotIn(retired_script_dir, text, path.name)

    def test_signed_rows_supports_multiline_cn_and_hant_blocks(self):
        """Item 623: daily_run.signed_rows 原生支持多行 [主线01]/[主線01] 块格式并校验简繁对齐。"""
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            (folder / "screen-captions.txt").write_text(
                "[主线01·头条] 圣诞重置季\n· OpenAI 重置\n[工具1] Alma\n",
                encoding="utf-8",
            )
            (folder / "screen-captions-zh-hant.txt").write_text(
                "[主線01·頭條] 聖誕重置季\n· OpenAI 重置\n[工具1] Alma\n",
                encoding="utf-8",
            )
            rows = run.signed_rows(folder)
            self.assertEqual(len(rows), 3)
            self.assertEqual(rows[0][0], ("主线01", "圣诞重置季"))
            self.assertEqual(rows[0][1], ("主線01", "聖誕重置季"))
            self.assertEqual(run.normalize_signed_key(rows[0][1][0]), rows[0][0][0])

    def test_inventory_merges_supplemental_token_manifest(self):
        """Item 623: 同目录存在 画面素材清单-机器令牌增补.md 时自动叠加，不改签发正本。"""
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            img = folder / "proof.png"
            img.write_bytes(b"png")
            (folder / "画面素材清单.md").write_text(
                "# 签发正本\n1. **主线01 标题**：纯文字描述，无机器令牌\n",
                encoding="utf-8",
            )
            (folder / "画面素材清单-机器令牌增补.md").write_text(
                f"# 令牌增补\n1. **主线01 标题**\n   - 实证图：`{img}`\n",
                encoding="utf-8",
            )
            sources = run.inventory(folder)
            self.assertEqual(sources["主线01"], [str(img.resolve())])

    def test_preflight_catches_zero_tokens_and_passes_with_supplement(self):
        """Item 623: preflight 上游门禁拦住零令牌清单，并认领增补清单后放行。"""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            rev = root / "video/episodes/2026-12-26/revisions/daily-v1"
            rev.mkdir(parents=True)
            img = rev / "proof.png"
            img.write_bytes(b"png")
            (rev / "script.txt").write_text("开场口播", encoding="utf-8")
            (rev / "screen-captions.txt").write_text("[主线01·头条] 标题\n· 要点一\n", encoding="utf-8")
            (rev / "screen-captions-zh-hant.txt").write_text("[主線01·頭條] 標題\n· 要點一\n", encoding="utf-8")
            (rev / "画面素材清单.md").write_text("# 纯文字清单\n1. **主线01**：无路径\n", encoding="utf-8")
            with patch.object(run.assembly, "R", root):
                with self.assertRaisesRegex(ValueError, "上游供稿 preflight 未通过"):
                    run.preflight("2026-12-26", "daily-v1")
                (rev / "画面素材清单-机器令牌增补.md").write_text(
                    f"1. **主线01**\n   - 图：`{img}`\n", encoding="utf-8"
                )
                report = run.preflight("2026-12-26", "daily-v1")
                self.assertTrue(report["ok"])
                self.assertTrue(report["supplement_used"])
                self.assertEqual(report["caption_rows"], 2)
                self.assertEqual(report["manifest_keys"], ["主线01"])

    def test_export_auto_defers_x_without_cover_and_all_blocks(self):
        """Item 623: export --editions auto 无封面时放行简繁并落盘 x-edition-pending.json；--editions all 严禁无封面硬出。"""
        import argparse, json
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            day, rev_name, cut = "2026-12-26", "daily-v1", "cut01"
            frozen = root / "video/episodes" / day / "revisions" / rev_name
            voice = root / "video/episodes" / day / "production" / rev_name / "voice-zh-CN"
            frozen.mkdir(parents=True)
            voice.mkdir(parents=True)
            (frozen / "script.txt").write_text("口播正文", encoding="utf-8")
            (frozen / "screen-captions.txt").write_text("主线01｜标题\n", encoding="utf-8")
            (frozen / "screen-captions-zh-hant.txt").write_text("主線01｜標題\n", encoding="utf-8")
            (frozen / "画面素材清单.md").write_text("# 清单\n", encoding="utf-8")
            approved = run.digest(frozen / "script.txt")
            (voice / "episode.json").write_text(json.dumps({"approved_sha256": approved}), encoding="utf-8")
            (voice / "timings.json").write_text("{}", encoding="utf-8")

            media_root = root / "media"
            out = media_root / (day + "-daily") / rev_name / "fixed" / cut / rev_name
            out.mkdir(parents=True)
            design = out / "pictures.json"
            design.write_text("{}", encoding="utf-8")
            projs = [out / f"openmotion-zh-{lang}-review-{cut}" for lang in ("CN", "Hant")]
            for p in projs:
                p.mkdir(parents=True)
                (p / "captions.srt").write_text("1\n00:00:00,000 --> 00:00:01,000\nhello\n", encoding="utf-8")
            fps = ["fp-cn", "fp-hant"]
            for lang, fp in zip(("CN", "Hant"), fps):
                ph = out / f"phone-{lang}.mp4"
                ph.write_bytes(b"preview")
                run.assembly.write(ph.with_suffix(".openmotion.json"),
                                   {"project_sha256": fp, "preview_sha256": run.digest(ph)})
            run.assembly.write(out / "preview-inputs.json", fps)
            run.assembly.write(out / "inputs.json",
                               {"files": run.inputs(design, voice, frozen), "projects": fps})

            dest = out / "delivery"
            videos = [dest / f"{day}-yangmao-zh-CN.mp4", dest / "YouTube-繁中" / f"{day}-yangmao-zh-Hant.mp4"]
            for v, fp in zip(videos, fps):
                v.parent.mkdir(parents=True, exist_ok=True)
                v.write_bytes(b"mp4")
                run.assembly.write(v.with_suffix(".openmotion.json"),
                                   {"project_sha256": fp, "video_sha256": run.digest(v)})

            real_path = run.Path
            def fake_path(*a, **kw):
                if a == ("G:/Yangmao-Media/video",):
                    return media_root
                return real_path(*a, **kw)

            args_all = argparse.Namespace(stage="export", date=day, revision=rev_name,
                                          approved=approved[:12], cut=cut, editions="all", covers_dir=None, review="ok")
            args_auto = argparse.Namespace(stage="export", date=day, revision=rev_name,
                                           approved=approved[:12], cut=cut, editions="auto", covers_dir=None, review="ok")
            with patch.object(run.assembly, "R", root), \
                 patch.object(run, "ASSETS_ROOT", root / "empty-assets"), \
                 patch.object(run, "Path", side_effect=fake_path), \
                 patch.object(run, "check_tools"), \
                 patch.object(run, "verify", return_value=0), \
                 patch.object(run, "fingerprint", side_effect=lambda p: fps[0] if "zh-CN" in str(p) else fps[1]), \
                 patch.object(run, "gate"), \
                 patch.object(run, "probe_video", return_value={"nb_frames": 100}), \
                 patch.object(run.subprocess, "check_output", return_value="frames: 100\nFLASH-SCAN PASS\n"):
                with self.assertRaisesRegex(ValueError, "缺少四比例封面"):
                    run.run(args_all)
                run.run(args_auto)
                pending = dest / "x-edition-pending.json"
                self.assertTrue(pending.is_file())
                payload = json.loads(pending.read_text(encoding="utf-8"))
                self.assertEqual(payload["status"], "deferred_waiting_official_cover")
                self.assertIn("--editions x", payload["next_command"])
                self.assertIn("cover-4x3.png", payload["required_covers"])

    def test_sync_and_verify_cover_set_enforces_four_ratios_and_youtube_jpeg(self):
        """Item 624: 仅放 cover-16x9.png 时自动整套同步四比例与真 JPEG YouTube 缩略图；缺任一比例硬拦截。"""
        from PIL import Image
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            day = "2026-12-26"
            assets = root / "assets"
            src = assets / day / "covers"
            frozen = root / "frozen"
            dest = root / "delivery"
            src.mkdir(parents=True)
            frozen.mkdir(parents=True)

            # 只造 16x9 缺少 4x3/3x4/9x16 -> 必须硬拦截
            Image.new("RGB", (1920, 1080), (255, 220, 0)).save(src / "cover-16x9.png", format="PNG")
            with patch.object(run, "ASSETS_ROOT", assets):
                with self.assertRaisesRegex(ValueError, "cover-4x3.png, cover-3x4.png, cover-9x16.png"):
                    run.sync_and_verify_cover_set(day, frozen, dest)

            # 补齐其余三比例，同时模拟历史问题：封面-YouTube.jpg 实为 PNG 伪装
            Image.new("RGB", (1440, 1080), (20, 20, 20)).save(src / "cover-4x3.png", format="PNG")
            Image.new("RGB", (1080, 1440), (20, 20, 20)).save(src / "cover-3x4.png", format="PNG")
            Image.new("RGB", (1080, 1920), (20, 20, 20)).save(src / "cover-9x16.png", format="PNG")
            Image.new("RGB", (1920, 1080), (255, 220, 0)).save(src / "封面-YouTube.jpg", format="PNG")
            (src / "covers-manifest.txt").write_text("# manifest\n", encoding="utf-8")

            # 即使 delivery 里先手放了同一张 cover-16x9.png，也会自动补齐其余三张+清单+真 JPEG
            with patch.object(run, "ASSETS_ROOT", assets):
                verified = run.sync_and_verify_cover_set(day, frozen, dest)
            for name in ("cover-16x9.png", "cover-4x3.png", "cover-3x4.png", "cover-9x16.png", "covers-manifest.txt"):
                self.assertTrue((dest / name).is_file(), f"missing {name}")
            yt = dest / "YouTube-繁中" / "封面-YouTube.jpg"
            self.assertTrue(yt.is_file())
            self.assertLessEqual(yt.stat().st_size, run.YOUTUBE_COVER_MAX_BYTES)
            with Image.open(yt) as im:
                self.assertEqual(im.format, "JPEG")
                self.assertEqual(im.size, (1920, 1080))
            self.assertEqual(verified["cover-4x3.png"], "1440x1080")
            self.assertEqual(verified["cover-3x4.png"], "1080x1440")

            # 比例错配必须硬拦截
            bad = root / "bad-covers"
            bad.mkdir()
            Image.new("RGB", (1920, 1080), (1, 1, 1)).save(bad / "cover-16x9.png")
            Image.new("RGB", (1920, 1080), (1, 1, 1)).save(bad / "cover-4x3.png")  # 错把16:9当4:3
            Image.new("RGB", (1080, 1440), (1, 1, 1)).save(bad / "cover-3x4.png")
            Image.new("RGB", (1080, 1920), (1, 1, 1)).save(bad / "cover-9x16.png")
            with self.assertRaisesRegex(ValueError, "长宽比不符合 4:3"):
                run.sync_and_verify_cover_set(day, frozen, root / "delivery-bad", covers_dir=bad)

    def test_write_publish_manifest_generates_four_platform_payload(self):
        """Item 629: write_publish_manifest 自动组装四平台 publish.json（含繁中字幕与全套封面）。"""
        import json
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            frozen = root / "frozen"
            dest = root / "delivery"
            (dest / "YouTube-繁中").mkdir(parents=True)
            frozen.mkdir(parents=True)
            (frozen / "标题-B站.txt").write_text("圣诞重置季：OpenAI 第二轮重置", encoding="utf-8")
            (frozen / "简介-B站.txt").write_text("今天四条核心AI情报。", encoding="utf-8")
            (frozen / "短标题-视频号.txt").write_text("明早8点AI重置", encoding="utf-8")
            (frozen / "简介-视频号.txt").write_text("视频号简介正文。", encoding="utf-8")
            (frozen / "x-video-post.txt").write_text("X 完整无外链随帖。\n\n要点一", encoding="utf-8")
            pinned = "📌 本期羊毛团日报时间轴（点时间直接跳）：\n00:00 今日重点速览\n00:43 主线一"
            (dest / "B站置顶评论-章节导读.txt").write_text(pinned, encoding="utf-8")
            for rel in ("cover-16x9.png", "cover-4x3.png", "cover-3x4.png", "cover-9x16.png",
                        "2026-12-26-yangmao-zh-CN.mp4", "2026-12-26-yangmao-X.mp4",
                        "YouTube-繁中/2026-12-26-yangmao-zh-Hant.mp4",
                        "YouTube-繁中/2026-12-26-yangmao-zh-Hant.srt",
                        "YouTube-繁中/封面-YouTube.jpg"):
                (dest / rel).write_bytes(b"ok")
            out = run.write_publish_manifest("2026-12-26", "daily-v1", frozen, dest)
            self.assertEqual(out, dest / "publish.json")
            data = json.loads(out.read_text(encoding="utf-8"))
            self.assertEqual(data["version"], 1)
            self.assertEqual(set(data["platforms"]), {"bilibili", "channels", "youtube", "x"})
            self.assertEqual(data["platforms"]["bilibili"]["title"], "圣诞重置季：OpenAI 第二轮重置")
            self.assertEqual(data["platforms"]["bilibili"]["pinned_comment"], pinned)
            self.assertEqual(data["platforms"]["channels"]["shortTitle"], "明早8点AI重置")
            self.assertEqual(data["platforms"]["youtube"]["subtitle"], "YouTube-繁中/2026-12-26-yangmao-zh-Hant.srt")
            self.assertFalse(data["platforms"]["youtube"]["made_for_kids"])
            self.assertIn("要点一", data["platforms"]["x"]["text"])

    def write_sample_shots_fixture(self, root):
        project = root / "cut01" / "openmotion-zh-CN-review-cut01"
        project.mkdir(parents=True)
        (project / "index.html").write_text('<main data-composition-id="main" data-fps="24"></main>', encoding="utf-8")
        timeline_rows = [
            {"shot": "story-001", "start": 1.0, "end": 3.0, "spoken": "第一句"},
            {"shot": "story-002", "start": 3.0, "end": 4.5, "spoken": "第二句"},
            {"shot": "body-chrome", "start": 1.0, "end": 4.5, "spoken": "底框"},
        ]
        guide_rows = [
            {"id": "story-001", "start": 1.0, "end": 3.0, "spoken": "第一句"},
            {"id": "story-002", "start": 3.0, "end": 4.5, "spoken": "第二句"},
        ]
        (project / "timeline.json").write_text(json.dumps({"shots": timeline_rows}, ensure_ascii=False), encoding="utf-8")
        (project.parent / "guide.json").write_text(json.dumps({"shots": guide_rows}, ensure_ascii=False), encoding="utf-8")
        return project

    def test_sample_shot_plan_reads_project_fps_and_matches_timeline_frames(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = self.write_sample_shots_fixture(Path(tmp))
            plan = run.sample_shot_plan(project)
            self.assertEqual(plan["fps"], 24)
            self.assertEqual([row["frame"] for row in plan["shots"]], [48, 90])
            self.assertEqual(plan["shots"][0]["timeline_start_frame"], 24)
            self.assertEqual(plan["shots"][0]["timeline_end_frame"], 72)
            self.assertEqual(plan["shots"][1]["timeline_start_frame"], 72)
            self.assertEqual(plan["shots"][1]["timeline_end_frame"], 108)
            for row in plan["shots"]:
                self.assertEqual(row["frame"], run.round_timeline_frame(row["mid_sec"], 24))
                self.assertLess(row["timeline_start_frame"], row["timeline_end_frame"])

    def test_sample_shot_plan_reports_missing_guide_and_timeline(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = self.write_sample_shots_fixture(Path(tmp))
            guide = project.parent / "guide.json"
            guide_text = guide.read_text(encoding="utf-8")
            guide.unlink()
            with self.assertRaisesRegex(ValueError, "缺少 guide.json"):
                run.sample_shot_plan(project)
            guide.write_text(guide_text, encoding="utf-8")
            (project / "timeline.json").unlink()
            with self.assertRaisesRegex(ValueError, "缺少 timeline.json"):
                run.sample_shot_plan(project)

    def test_sample_shot_plan_rejects_guide_timeline_mismatch(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = self.write_sample_shots_fixture(Path(tmp))
            timeline_path = project / "timeline.json"
            timeline = json.loads(timeline_path.read_text(encoding="utf-8"))
            timeline["shots"][0]["end"] = 3.5
            timeline_path.write_text(json.dumps(timeline, ensure_ascii=False), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "guide/timeline end 不一致"):
                run.sample_shot_plan(project)

    def test_sample_shots_invokes_renderer_with_integer_spans_and_writes_contact_sheet(self):
        from PIL import Image
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            project = self.write_sample_shots_fixture(root)
            before_project_files = sorted(path.name for path in project.iterdir())
            payload = io.BytesIO()
            Image.new("RGB", (32, 18), (200, 30, 30)).save(payload, format="JPEG")
            payload = payload.getvalue()
            calls = []

            def fake_run(cmd, check=False):
                calls.append([str(part) for part in cmd])
                if cmd[0] == "node":
                    render_dir = Path(cmd[3])
                    render_dir.mkdir(parents=True, exist_ok=True)
                    (render_dir / "part-0.mp4").write_bytes(b"fake-video")
                elif cmd[0] == "ffmpeg":
                    Path(cmd[-1]).write_bytes(payload)
                return subprocess.CompletedProcess(cmd, 0)

            output = root / "sample-output"
            with patch.object(run.subprocess, "run", fake_run):
                contact = run.sample_shots(project, output, workers=1)

            node_call = next(call for call in calls if call[0] == "node")
            self.assertEqual(node_call[4], "48:91")
            self.assertEqual(node_call[5], "48")
            self.assertEqual(node_call[6], "1")
            self.assertEqual(node_call[7], "full")
            ffmpeg_calls = [call for call in calls if call[0] == "ffmpeg"]
            self.assertEqual(len(ffmpeg_calls), 2)
            self.assertIn("select=eq(n\\,0)", ffmpeg_calls[0])
            self.assertIn("select=eq(n\\,42)", ffmpeg_calls[1])
            self.assertTrue(contact.is_file())
            report = json.loads((output / "sample-shots.json").read_text(encoding="utf-8"))
            self.assertEqual([row["frame"] for row in report["shots"]], [48, 90])
            self.assertEqual(sorted(path.name for path in project.iterdir()), before_project_files)

    def test_help_lists_sample_shots(self):
        result = subprocess.run([sys.executable, str(Path(run.__file__)), "--help"], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("sample-shots", result.stdout)
