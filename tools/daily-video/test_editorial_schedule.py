from copy import deepcopy
from decimal import Decimal
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
import numpy as np

from assemble_daily import (
    check_editorial_schedule,
    check_summary_transition_gate,
    detect_section_boundary,
    editorial_schedule,
)
from openmotion_packaging import NarrationClock, PackagingClip


class EditorialScheduleTest(unittest.TestCase):
    def test_source_clock_is_not_the_program_clock(self):
        windows = {
            "summary-to-body": dict(start_frame=1086, hidden_cut_frame=42),
            "savings-to-news": dict(source_cut_frame=9557, start_frame=9677, hidden_cut_frame=42),
        }
        lines = ["intro", "1", "2", "3", "4", "5"]
        ps = ["summary", "body", "\n".join(lines), "\n".join(lines), "outro"]
        starts = [0, 1085, 9734, 11515, 13187]
        with TemporaryDirectory() as tmp:
            manifest = Path(tmp)/"sources.md"
            manifest.write_text("".join(
                f"| {kind}{i} | title | {kind}{i}.png | note |\n"
                for kind in ("快讯", "速览") for i in range(1, 6)), encoding="utf8")
            schedule = editorial_schedule(ps, 1, 2, starts, windows, 13187/30, 30,
                                          lambda p, line: starts[p]+int(line)*200, manifest)
        self.assertEqual([(s["first"], s["stop"]) for s in schedule[:2]],
                         [(1128, 9719), (9719, 9934)])
        self.assertEqual(Path(schedule[2]["media"]).name, "快讯1.png")
        self.assertEqual(Path(schedule[-1]["media"]).name, "速览5.png")
        self.assertEqual(schedule[-1]["stop"], 13187)

    def setUp(self):
        path = str(Path(__file__).resolve())
        self.spans = [
            dict(para=6, first=9572, stop=9677, sentence="", media=None),
            dict(para=7, first=9719, stop=9835, sentence="", media=None),
            dict(para=7, first=9835, stop=10186, sentence="第一，molab。", media=path),
        ]
        self.shots = [
            dict(id=str(i), template="editorial-body", para=s["para"],
                 start=s["first"]/30, end=s["stop"]/30, duration=(s["stop"]-s["first"])/30,
                 closing_sentence=s["sentence"], media=s["media"])
            for i, s in enumerate(self.spans)
        ]

    def test_fixed_window_and_complete_sentence(self):
        check_editorial_schedule(self.shots, self.spans, 30)

    def test_reject_drift_before_build(self):
        for i, changes in [(0, dict(end=9557/30)), (1, dict(template="miejiang-tool-call")),
                           (1, dict(start=9677/30)), (2, dict(media="other.png")),
                           (2, dict(end=9900/30, duration=65/30)), (2, dict(closing_sentence=""))]:
            with self.subTest(changes=changes):
                shots = deepcopy(self.shots)
                shots[i].update(changes)
                with self.assertRaises(ValueError):
                    check_editorial_schedule(shots, self.spans, 30)


class SummaryBoundaryGateTest(unittest.TestCase):
    def _make_clock(self, summary_cut_frame, summary_resume_frame):
        clips = {
            "opening-animation": PackagingClip("opening-animation", Decimal("2.375"), 72, None),
            "summary-to-body": PackagingClip("summary-to-body", Decimal("3.3"), 55, 42),
            "savings-to-news": PackagingClip("savings-to-news", Decimal("3.3"), 55, 42),
        }
        cuts = [
            ("opening-animation", 0, 10),
            ("summary-to-body", summary_cut_frame, summary_resume_frame),
            ("savings-to-news", 5100, 5100),
        ]
        return NarrationClock(30, clips, cuts)

    def test_detect_section_boundary_ignores_subfloor_fricative_puff(self):
        # Reproduces 2026-12-28/daily-v1: quiet fricative puff at 34.73s (RMS 318 < 327.68)
        # followed by true speech onset at 35.08s (RMS 609..8020), aligner estimate 34.86s.
        rms = np.zeros(3600, dtype=float)
        rms[3350:3385] = 5000.0
        rms[3473:3479] = 318.0
        rms[3508:3540] = 6000.0
        frame_idx, mode = detect_section_boundary(rms, 34.86, 30)
        self.assertEqual(mode, "onset")
        self.assertEqual(frame_idx, int(3508 * 30 / 100))

    def test_detect_section_boundary_prefers_real_speech_over_transient_breath(self):
        # Even if a transient breath puff barely exceeds -40 dBFS (e.g. 380 for 30ms),
        # prefer the real speech onset (6000) in the same search window.
        rms = np.zeros(3600, dtype=float)
        rms[3350:3385] = 5000.0
        rms[3473:3477] = 380.0
        rms[3508:3540] = 6000.0
        frame_idx, mode = detect_section_boundary(rms, 34.86, 30)
        self.assertEqual(mode, "onset")
        self.assertEqual(frame_idx, int(3508 * 30 / 100))

    def test_summary_gate_allows_cut_before_or_at_aligned_body_start(self):
        # 1) Normal case: cut after aligner estimate (12-27 style)
        clock_after = self._make_clock(1052, 1052)  # 35.067s
        check_summary_transition_gate(clock_after, 33.64, 34.86)

        # 2) Cut-out span bracketing aligner estimate (12-28 symptom)
        clock_bracket = self._make_clock(1041, 1052)  # [34.700s, 35.067s)
        check_summary_transition_gate(clock_bracket, 33.64, 34.86)

        # 3) Acoustic onset slightly before aligner estimate with no cut-out gap (12-14/v4, 12-20/v3)
        clock_early = self._make_clock(926, 926)  # 30.867s vs est 30.940s
        check_summary_transition_gate(clock_early, 30.28, 30.94)

    def test_summary_gate_still_blocks_premature_summary_skip(self):
        # 12-19/12-20 regression: summary-to-body anchored at summary start (~3.5s)
        clock_premature = self._make_clock(105, 105)
        with self.assertRaisesRegex(ValueError, "摘要模块被提前跳过"):
            check_summary_transition_gate(clock_premature, 33.64, 34.86)

        # Cutting right into the last character of summary narration
        clock_clips_summary = self._make_clock(1005, 1005)  # 33.500s < summary_last 33.64s
        with self.assertRaisesRegex(ValueError, "摘要模块被提前跳过"):
            check_summary_transition_gate(clock_clips_summary, 33.64, 34.86)
