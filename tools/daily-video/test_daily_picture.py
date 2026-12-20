import tempfile
import unittest
from pathlib import Path

from PIL import Image

from daily_picture import (scene_crop, scene_split, scene_text, scene_video,
                           validate_scene_html, scene_passthrough, scene)


TMP = tempfile.TemporaryDirectory()
MEDIA = str(Path(TMP.name) / "m01.png")
Image.new("RGB", (800, 500), (240, 240, 240)).save(MEDIA)


def shot(kind_detail="正文行一", focus=None, span=None):
    return dict(
        id="m01", duration=4.0, captions_key="主线01", step=0, count=3,
        fields={"detail": kind_detail}, focus=focus, span=span, crop=[0.5, 0.5, 1],
        media=MEDIA,
    )


class PictureSceneTest(unittest.TestCase):
    def test_crop_scene_has_image_and_no_opacity_entrance(self):
        html = scene_crop(shot(), "assets/body/m01.png")
        self.assertIn("m01", html)
        self.assertIn("assets/body/m01.png", html)
        self.assertNotIn("opacity:0", html)
        self.assertIn("window.__timelines", html)

    def test_split_scene_has_text_column_and_image_card(self):
        s = shot(focus="要点", span=[2, 4])
        s["layout"] = {"side": "right", "ratio": 0.42, "fit": "contain"}
        html = scene_split(s, "assets/body/m01.png")
        self.assertIn('data-kicker="1"', html)
        self.assertIn('data-detail="1"', html)
        self.assertIn("assets/body/m01.png", html)
        self.assertIn("object-fit:contain", html)

    def test_split_scene_without_line_still_renders_image(self):
        s = shot()
        s["fields"] = {}
        html = scene_split(s, "assets/body/m01.png")
        self.assertIn("assets/body/m01.png", html)

    def test_text_scene_renders_verbatim_detail_and_focus(self):
        s = shot("第一段正文内容", focus="正文", span=[2, 4])
        html = scene_text(s)
        self.assertIn("第一<b", html)
        self.assertIn('data-focus="1"', html)

    def test_video_scene_uses_player_card_with_clock_attributes(self):
        s = shot()
        s["media_start"] = 1.5
        s["rate"] = 1.25
        s["layout"] = {"fit": "cover"}
        html = scene_video(s, "assets/body/m01.mp4")
        self.assertIn("<video", html)
        self.assertIn('data-media-start="1.500"', html)
        self.assertIn('data-playback-rate="1.25"', html)
        self.assertIn('data-has-audio="false"', html)
        self.assertIn("muted", html)
        self.assertIn("object-fit:cover", html)
        # 渲染管线帧替换只复制盒几何：video 元素本体不允许 transform
        vid_tag = html[html.index("<video"):html.index("</video>")]
        self.assertNotIn("transform", vid_tag)

    def test_scene_dispatch_by_kind(self):
        s = shot()
        for kind in ("crop", "split", "text", "video"):
            s["kind"] = kind
            html = scene(s, "assets/body/m01.png")
            self.assertIn("m01", html)

    def test_validate_scene_html_accepts_wellformed(self):
        good = (
            "<template><div data-composition-id=\"s1\" data-width=\"1920\" data-height=\"1080\" "
            "data-duration=\"4\"><script>window.__timelines[\"s1\"]=gsap.timeline();</script></div></template>"
        )
        self.assertEqual(validate_scene_html(good, "s1"), [])

    def test_validate_scene_html_rejects_missing_structure(self):
        problems = validate_scene_html("<template><div>nothing</div></template>", "s1")
        joined = " ".join(problems)
        self.assertIn("data-composition-id", joined)
        self.assertIn("1920x1080", joined)
        self.assertIn("data-duration", joined)
        self.assertIn("__timelines", joined)

    def test_validate_scene_html_rejects_external_and_placeholder(self):
        bad = (
            "<template><div data-composition-id=\"s1\" data-width=\"1920\" data-height=\"1080\" "
            "data-duration=\"4\"><img src=\"http://evil.com/x.png\"/>"
            "<script>window.__timelines[\"s1\"]=gsap.timeline();</script>{{占位}}</div></template>"
        )
        joined = " ".join(validate_scene_html(bad, "s1"))
        self.assertIn("外部网络引用", joined)
        self.assertIn("占位残留", joined)

    def test_scene_passthrough_rewrites_assets_and_duration(self):
        html_src = (
            "<template><div data-composition-id=\"s1\" data-width=\"1920\" data-height=\"1080\" "
            "data-duration=\"99\"><img src=\"J:/media/pic.png\"/>"
            "<script>window.__timelines[\"s1\"]=gsap.timeline();</script></div></template>"
        )
        s = shot()
        s["id"] = "s1"
        out = scene_passthrough(s, html_src, {"J:/media/pic.png": "assets/body/s1-pic.png"})
        self.assertIn("assets/body/s1-pic.png", out)
        self.assertNotIn("J:/media/pic.png", out)
        self.assertIn('data-duration="4.0"', out)
