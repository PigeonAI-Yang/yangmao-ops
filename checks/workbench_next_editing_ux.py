"""Regression checks for unsaved edits, readable titles, and keyboard page jump on the read-only preview."""
from playwright.sync_api import sync_playwright, expect

ORIGIN = "http://127.0.0.1:5184"
DAY = "2026-12-02"

def check(page):
    blocked = []
    def read_only(route):
        if route.request.method in ("GET", "HEAD"):
            route.continue_()
        else:
            blocked.append(route.request.method)
            route.abort()
    page.route("**/api/**", read_only)
    page.goto(f"{ORIGIN}/?view=write&date={DAY}")
    body = page.locator("#draft-body")
    title = page.locator("#draft-title")
    expect(body).to_be_visible()
    candidates = page.locator(".writing .list button")
    mark = "仅在本窗口验证的未保存修改"
    body.fill(mark)
    title.fill(mark + "标题")
    expect(page.locator(".draft-save")).to_contain_text("未保存")
    candidates.nth(1).click()
    expect(body).not_to_have_value(mark)
    candidates.first.click()
    expect(body).to_have_value(mark)
    expect(title).to_have_value(mark + "标题")
    channels = page.locator(".editor > .tabs")
    channels.get_by_text("X 串帖", exact=True).click()
    segment = page.locator("#thread-segment-0")
    segment.fill("未保存的第一段")
    page.get_by_role("button", name="添加一段").click()
    page.locator("#thread-segment-2").fill("未保存的第三段")
    channels.get_by_text("X 短帖", exact=True).click()
    expect(body).to_have_value(mark)
    channels.get_by_text("X 串帖", exact=True).click()
    expect(segment).to_have_value("未保存的第一段")
    page.locator(".thread-form select").first.select_option("2")
    expect(page.locator("#thread-segment-2")).to_have_value("未保存的第三段")
    channels.get_by_text("X 短帖", exact=True).click()
    for w, h in [(1130, 842), (1024, 600)]:
        page.set_viewport_size({"width": w, "height": h})
        metrics = candidates.first.evaluate("""b=>{const t=b.querySelector('.ellipsis'),r=t.getBoundingClientRect(),a=b.lastElementChild.getBoundingClientRect();return [t.clientWidth,t.scrollWidth,r.right,a.left,getComputedStyle(t).textOverflow,b.title===t.textContent]}""")
        assert 0 < metrics[0] < metrics[1] and metrics[2] <= metrics[3] and metrics[4:] == ["ellipsis",True], metrics
        page.locator(".rail a").get_by_text("今天", exact=True).click()
        row = page.locator("main tbody tr", has=page.get_by_role("link", name="原单 #18 ›", exact=True))
        expect(row).to_be_visible()
        for task in (16,18):
            t = page.locator("main tbody tr", has=page.get_by_role("link",name=f"原单 #{task} ›",exact=True)).locator(".ellipsis")
            assert t.evaluate("x=>x.clientHeight>=x.scrollHeight && x.clientWidth>=x.scrollWidth")
        widths = row.locator("td").evaluate_all("cells=>cells.map(c=>Math.round(c.getBoundingClientRect().width))")
        assert widths[0] > sum(widths[1:]), widths
        print(w, "table widths", widths, "candidate text width", metrics[0], flush=True)
        page.locator(".rail a").get_by_text("写稿", exact=True).click()
        expect(body).to_have_value(mark)
    search = page.get_by_role("textbox", name="搜索页面")
    page.keyboard.press("Control+k")
    expect(search).to_be_focused()
    page.keyboard.insert_text("社媒")
    search.press("Enter")
    expect(page.locator("main h1")).to_have_text("社媒总览")
    assert "date="+DAY in page.url
    page.get_by_role("button",name="跳转页面").click()
    expect(search).to_be_focused()
    search.fill("不存在的页面")
    search.press("Enter")
    expect(page.get_by_text("没有匹配的页面")).to_be_visible()
    search.press("Escape")
    expect(search).not_to_be_visible()
    assert not blocked, blocked
    print("Unsaved text and thread restored, channels isolated, keyboard jump and cancel passed; no API writes.")

if __name__ == "__main__":
    with sync_playwright() as pw:
        browser=pw.chromium.launch(channel="msedge")
        try:
            check(browser.new_page(viewport={"width":1130,"height":842}))
        finally:
            browser.close()
