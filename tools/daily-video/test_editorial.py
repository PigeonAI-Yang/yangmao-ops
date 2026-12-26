import json
import tempfile
import unittest
from pathlib import Path

import editorial
import produce


def daily_plan():
    return {
        'schema_version': 1,
        'mode': 'daily',
        'edition_date': '2026-12-19',
        'approved_sha256': '0' * 64,
        'status': 'pending_review',
        'timezone': 'Asia/Shanghai',
        'narration': '第一句。\n\n第二句。',
        'paragraphs': ['第一句。', '第二句。'],
        'captions': ['第一句。', '第二句。'],
        'caption_display': ['第一句', '第二句'],
        'closing_sections': ['tools', 'community'],
    }


class DailyEditorialChecks(unittest.TestCase):
    def test_flat_daily_schema_is_valid_without_stories(self):
        result = editorial.validate_daily(daily_plan())
        self.assertTrue(result['ok'], result['errors'])

    def test_daily_check_rejects_missing_required_closing_sections(self):
        plan = daily_plan()
        plan['closing_sections'] = ['tools']
        result = editorial.validate_daily(plan)
        self.assertFalse(result['ok'])
        self.assertIn('closing sections', result['errors'][0])

    def test_produce_routes_daily_to_flat_validator(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            produce.editorial_check(root, daily_plan())
            result = json.loads((root / 'editorial-check.json').read_text(encoding='utf-8'))
            self.assertTrue(result['ok'])


if __name__ == '__main__':
    unittest.main()
