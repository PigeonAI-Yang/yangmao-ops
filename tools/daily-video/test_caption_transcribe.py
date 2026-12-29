# -*- coding: utf-8 -*-
"""caption_transcribe unittest — 站长 2026-12-21 字幕数字转写护栏。

口播稿中文数字为配音保读音；搬上屏幕必须转写为阿拉伯形态。
习语/约数/序数专名/动量词不转。用例形态取自 12-20 真实签发语料。
"""
import unittest

from caption_transcribe import transcribe


class TestMagnitudes(unittest.TestCase):
    def test_wan_unit_kept(self):
        self.assertEqual(transcribe("每天两百多万 token"), "每天 200 多万 token")

    def test_yi_unit_kept(self):
        self.assertEqual(transcribe("三百五十亿参数"), "350 亿参数")

    def test_thousands_separator_large_coefficient(self):
        self.assertEqual(transcribe("四千一百亿"), "4,100 亿")

    def test_thousands_separator_plain(self):
        self.assertEqual(transcribe("六天冲上一千六百颗星"), "6 天冲上 1,600 颗星")

    def test_plain_thousands(self):
        self.assertEqual(transcribe("三万三千"), "33,000")


class TestOrdinalsAndDates(unittest.TestCase):
    def test_ordinal(self):
        self.assertEqual(transcribe("第四条"), "第 4 条")

    def test_full_date(self):
        self.assertEqual(transcribe("二零二七年一月一号"), "2027 年 1 月 1 号")

    def test_month_day(self):
        self.assertEqual(transcribe("十二月十七号"), "12 月 17 号")

    def test_january_thirty_first(self):
        self.assertEqual(transcribe("一月三十一号"), "1 月 31 号")
        self.assertEqual(transcribe("Perplexity 付费用户到一月三十一号前免费用"),
                         "Perplexity 付费用户到 1 月 31 号前免费用")

    def test_month_end(self):
        self.assertEqual(transcribe("一月底"), "1 月底")

    def test_first_item_ordinal(self):
        self.assertEqual(transcribe("先看第一条"), "先看第 1 条")


class TestDurationsAndFractions(unittest.TestCase):
    def test_half_hour(self):
        self.assertEqual(transcribe("一个半小时"), "1.5 小时")

    def test_fraction(self):
        self.assertEqual(transcribe("官方价的十分之一"), "官方价的 1/10")

    def test_money_slang(self):
        self.assertEqual(transcribe("一毛钱"), "0.1 元")

    def test_clock_time(self):
        self.assertEqual(transcribe("早上八点"), "早上 8 点")

    def test_duration_range_both_ends(self):
        self.assertEqual(transcribe("十到十五分钟"), "10 到 15 分钟")
        self.assertEqual(transcribe("全世界大概十到十五分钟就能注意到"),
                         "全世界大概 10 到 15 分钟就能注意到")


class TestIdiomsUnchanged(unittest.TestCase):
    def test_yijian(self):
        self.assertEqual(transcribe("一键部署"), "一键部署")

    def test_yizhanshi(self):
        self.assertEqual(transcribe("一站式服务"), "一站式服务")

    def test_approximate_shiji(self):
        self.assertEqual(transcribe("十几家厂商"), "十几家厂商")

    def test_measure_of_action_yibian(self):
        self.assertEqual(transcribe("逐家实测了一遍"), "逐家实测了一遍")

    def test_third_party(self):
        self.assertEqual(transcribe("第三方客户端"), "第三方客户端")

    def test_guiling(self):
        self.assertEqual(transcribe("归零重置"), "归零重置")

    def test_issue_281_exemptions(self):
        for text in ("唯一", "一条命令", "一个开关", "逐家实测了一遍", "十几家"):
            with self.subTest(text=text):
                self.assertEqual(transcribe(text), text)


class TestUnitsTight(unittest.TestCase):
    def test_gb_no_space(self):
        self.assertEqual(transcribe("17GB 显存"), "17GB 显存")

    def test_token_spacing(self):
        self.assertEqual(transcribe("每天两百多万 token 的免费额度"),
                         "每天 200 多万 token 的免费额度")


class TestNoOpOnCorrectArabic(unittest.TestCase):
    """The guard runs on caption_display too, so correct arabic lines must pass
    through untouched. A lone 万/亿 suffixing an arabic coefficient is a display
    unit, not a number — it must never be rewritten to a bare 0."""

    def test_arabic_yi_preserved(self):
        self.assertEqual(transcribe("这次的模型总参数 4,100 亿"), "这次的模型总参数 4,100 亿")

    def test_arabic_yi_small(self):
        self.assertEqual(transcribe("每次推理只激活 116 亿"), "每次推理只激活 116 亿")

    def test_xijiaoyi_idiom(self):
        # 喜加一 is a fixed gaming-community term (epic 喜加一), not a quantity.
        self.assertEqual(transcribe("圣诞游戏喜加一"), "圣诞游戏喜加一")

    def test_lone_wan_suffix(self):
        self.assertEqual(transcribe("每天 200 多万 token"), "每天 200 多万 token")

    def test_empty_string_measure_trap(self):
        # "" is a substring of every string; a trailing single digit at EOL must
        # not be treated as measured purely because nxt is empty.
        self.assertEqual(transcribe("三件"), "3 件")


class TestRealSignedLines(unittest.TestCase):
    """Directly from 2026-12-20 signed caption_display — must already match."""

    def test_headline_count(self):
        self.assertEqual(transcribe("今天最大的事有三件"), "今天最大的事有 3 件")

    def test_inferway(self):
        self.assertEqual(transcribe("Inferway 把一批大模型每天两百多万 token"),
                         "Inferway 把一批大模型每天 200 多万 token")

    def test_playground_minutes(self):
        self.assertEqual(transcribe("Playground 每天白送九十分钟的体验时间"),
                         "Playground 每天白送 90 分钟的体验时间")

    def test_tools_and_community_count(self):
        self.assertEqual(transcribe("今天还有七款免费工具和六条社区资讯"),
                         "今天还有 7 款免费工具和 6 条社区资讯")


if __name__ == "__main__":
    unittest.main()
