#!/usr/bin/env node
// 授权删帖器：按 harness 删除清理形状，删除指定 post URL 并 oEmbed 回验 404。
// 用法: node delete-post.mjs <postUrl> [<postUrl>...]
import { execFileSync } from "node:child_process";
import { evaluate, listTabs, send } from "./cdp9368.mjs";

const urls = process.argv.slice(2);
if (!urls.length) { console.error("用法: node delete-post.mjs <postUrl> [...]"); process.exit(2); }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const PROXY = process.env.XPUBLISH_PROXY || "http://127.0.0.1:17890";
const PORT = process.env.XPUBLISH_CDP_PORT || 9371;

function oembed(postUrl) {
  try {
    const api = `https://publish.twitter.com/oembed?url=${encodeURIComponent(postUrl)}`;
    const out = execFileSync("curl.exe", ["-s", "-L", "-x", PROXY, "--max-time", "25", "-w", "\n%{http_code}", api], { encoding: "utf8" });
    const idx = out.lastIndexOf("\n");
    const http = parseInt(out.slice(idx + 1).trim(), 10);
    return { ok: http === 200, http };
  } catch (e) { return { ok: false, http: 0, err: String(e).slice(0, 120) }; }
}

const tabs = await listTabs();
let tab = tabs.find(t => (t.url || "").includes("x.com"));
if (!tab) {
  const r = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent("https://x.com/home")}`, { method: "PUT" });
  tab = await r.json();
  await sleep(4000);
}
const tabId = tab.id;
console.log("tab:", tabId);

let failCount = 0;
for (const url of urls) {
  console.log(`== DELETE ${url}`);
  let pre = oembed(url);
  if (!pre.ok) {
    console.log(`   pre-check oembed http=${pre.http}，已不存在，跳过`);
    continue;
  }
  // 导航到帖子页（重试壳：导航期 evaluate 撞 context destroyed 属正常）
  let navOk = false;
  for (let round = 0; round < 10 && !navOk; round++) {
    try {
      await send(tabId, "Page.enable");
      await send(tabId, "Page.navigate", { url });
      await sleep(3500);
      const found = await evaluate(tabId, `(() => {
        const el = document.querySelector('article[data-testid=tweet], article');
        return { title: document.title.slice(0, 80), hasArticle: !!el };
      })()`);
      if (found && found.hasArticle) navOk = true;
    } catch (e) {
      console.log("   nav round", round, String(e).slice(0, 80));
      await sleep(1200);
    }
  }
  if (!navOk) { console.log("   FAIL: 导航水合失败"); failCount++; continue; }

  // caret 菜单
  const menu = await evaluate(tabId, `(() => {
    const art = document.querySelector('article[data-testid=tweet], article');
    if (!art) return { clicked: false, why: 'no_article' };
    const b = art.querySelector('[data-testid=caret]');
    if (!b) return { clicked: false, why: 'no_caret' };
    b.click();
    return { clicked: true };
  })()`);
  if (!menu.clicked) { console.log("   FAIL: caret_not_found", menu.why || ""); failCount++; continue; }
  await sleep(1200);

  const del = await evaluate(tabId, `(() => {
    const item = [...document.querySelectorAll('[role=menuitem],button')].find(b => /删除|delete/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()));
    if (!item) return { clicked: false };
    item.click();
    return { clicked: true };
  })()`);
  if (!del.clicked) { console.log("   FAIL: delete_menuitem_not_found"); failCount++; continue; }
  await sleep(1500);

  const fin = await evaluate(tabId, `(() => {
    const b = document.querySelector('[data-testid=confirmationSheetConfirm]');
    if (!b) return { clicked: false };
    b.click();
    return { clicked: true };
  })()`);
  if (!fin.clicked) { console.log("   FAIL: confirm_sheet_missing"); failCount++; continue; }
  await sleep(3500);

  const post = oembed(url);
  const gone = post.http === 404;
  console.log(`   oembed_after http=${post.http} deleted=${gone}`);
  if (!gone) failCount++;
}
process.exit(failCount ? 1 : 0);
