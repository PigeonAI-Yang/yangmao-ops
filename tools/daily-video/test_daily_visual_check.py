import tempfile
import unittest
from pathlib import Path

from daily_visual_check import copy_errors, visual_issues

# 1x1 transparent png
PNG = bytes.fromhex(
    "89504e470d0a1a0a0000000d494844520000000100000001080600000"
    "01f15c4890000000d49444154789c626001000000ffff030000060005"
    "57bfabd40000000049454e44ae426082"
)


def build_project(root):
    """Synthetic editorial project: one body shot with a visible image."""
    project = (root / "project").resolve()
    comps = project / "compositions"
    comps.mkdir(parents=True)
    (project / "pic.png").write_bytes(PNG)
    (comps / "m01.html").write_text(
        "<template><div data-composition-id='m01'><div class='visual'>"
        "<img src='../pic.png' style='width:100px;height:100px'/>"
        "<div class='band'>正文行一</div>"
        "</div></div></template>",
        encoding="utf-8",
    )
    timeline = {
        "duration": 10,
        "shots": [{"shot": "m01"}],
        "captions": [{"text": "字幕一"}],
    }
    mounts = [{
        "data-composition-id": "m01",
        "data-composition-src": "compositions/m01.html",
        "data-start": "0",
        "data-duration": "10",
    }]
    return project, timeline, mounts


class VisualGateTest(unittest.TestCase):
    def test_copy_errors_only_flags_simplified_leak(self):
        self.assertEqual(copy_errors("字幕", "社群高峰時段一直有 2 個選項，第三方實測。"), [])
        errors = copy_errors("字幕", "这款工具提供兩個選項")
        self.assertEqual(len(errors), 1)
        self.assertIn("简体字", errors[0])

    def test_visual_issues_passes_clean_project(self):
        with tempfile.TemporaryDirectory() as tmp:
            project, timeline, mounts = build_project(Path(tmp))
            rows = [{"shot": "m01", "template": "editorial-body"}]
            issues = visual_issues(project, timeline, mounts, "zh-CN", rows)
            self.assertEqual(issues, [])

    def test_visual_issues_flags_unmounted_shot(self):
        with tempfile.TemporaryDirectory() as tmp:
            project, timeline, mounts = build_project(Path(tmp))
            timeline["shots"].append({"shot": "m02"})
            rows = [{"shot": "m01", "template": "editorial-body"}]
            issues = visual_issues(project, timeline, mounts, "zh-CN", rows)
            self.assertTrue(any("未挂载" in i for i in issues), issues)

    def test_visual_issues_flags_simplified_leak_in_hant(self):
        with tempfile.TemporaryDirectory() as tmp:
            project, timeline, mounts = build_project(Path(tmp))
            # inject simplified characters into the composition
            comp = project / "compositions" / "m01.html"
            comp.write_text(comp.read_text(encoding="utf-8").replace("正文行一", "这款工具"), encoding="utf-8")
            rows = [{"shot": "m01", "template": "editorial-body"}]
            issues = visual_issues(project, timeline, mounts, "zh-Hant", rows)
            self.assertTrue(any("简体字" in i for i in issues), issues)

    def test_summary_detail_autofits_single_line_without_wrapping(self):
        """Item 626: 摘要卡副标题(.headline-sheet p)超长时单行自适应缩小字号，绝不换行或溢出。"""
        from playwright.sync_api import sync_playwright
        long_detail = "OpenAI第二轮+Antigravity+Devin三家额度重置"
        short_detail = "首月和续费，分开算"
        html = f"""<!doctype html><html><head><meta charset="utf-8"><style>
        #summary-stage{{position:relative;width:1920px;height:1080px;font-family:sans-serif}}
        #headline-deck{{position:absolute;left:84px;top:213px;width:1018px;height:437px}}
        .headline-sheet{{position:absolute;inset:0;border:5px solid #1d1c1a;box-sizing:border-box}}
        #summary-stage .headline-sheet p{{position:absolute;left:42px;right:220px;top:321px;margin:0;
            font-size:39px;font-weight:700;line-height:47px;white-space:nowrap;overflow-wrap:normal}}
        </style></head><body>
        <section id="summary-stage"><div id="headline-deck">
          <article class="headline-sheet"><p id="p-long">{long_detail}</p></article>
          <article class="headline-sheet"><p id="p-short">{short_detail}</p></article>
        </div></section>
        <script>
        for (const el of document.querySelectorAll("#summary-stage .headline-sheet p")) {{
          el.style.removeProperty("font-size");
          const available = el.clientWidth;
          if (el.scrollWidth > available) {{
            let min = 1, max = Math.floor(parseFloat(getComputedStyle(el).fontSize));
            while (min < max) {{
              const size = Math.ceil((min + max) / 2);
              el.style.fontSize = size + "px";
              if (el.scrollWidth <= available) min = size;
              else max = size - 1;
            }}
            el.style.fontSize = min + "px";
          }}
        }}
        </script></body></html>"""
        with sync_playwright() as pw:
            browser = pw.chromium.launch()
            page = browser.new_page(viewport={"width": 1920, "height": 1080})
            page.set_content(html, wait_until="load")
            res = page.evaluate("""() => {
              const info = id => {
                const el = document.getElementById(id);
                const r = el.getBoundingClientRect();
                return {
                  fontSize: parseFloat(getComputedStyle(el).fontSize),
                  scrollWidth: el.scrollWidth,
                  clientWidth: el.clientWidth,
                  height: r.height
                };
              };
              return {long: info('p-long'), short: info('p-short')};
            }""")
            browser.close()
        self.assertLess(res["long"]["fontSize"], 39)
        self.assertLessEqual(res["long"]["scrollWidth"], res["long"]["clientWidth"] + 1)
        self.assertLessEqual(res["long"]["height"], 56)
        self.assertEqual(res["short"]["fontSize"], 39)
        self.assertLessEqual(res["short"]["height"], 56)
