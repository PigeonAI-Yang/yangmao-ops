from playwright.sync_api import expect, sync_playwright

origin = "http://127.0.0.1:8774"
denied = []
errors = []
day = "2026-12-01"
fact = "P-20261201-33"

with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="msedge")
    context = browser.new_context(service_workers="block")
    def only_get(route):
        req = route.request
        if req.method == "GET" and req.url.startswith(origin + "/"):
            route.continue_()
        else:
            denied.append((req.method, req.url))
            route.abort()
    context.route("**/*", only_get)
    page = context.new_page()
    page.set_default_timeout(9000)
    expect.set_options(timeout=9000)
    page.on("pageerror", lambda err: errors.append(str(err)))
    with page.expect_response(lambda reply: reply.url == f"{origin}/api/days/{day}/drafts/{fact}/x/workflow") as read:
        assert page.goto(f"{origin}/?date={day}&view=write&channel=x&fact={fact}").status == 200
        expect(page.locator("#draft-body")).to_be_visible()
        page.get_by_role("button", name="稿件审核", exact=True).click()
    assert read.value.status == 200
    editions = read.value.json()
    assert editions["day"] == day and editions["fact"] == fact and editions["channel"] == "x" and editions["versions"]
    expect(page.get_by_role("dialog", name="稿件审核")).to_be_visible()
    assert not denied and not errors, (denied, errors)
    print(f"Read-only Edge: {day} {fact} audit dialog visible, GET workflow 200 ({len(editions['versions'])} revisions)")
    browser.close()
