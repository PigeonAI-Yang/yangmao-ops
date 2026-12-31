"""Regression tests for the fixed miejiang-find outro promo strip."""
import json
import re
import tempfile
import unittest
from pathlib import Path

import assemble_daily

HERE = Path(__file__).resolve().parent
OUTRO = HERE / "video/templates/openmotion-projects/miejiang-find/compositions/outro.html"
MOTION = HERE / "video/templates/openmotion-projects/miejiang-find/motion.css"


class OutroPromoTest(unittest.TestCase):
    def test_template_declares_optional_promo_and_fixed_motion_cue(self):
        src = OUTRO.read_text(encoding="utf-8")
        match = re.search(r"data-composition-variables='([^']+)'", src)
        self.assertIsNotNone(match)
        variables = json.loads(match.group(1))
        promo = next((row for row in variables if row.get("id") == "promo"), None)
        self.assertIsNotNone(promo)
        self.assertEqual(promo["type"], "string")
        self.assertEqual(promo["default"], assemble_daily.OUTRO_PROMO_ZH_CN)
        self.assertIn(f'data-var-text="promo">{assemble_daily.OUTRO_PROMO_ZH_CN}</div>', src)
        self.assertIn('data-duration="4.63"', src)
        self.assertIn('motion.fromTo("#artboard-promo",{opacity:0,y:14},{opacity:1,y:0,duration:.34,ease:"power2.out"},1.54);', src)
        self.assertIn('motion.fromTo("#artboard-accent",{opacity:0,y:12},{opacity:1,y:0,duration:.31,ease:"power2.out"},1.54);', src)

    def test_promo_style_uses_ink_on_warm_paper_and_safe_geometry(self):
        css = MOTION.read_text(encoding="utf-8")
        block = re.search(r"#artboard-promo \{(?P<body>.*?)\n\}", css, re.S)
        self.assertIsNotNone(block)
        body = block.group("body")
        self.assertIn("left:240px", body)
        self.assertIn("top:862px", body)
        self.assertIn("color:#1C1917", body)
        self.assertIn("background:#FFFDF2", body)
        self.assertIn("font:900 30px/1.12 YangmaoDisplay", body)
        self.assertIn("white-space:nowrap", body)
        self.assertNotIn("background:#FFD43B", body)

    def test_clone_hant_converts_promo_to_approved_traditional_wording(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp) / "openmotion-zh-CN-review-test"
            project.mkdir()
            (project / "index.html").write_text(
                '<!doctype html><html lang="zh-CN"><body><div id="artboard-promo">'
                + assemble_daily.OUTRO_PROMO_ZH_CN + "</div></body></html>",
                encoding="utf-8",
            )
            hant = assemble_daily.clone_hant(project)
            converted = (hant / "index.html").read_text(encoding="utf-8")
            self.assertIn(assemble_daily.OUTRO_PROMO_ZH_HANT, converted)
            self.assertNotIn(assemble_daily.OUTRO_PROMO_ZH_HANT_MECHANICAL, converted)
            self.assertIn('lang="zh-Hant"', converted)

    def test_promo_copy_avoids_urls_banned_channel_and_transaction_terms(self):
        banned = (
            "二维码", "QQ", "合租", "拼车", "代充", "分销站", "支付宝", "微信", "发卡", "下单",
            "ymtuan.live", "shop.ymtuan.live", "http", "www", ".live", ".com",
        )
        for text in (assemble_daily.OUTRO_PROMO_ZH_CN, assemble_daily.OUTRO_PROMO_ZH_HANT):
            for term in banned:
                self.assertNotIn(term, text)
        template = OUTRO.read_text(encoding="utf-8")
        for term in ("ymtuan.live", "shop.ymtuan.live", "http", "www", ".live", ".com"):
            self.assertNotIn(term, template)


if __name__ == "__main__":
    unittest.main()
