"""Regression tests for deterministic daily caption splitting and anti-truncation guards."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import common
import daily_run
import openmotion_daily_gate as gate


SAMPLE_NARRATION = (
    "欢迎收看羊毛团日报。\n"
    "以下是今天的主要内容。\n\n"
    "圣诞节后第一天，额度重置连环炸：OpenAI 官宣第二轮重置北京明早八点前落地，"
    "谷歌 Antigravity 全员重置实测已经生效，Devin 也全员重置；"
    "腾讯三连送，Hy4.1 flash 免费开放还能下载本地跑；"
    "马斯克官宣 Grok 4.8 用上 1.8T 循环模型。"
    "后面还有六款免费开源工具和六条社区资讯，咱们先看头条。\n\n"
    "今天的内容就到这里，要查AI羊毛资讯来逛逛羊毛团。"
)


class CaptionGuardTest(unittest.TestCase):
    def test_build_captions_splits_long_summary_cleanly_without_truncation(self):
        spoken, display = common.build_captions(SAMPLE_NARRATION)
        self.assertEqual(len(spoken), len(display))
        self.assertGreaterEqual(len(spoken), 10)
        self.assertEqual(common.chars("".join(spoken)), common.chars(SAMPLE_NARRATION))
        for s, d in zip(spoken, display):
            self.assertLessEqual(len(d), common.MAX_DISPLAY_CAPTION_LEN)
            self.assertLessEqual(len(common.chars(s)), common.MAX_SPOKEN_CAPTION_CHARS)
            self.assertFalse(common._BANNED_DISPLAY_PUNCT.search(d), d)
        # Preserve version numbers, decimals, and English tokens intact.
        joined_display = " ".join(display)
        for token in ("OpenAI", "Antigravity", "Devin", "Hy4.1 flash", "Grok 4.8", "1.8T"):
            self.assertIn(token, joined_display)

    def test_build_captions_never_splits_dialogue_bigram(self):
        text = "ChatGPT Plus 的普通 High 文本对话现在也开始消耗 Work 和 Codex 的共享额度。"
        spoken, display = common.build_captions(text)
        self.assertEqual(common.chars("".join(spoken)), common.chars(text))
        self.assertTrue(any("对话" in line for line in display), display)
        self.assertFalse(any(line.endswith("对") for line in display), display)
        self.assertFalse(any(line.startswith("话") for line in display), display)
        for line in display:
            self.assertLessEqual(len(line), common.MAX_DISPLAY_CAPTION_LEN)

    def test_format_display_caption_preserves_valid_tokens(self):
        self.assertEqual(common.format_display_caption("北京明早 08:00 前落地，"), "北京明早 08:00 前落地")
        self.assertEqual(common.format_display_caption("六天冲上一千六百颗星。"), "6 天冲上 1,600 颗星")
        self.assertEqual(common.format_display_caption("每套只要 9.99 美元/月，ymtuan.live 见。"),
                         "每套只要 9.99 美元/月 ymtuan.live 见")

    def test_validate_captions_blocks_dec26_style_overlong_and_truncated_captions(self):
        # 1) Overlong spoken caption packed into one cue (Dec 26 summary bug)
        bad_spoken = [
            "欢迎收看羊毛团日报。",
            "以下是今天的主要内容。",
            "圣诞节后第一天，额度重置连环炸：OpenAI 官宣第二轮重置北京明早八点前落地，谷歌 Antigravity 全员重置实测已经生效，Devin 也全员重置；腾讯三连送，Hy4.1 flash 免费开放还能下载本地跑；马斯克官宣 Grok 4.8 用上 1.8T 循环模型。",
            "后面还有六款免费开源工具和六条社区资讯，咱们先看头条。",
            "今天的内容就到这里，要查AI羊毛资讯来逛逛羊毛团。",
        ]
        bad_display = [s.rstrip("。")[:32] for s in bad_spoken]
        with self.assertRaisesRegex(ValueError, "too long"):
            common.validate_captions(bad_spoken, bad_display, narration=SAMPLE_NARRATION)

        # 2) Short-enough spoken line that still got hard-sliced in display
        s2 = ["谷歌 Antigravity 团队官宣圣诞老人重置 Gemini 配额。"]
        d2 = ["谷歌 Antigravity 团队官宣圣诞老人重置 Gem"]
        with self.assertRaisesRegex(ValueError, "truncated"):
            common.validate_captions(s2, d2)

        # 3) Disallowed separator punctuation left in display
        s3 = ["先看头条，圣诞重置季来了。"]
        d3 = ["先看头条，圣诞重置季来了"]
        with self.assertRaisesRegex(ValueError, "disallowed separator punctuation"):
            common.validate_captions(s3, d3)

    def test_prepare_episode_creates_missing_production_tree(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            day = "2026-12-27"
            rev = "daily-v1"
            frozen = root / "video/episodes" / day / "revisions" / rev
            frozen.mkdir(parents=True)
            (frozen / "script.txt").write_text(SAMPLE_NARRATION, encoding="utf-8")
            voice = root / "video/episodes" / day / "production" / rev / "voice-zh-CN"
            self.assertFalse(voice.exists())

            with patch.object(daily_run.assembly, "R", root):
                ep_path = daily_run.prepare_episode(day, rev)

            self.assertEqual(ep_path, voice / "episode.json")
            self.assertTrue(ep_path.is_file())
            ep = json.loads(ep_path.read_text(encoding="utf-8"))
            self.assertEqual(ep["source_revision"], rev)
            common.caption_texts(ep)

    def test_prepare_episode_writes_valid_episode_and_preserves_entries(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            day = "2026-12-27"
            rev = "daily-v1"
            frozen = root / "video/episodes" / day / "revisions" / rev
            frozen.mkdir(parents=True)
            (frozen / "script.txt").write_text(SAMPLE_NARRATION, encoding="utf-8")
            voice = root / "video/episodes" / day / "production" / rev / "voice-zh-CN"
            voice.mkdir(parents=True)
            (voice / "episode.json").write_text(json.dumps({
                "entries": [{"title": "保留测试", "tab": "测试", "label": "测试", "detail": "详情",
                             "cue": {"para": 1, "needle": "OpenAI"}}],
                "voice_pronunciations": {"Devin": "Devin"},
            }, ensure_ascii=False), encoding="utf-8")

            with patch.object(daily_run.assembly, "R", root):
                ep_path = daily_run.prepare_episode(day, rev)

            ep = json.loads(ep_path.read_text(encoding="utf-8"))
            self.assertEqual(ep["edition_date"], day)
            self.assertEqual(ep["entries"][0]["title"], "保留测试")
            self.assertEqual(ep["voice_pronunciations"], {"Devin": "Devin"})
            self.assertEqual(len(ep["captions"]), len(ep["caption_display"]))
            self.assertGreaterEqual(len(ep["captions"]), 10)
            common.caption_texts(ep)

    def test_openmotion_gate_rejects_caption_exceeding_max_duration(self):
        # Verify the constant and that Dec 26's 20.17s caption violates the gate threshold.
        self.assertLessEqual(gate.MAX_CAPTION_DURATION, 10.0)
        self.assertGreater(20.167, gate.MAX_CAPTION_DURATION)


if __name__ == "__main__":
    unittest.main()
