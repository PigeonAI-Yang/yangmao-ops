import json
import tempfile
import unittest
from pathlib import Path

from daily_visual_check import check_mix, copy_errors, visual_issues


class VisualGateTest(unittest.TestCase):
    def test_numeric_bounds(self):
        def seq(kinds):
            return [(str(i), k) for i, k in enumerate(kinds)]
        balanced = ["rows", "rows", "split", "photo", "quote"] * 3 + ["rows", "photo", "quote", "photo", "split"]
        self.assertEqual(check_mix(seq(balanced)), [])  # 7/20 including runs of exactly two
        self.assertIn("35%", " ".join(check_mix(seq(balanced[:-1]))))
        self.assertIn("连续 rows 3", " ".join(check_mix(seq(["rows"] * 3 + ["photo", "split", "quote"] * 3))))
        self.assertIn("只有 2", " ".join(check_mix(seq(["photo", "split", "other"]))))

    def test_display_not_spoken(self):
        self.assertEqual(copy_errors("字幕", "社群高峰時段一直有 2 個選項，第三方實測。"), [])
        self.assertEqual(len(copy_errors("字幕", "这款工具提供兩個選項")), 2)

    def test_real_template_image_and_html_copy(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            project = root / "project"
            comps = project / "compositions"
            comps.mkdir(parents=True)
            images = root / "source-media"
            images.mkdir()
            svg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40"/></svg>'
            (images / "sample.svg").write_text(svg)
            (images / "sample-full.svg").write_text("original")
            (project / "used.svg").write_text(svg)
            voice = root / "voice-zh-Hant"
            voice.mkdir()
            (voice / "episode.json").write_text(json.dumps({"caption_display": ["2 個"], "spoken": ["两个"]}))
            renders = {"a": '<img src="used.svg">', "b": '<div class="steps">步驟</div>',
                       "c": '<div class="evidence">引述</div>'}
            mounts = [{"data-composition-id": k, "data-composition-src": f"compositions/{k}.html",
                       "data-start": n, "data-duration": 1} for n, k in enumerate(renders)]
            timeline = {"shots": [{"shot": k} for k in renders], "captions": [], "duration": 3}
            def render():
                for k, dom in renders.items():
                    (comps / f"{k}.html").write_text(
                        f'<template><div data-composition-id="{k}"><div class="visual">{dom}</div></div></template>',
                        encoding="utf-8")
                return "\n".join(visual_issues(project, timeline, mounts, "zh-Hant"))
            self.assertEqual(render(), "")
            renders["a"] = '<div style="display:none"><img src="used.svg"></div><p>两項、三款</p>'
            (comps / "unused.html").write_text('<img src="used.svg">')
            errors = render()
            for message in ("只有 2", "素材未上屏：sample.svg", "简体字：两", "三款"):
                self.assertIn(message, errors)
