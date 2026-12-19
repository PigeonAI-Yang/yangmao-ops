import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import daily_run as run


class FixedDailyTest(unittest.TestCase):
    def test_all_main_cuts_fit_program_frames(self):
        for length in range(60, 2000):
            cuts = run.split_frames(1128,1128+length,range(1128,3128,47))
            self.assertEqual((cuts[0],cuts[-1]),(1128,1128+length))
            self.assertTrue(all(60 <= b-a <= 135 for a,b in zip(cuts,cuts[1:])))

    def test_short_signed_section_opener_stays_one_shot(self):
        self.assertEqual(run.split_frames(9279, 9335, range(9279, 9400, 47)), [9279, 9335])

    def test_material_manifest_reads_legacy_table_and_numbered_paths(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "画面素材清单.md"
            path.write_text(
                "## 主线\n| # | 条目 | 截图路径 | 说明 |\n| 主线1 | x | a.png | ok |\n"
                "## 免费实用工具快闪\n1. **快讯01 Tool**：`b.png`\n",
                encoding="utf-8",
            )
            self.assertEqual(run.assembly.material_manifest(path), [("主线1", "a.png"), ("快讯01", "b.png")])

    def test_closing_never_accepts_time_or_file_overrides(self):
        for key in ("start","end","duration","media","source","template","needle","script"):
            shot = dict(id="a",closing_sentence="一句",media="a.png",spoken="一句")
            with self.subTest(key=key), self.assertRaisesRegex(ValueError,"截图只允许"):
                run.compose([shot],{"a":{"crop":[.5,.5,1],key:0}},[],{})

    def test_reject_main_omission_and_wrong_story(self):
        row = dict(id="a",captions_key="主线01",spoken="正文")
        sources = {"主线01":["correct.png"]}
        with self.assertRaisesRegex(ValueError,"素材不属于"):
            run.compose([row],{"a":{"source":"wrong.png","crop":[.5,.5,1]}},[],sources)
        with self.assertRaisesRegex(ValueError,"未展示主线原图"):
            run.compose([row],{"a":{"line":1,"focus":"文","hant":"文"}},
                        [(("主线01","正文"),("主線01","正文"))],sources)

    def test_resolves_legacy_mainline_key_from_manifest_source(self):
        row = dict(id="legacy", captions_key="主线05", spoken="Exa")
        sources = {"主线03": ["exa.png"]}
        rows = [(('主线03', 'Exa'), ('主線03', 'Exa'))]
        row2 = dict(id="legacy-line", captions_key="主线03", spoken="Exa")
        result = run.compose([row, row2], {"legacy": {"source": "exa.png", "crop": [.5, .5, 1]}, "legacy-line": {"line": 1, "focus": "Exa", "hant": "Exa"}}, rows, sources)
        self.assertEqual(result[0]["media"], "exa.png")

    def test_resolves_legacy_mainline_key_for_signed_caption(self):
        row = dict(id="legacy-caption", captions_key="主线05", spoken="Exa")
        image = dict(id="legacy-image", captions_key="主线03", spoken="Exa")
        sources = {"主线03": ["exa.png"]}
        rows = [(('主线03', 'Exa'), ('主線03', 'Exa'))]
        result = run.compose([row, image], {"legacy-caption": {"line": 1, "focus": "Exa", "hant": "Exa"}, "legacy-image": {"source": "exa.png", "crop": [.5, .5, 1]}}, rows, sources)
        self.assertEqual(result[0]["fields"]["detail"], "Exa")

    def test_resolves_legacy_mainline_row_number_for_signed_caption(self):
        rows = [
            [("主线01", "一"), ("主線01", "一")],
            [("主线02", "二"), ("主線02", "二")],
            [("主线03", "Exa"), ("主線03", "Exa")],
            [("主线04", "四"), ("主線04", "四")],
            [("快讯01", "快讯"), ("快訊01", "快訊")],
        ]
        shots = [
            dict(id=f"image-{i}", captions_key=f"主线0{i}", spoken="图")
            for i in range(1, 5)
        ] + [
            dict(id=f"line-{i}", captions_key=f"主线0{i}", spoken="正文")
            for i in range(1, 5)
        ] + [dict(id="legacy-caption", captions_key="主线05", spoken="Exa")]
        choices = {
            f"image-{i}": {"source": f"m{i}.png", "crop": [.5, .5, 1]}
            for i in range(1, 5)
        }
        line_text = {1: "一", 2: "二", 3: "Exa", 4: "四"}
        choices.update({f"line-{i}": {"line": i, "focus": text, "hant": text} for i, text in line_text.items()})
        choices["legacy-caption"] = {"line": 5, "focus": "Exa", "hant": "Exa"}
        result = run.compose(
            shots,
            choices,
            rows,
            {f"主线0{i}": [f"m{i}.png"] for i in range(1, 5)},
        )
        self.assertEqual(result[-1]["fields"]["detail"], "Exa")

    def test_completed_output_must_match_receipt(self):
        with tempfile.TemporaryDirectory() as tmp:
            video = Path(tmp)/"phone.mp4"
            self.assertFalse(run.completed(video,"p","preview"))
            video.write_bytes(b"data")
            with self.assertRaises(ValueError):
                run.completed(video,"p","preview")
            run.assembly.write(video.with_suffix(".openmotion.json"),
                               {"project_sha256":"p","preview_sha256":run.digest(video)})
            self.assertTrue(run.completed(video,"p","preview"))
            with self.assertRaises(ValueError):
                run.completed(video,"other","preview")
            video.write_bytes(b"changed")
            with self.assertRaises(ValueError):
                run.completed(video,"p","preview")

    def test_changed_tool_blocks_production(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp)/"assemble_daily.py"
            p.write_text("changed")
            with patch.object(run,"TOOLS",[p]), patch.object(run,"PACKAGING",[]), self.assertRaisesRegex(ValueError,"维护授权"):
                run.check_tools()

    def test_repository_inputs_match_production_lock(self):
        with patch.object(run, "PACKAGING", [p for p in run.PACKAGING if p.is_relative_to(run.HERE)]):
            run.check_tools()
