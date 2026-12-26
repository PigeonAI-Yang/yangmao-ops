# -*- coding: utf-8 -*-
"""test_screen_copy_gate.py — 屏显完整文案层机器校验回归测试（站长 2026-12-09 定案）

防线：分镜屏显文字必须逐行是签发稿 screen-captions.txt 原文行的组成部分，
压缩/改写/自创词组即拒装；被引用块的细节单元必须完整覆盖。
改校验逻辑后必须重跑本测试确认拦得住。
"""
import json
import unittest
from pathlib import Path

from screen_copy_gate import parse_captions, validate_screen_copy

CAPS_1208 = Path("J:/PigeonYang/yangmao-workspace/video/episodes/2026-12-08/revisions/daily-v2/screen-captions.txt")

CAPS_MINI = """片头钩子｜某产品重复扣费 紧急修复
开场｜羊毛团日报 2026-12-09

主线01｜某产品 v2.0 修复 2 处重复计费漏洞
主线01·漏洞1｜暂停或恢复会话后 首条消息偶发被发 2 遍 用量按 2 次计算
主线01·行动｜付费用户立即升级止损｜同版新增远程控制 后台任务 会话分叉

快讯01｜某开源扶持计划
快讯01·细节｜3 月启动持续滚动评审 核心维护者申 6 个月 Pro（价值 $1,200）｜无 star 硬门槛

片尾｜要查 AI 羊毛资讯 来逛逛羊毛团
"""


def board_with(shots):
    return {"entries": [], "shots": shots}


def mid_shot(sid, headline, fields, kicker="x"):
    return {"id": sid, "para": 1, "needle": "x", "template": "miejiang-ppt-mid",
            "kicker": kicker, "headline": headline, "fields": fields,
            "sourceLine": "随便什么来源行", "media": None}


class ScreenCopyGateTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.caps = Path(__file__).parent / "_test_caps_mini.txt"
        cls.caps.write_text(CAPS_MINI, encoding="utf-8")

    @classmethod
    def tearDownClass(cls):
        cls.caps.unlink(missing_ok=True)

    def test_verbatim_full_coverage_passes(self):
        shots = [
            mid_shot("m01-a", "某产品 v2.0 修复 2 处重复计费漏洞", {}),
            mid_shot("m01-b", "暂停或恢复会话后 首条消息偶发被发 2 遍 用量按 2 次计算",
                     {"bullet1": "付费用户立即升级止损", "bullet2": "同版新增远程控制 后台任务 会话分叉"}),
        ]
        self.assertEqual(validate_screen_copy(board_with(shots), self.caps), [])

    def test_compressed_fragments_rejected(self):
        """12-08 真实失败模式：碎片词组压缩原文。"""
        shots = [mid_shot("m01-b", "暂停恢复后 首条消息发两遍",
                          {"bullet1": "暂停或恢复会话触发", "bullet2": "首条消息偶发重复"})]
        probs = validate_screen_copy(board_with(shots), self.caps)
        self.assertGreaterEqual(len(probs), 3)
        self.assertTrue(all("组成部分" in p for p in probs))

    def test_fabricated_text_rejected(self):
        shots = [mid_shot("q01-x", "价值 1200 美元", {"bullet1": "编辑部自己编的一句话"})]
        probs = validate_screen_copy(board_with(shots), self.caps)
        self.assertGreaterEqual(len(probs), 2)

    def test_missing_detail_units_rejected(self):
        """verbatim 全是原文但整条细节单元漏掉=压缩。"""
        shots = [mid_shot("q01-x", "某开源扶持计划",
                          {"bullet1": "3 月启动持续滚动评审 核心维护者申 6 个月 Pro（价值 $1,200）"})]
        probs = validate_screen_copy(board_with(shots), self.caps)
        self.assertTrue(any("未上屏" in p for p in probs), probs)

    def test_multi_unit_concatenation_covers_each(self):
        """一条屏显拼接同行连续单元，各组成单元都算覆盖。"""
        shots = [mid_shot("q01-x", "某开源扶持计划",
                          {"bullet1": "3 月启动持续滚动评审 核心维护者申 6 个月 Pro（价值 $1,200）｜无 star 硬门槛".replace("｜", " ")})]
        # 注意：空格拼接不是 ｜ 拼接的原文组成部分——空格在归一化中被去掉，应当等价命中
        probs = validate_screen_copy(board_with(shots), self.caps)
        self.assertEqual(probs, [], probs)

    def test_kicker_and_sourceline_exempt(self):
        shots = [mid_shot("q01-x", "某开源扶持计划",
                          {"bullet1": "3 月启动持续滚动评审 核心维护者申 6 个月 Pro（价值 $1,200）", "bullet2": "无 star 硬门槛"},
                          kicker="随便什么黄标")]
        probs = validate_screen_copy(board_with(shots), self.caps)
        self.assertEqual(probs, [], probs)

    def test_missing_captions_file_is_supply_gap(self):
        probs = validate_screen_copy(board_with([]), "不存在的路径.txt")
        self.assertTrue(any("供稿缺口" in p for p in probs))

    @unittest.skipUnless(CAPS_1208.exists(), "12-08 签发稿不在本机")
    def test_regression_1208_compressed_board_fully_rejected(self):
        """12-08 压缩版正式分镜表（站长抓包的那版）在新闸门下必须大量命中。"""
        sb = Path("G:/Yangmao-Media/video/2026-12-08-daily/daily-v2/storyboard.json")
        if not sb.exists():
            self.skipTest("12-08 分镜表不在本机")
        board = json.loads(sb.read_text(encoding="utf-8-sig"))
        probs = validate_screen_copy(board, CAPS_1208)
        self.assertGreater(len(probs), 50, f"压缩版必须被拒装，实际只命中 {len(probs)}")

    def test_parser_structure(self):
        blocks = parse_captions(CAPS_MINI)
        self.assertEqual([b["key"] for b in blocks], ["片头钩子", "开场", "主线01", "快讯01", "片尾"])
        m01 = next(b for b in blocks if b["key"] == "主线01")
        self.assertEqual(len(m01["detail_units"]), 3)  # 漏洞1整行1单元 + 行动行2单元


if __name__ == "__main__":
    unittest.main()


class SceneTextGateTest(unittest.TestCase):
    def test_extract_ignores_script_and_style(self):
        from screen_copy_gate import extract_scene_text_chunks
        chunks = extract_scene_text_chunks(
            "<template><div><style>.x{color:red}</style><p>你好世界</p>"
            "<script>var noise=1;</script><span>正文片段</span></div></template>")
        self.assertIn("你好世界", chunks)
        self.assertIn("正文片段", chunks)
        self.assertFalse(any("noise" in c or "color" in c for c in chunks))

    def test_scene_text_must_be_signed_verbatim(self):
        from screen_copy_gate import scene_text_problems
        corpus = ["今天最大的事有三件，第一件是 Inferway 免费目录。"]
        ok = "<template><div><p>今天最大的事有三件</p><p>3.5</p></div></template>"
        self.assertEqual(scene_text_problems(ok, corpus, "s1"), [])
        bad = "<template><div><p>今天最大的事有五件</p></div></template>"
        problems = scene_text_problems(bad, corpus, "s1")
        self.assertTrue(any("签发原文" in p for p in problems), problems)

    def test_scene_text_chunked_across_elements_is_accepted(self):
        from screen_copy_gate import scene_text_problems
        corpus = ["Inferway 每天 200 万 token 免费。"]
        html = "<template><div><span>Inferway</span><span>每天</span><b>200 万 token</b></div></template>"
        self.assertEqual(scene_text_problems(html, corpus, "s1"), [])

    def test_multiline_bracket_block_captions_supported(self):
        """Item 623: 原生兼容 [主线01·头条] + · 要点 多行块格式，不再需要手工转换脚本。"""
        from screen_copy_gate import parse_caption_rows
        sample = (
            "[主线01·头条] 圣诞重置季连环炸\n"
            "· OpenAI 第二轮重置：北京明早 08:00 前落地\n"
            "· Devin 全员重置：Pro/Max 账户\n\n"
            "[工具1] Alma：MIT 全开源\n"
            "[资讯1] Kimi K3.2 Flash 双落地\n"
        )
        rows = parse_caption_rows(sample)
        self.assertEqual(
            rows,
            [
                ("主线01", "圣诞重置季连环炸"),
                ("主线01", "OpenAI 第二轮重置：北京明早 08:00 前落地"),
                ("主线01", "Devin 全员重置：Pro/Max 账户"),
                ("工具01", "Alma：MIT 全开源"),
                ("资讯01", "Kimi K3.2 Flash 双落地"),
            ],
        )
        blocks = parse_captions(sample)
        m01 = next(b for b in blocks if b["key"] == "主线01")
        self.assertEqual(m01["title"], "圣诞重置季连环炸")
        self.assertEqual(len(m01["detail_units"]), 2)
        p = Path(__file__).parent / "_test_caps_block.txt"
        try:
            p.write_text(sample, encoding="utf-8")
            shots = [
                mid_shot("m01-a", "圣诞重置季连环炸", {
                    "b1": "OpenAI 第二轮重置：北京明早 08:00 前落地",
                    "b2": "Devin 全员重置：Pro/Max 账户",
                }),
            ]
            self.assertEqual(validate_screen_copy(board_with(shots), p), [])
        finally:
            p.unlink(missing_ok=True)
