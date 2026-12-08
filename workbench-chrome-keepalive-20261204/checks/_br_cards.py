# -*- coding: utf-8 -*-
from playwright.sync_api import sync_playwright
BASE="http://127.0.0.1:8796/?view=browser-routing"
with sync_playwright() as p:
    b=p.chromium.launch(channel="msedge",headless=True)
    ctx=b.new_context(viewport={"width":1280,"height":1000})
    page=ctx.new_page()
    page.goto(BASE,wait_until="networkidle",timeout=20000)
    page.wait_for_selector("[data-lane='x-article']",timeout=10000)
    row=page.locator("[data-lane='x-article']")
    row.scroll_into_view_if_needed()
    page.wait_for_timeout(400)
    row.screenshot(path=r"J:\Users\yangda01\Temp\br-xa-card.png")
    # also x-short for contrast (not_configured publish lane)
    xs=page.locator("[data-lane='x-short']")
    xs.scroll_into_view_if_needed()
    page.wait_for_timeout(300)
    xs.screenshot(path=r"J:\Users\yangda01\Temp\br-xshort-card.png")
    b.close()
print("cards saved")