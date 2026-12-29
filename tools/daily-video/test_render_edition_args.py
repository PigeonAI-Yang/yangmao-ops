import subprocess
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
RENDERER = HERE / "render-edition.mjs"


class RenderEditionArgsTest(unittest.TestCase):
    def invoke(self, first, workers="1", last="0"):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            result = subprocess.run(
                ["node", str(RENDERER), str(root / "project"), str(root / "out"), first, last, workers, "full"],
                capture_output=True,
                text=True,
                timeout=20,
            )
        return result.returncode, result.stdout + result.stderr

    def assert_rejected(self, first, expected, workers="1"):
        code, output = self.invoke(first, workers=workers)
        self.assertEqual(code, 2, output)
        self.assertIn("帧号参数错误", output)
        self.assertIn("frame argument error", output)
        self.assertIn(expected, output)

    def test_decimal_seconds_are_rejected(self):
        self.assert_rejected("29.7:29.9", "spans[0].start")

    def test_negative_frame_is_rejected(self):
        self.assert_rejected("-1:2", "-1")

    def test_start_must_be_before_stop(self):
        self.assert_rejected("2:2", "stop")

    def test_span_count_must_equal_workers(self):
        self.assert_rejected("0:1,1:2", "spans.length", workers="1")

    def test_legal_integer_span_passes_frame_validation(self):
        code, output = self.invoke("0:30", workers="1")
        self.assertNotIn("帧号参数错误", output)
        self.assertNotIn("frame argument error", output)
        self.assertNotEqual(code, 0, "dummy project must not render; this test only proves frame validation passes")


if __name__ == "__main__":
    unittest.main()
