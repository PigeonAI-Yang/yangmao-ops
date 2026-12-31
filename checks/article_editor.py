"""Exercise the generated editor in Edge with only local markup and in-memory PNGs."""

import base64

from operations import ROOT, isolated_browser, png, port, sync_playwright


def check(page):
    cover = {"name": "cover.png", "mime": "image/png", "b64": base64.b64encode(png((51, 102, 153))).decode()}
    page.set_content("""
        <main>
          <input type=file data-testid=fileInput id=post accept="image/jpeg,image/png,video/mp4">
          <input type=file id=cover accept="image/jpeg,image/png,image/webp">
          <input type=file id=body accept="image/jpeg,image/png,image/gif,video/mp4">
          <textarea placeholder="添加标题"></textarea>
          <div class="x-article-editor" contenteditable="true"><p>第一段</p>
            <div data-lexical-decorator="true"><button>编辑</button><img alt="插图"></div>
            <p>第二段</p></div>
        </main>""")
    page.add_script_tag(path=str(ROOT / "browser-extension/article-core.js"))
    page.evaluate("""() => {
        window.events = [];
        for (const kind of ['input', 'change'])
          document.addEventListener(kind, e => events.push([kind, e.target.id, e.target.files?.[0]?.size]));
        window.clicked = 0;
    }""")

    def engine(command, arg=None):
        return page.evaluate("([cmd,arg]) => YangmaoArticleCore.xEngine(cmd,arg)", [command, arg])

    assert [b["text"] for b in engine("texts")] == ["第一段", "第二段"]
    assert engine("state")["imgs"] == 1
    assert engine("setCover", cover)["ok"]
    page.wait_for_function("window.events.some(e => e[0] === 'change')", timeout=1000)
    n = len(base64.b64decode(cover["b64"]))
    assert page.evaluate("events") == [["input", "cover", n], ["change", "cover", n]], page.evaluate("events")
    page.evaluate("""() => {
      const copy = document.querySelector('#cover').cloneNode();
      copy.id = 'also'; document.querySelector('main').append(copy);
    }""")
    assert not engine("setCover", cover)["ok"]
    assert len(page.evaluate("events")) == 2
    page.locator("#also").evaluate("e => e.remove()")
    page.locator(".x-article-editor").evaluate("""e => e.insertAdjacentHTML('beforeend',
        '<button aria-label="Remove photo" onclick="clicked++"></button>')""")
    assert not engine("state")["hasCover"]
    page.locator("main").evaluate(
        """(e,data) => {
        const img=new Image(); img.alt="文章封面图片"; img.src='data:image/png;base64,'+data;
        e.prepend(img); return img.decode();
    }""",
        cover["b64"],
    )
    assert engine("state")["hasCover"]
    assert not engine("setCover", cover)["ok"]
    assert page.evaluate("clicked") == 0
    page.locator("main").evaluate("""e => e.insertAdjacentHTML('beforeend',
        '<div role="dialog"><canvas></canvas><button disabled onclick="clicked++">应用</button></div>')""")
    assert not engine("applyDialog")["clicked"]
    page.locator("[role=dialog] button").evaluate("b=>b.disabled=false")
    first = engine("applyDialog")
    assert first["clicked"] and first["crop"] and "应用" in first["buttons"]
    assert page.evaluate("clicked") == 1
    page.locator("[role=dialog] button").evaluate("b=>b.textContent='保存'")
    assert engine("applyDialog")["clicked"]
    assert page.evaluate("clicked") == 2
    page.locator("[role=dialog]").evaluate("""d => {
      const inner = document.createElement('div');
      inner.setAttribute('role', 'dialog');
      inner.append(d.querySelector('canvas'), d.querySelector('button'));
      d.append(inner);
    }""")
    nested = engine("applyDialog")
    assert nested["clicked"] and nested["crop"] and nested["dialogs"] == 2 and nested["cropDialogs"] == 2
    assert page.evaluate("clicked") == 3
    page.locator("main").evaluate("""e => e.insertAdjacentHTML('beforeend',
        '<div role="dialog"><button onclick="clicked++">应用</button></div>')""")
    sibling = engine("applyDialog")
    assert not sibling["clicked"] and not sibling["crop"] and sibling["dialogs"] == 3
    assert page.evaluate("clicked") == 3
    print("PASS: mixed upload fields, unchanged text, cover detection and crop controls")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser, page, _ = isolated_browser(pw, port())
        try:
            check(page)
        finally:
            browser.close()
