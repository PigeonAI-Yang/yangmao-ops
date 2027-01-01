#!/usr/bin/env python3
"""Regression checks for x_article quote-hook ledger closeout."""
import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CLOSEOUT = ROOT / "tools" / "x-article-publish" / "update-quote-ledger.py"


class QuoteCloseoutTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.db = root / "ops.sqlite3"
        self.quote = root / "quote.json"
        conn = sqlite3.connect(self.db)
        conn.execute(
            "CREATE TABLE x_local_dispatch("
            "task INTEGER, day TEXT, fact TEXT, channel TEXT, "
            "state TEXT, outcome TEXT, post TEXT, updated TEXT)"
        )
        conn.execute(
            "INSERT INTO x_local_dispatch VALUES(?,?,?,?,?,?,?,?)",
            (
                71,
                "2026-12-27",
                "fact-quote-closeout",
                "x_article",
                "awaiting_quote_closure",
                json.dumps({"public_media": {"cover": "live_verified"}}),
                "https://x.com/ymtuanlive/article/1234567890123456789",
                "2026-12-27T00:00:00+00:00",
            ),
        )
        conn.commit()
        conn.close()

    def tearDown(self):
        self.tmp.cleanup()

    def closeout(self, quote_payload):
        self.quote.write_text(json.dumps(quote_payload), encoding="utf-8")
        result = subprocess.run(
            [
                sys.executable,
                str(CLOSEOUT),
                str(self.db),
                "--task",
                "71",
                "--day",
                "2026-12-27",
                "--fact",
                "fact-quote-closeout",
                "--quote",
                str(self.quote),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        conn = sqlite3.connect(self.db)
        state, outcome_raw = conn.execute(
            "SELECT state,outcome FROM x_local_dispatch WHERE task=71"
        ).fetchone()
        conn.close()
        return state, json.loads(outcome_raw)

    def test_no_quote_disabled_never_closes_published(self):
        state, outcome = self.closeout({"ran": False, "disabled": True})
        self.assertEqual(state, "awaiting_reconciliation")
        self.assertEqual(outcome["quote"]["status"], "disabled")
        self.assertEqual(outcome["delivery"]["quote_hook"], "disabled")
        self.assertFalse(outcome["delivery"]["complete"])
        self.assertEqual(outcome["delivery"]["incident"], "quote_hook_missing")

    def test_confirmed_quote_closes_published(self):
        readback = {
            "deadline_ms": 300000,
            "max_api_attempts": 8,
            "api_attempts": 3,
            "rate_limited": 1,
            "attempts": [{"round": 1, "status": "api_http_error", "http_status": 429}],
        }
        state, outcome = self.closeout(
            {
                "ran": True,
                "quoteUrl": "https://x.com/ymtuanlive/status/1234567890123456789",
                "readback": readback,
            }
        )
        self.assertEqual(state, "published")
        self.assertEqual(outcome["quote"]["status"], "published")
        self.assertEqual(outcome["quote"]["readback"], readback)
        self.assertTrue(outcome["delivery"]["complete"])
        self.assertIsNone(outcome["delivery"]["incident"])


if __name__ == "__main__":
    unittest.main()
