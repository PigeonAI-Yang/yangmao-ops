from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from assemble_daily import check_editorial_schedule, editorial_schedule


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
                         [(1128, 9677), (9719, 9934)])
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
