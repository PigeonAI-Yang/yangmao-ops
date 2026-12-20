// shortpost-anchor harness（12-20 testid 灭绝重建回归门）。
// 覆盖三件套：
//  1) background-sw-r78.js 内联 inspect() 的短帖 composer/delete/hint 区段
//     （函数体与生产 executeScript 序列化通道同源，整段 eval 进 jsdom）。
//  2) x-post-metrics-reader.js 整模块（readPermalink 新 DOM 卡片解析）。
//  3) x-read-scan.js 整模块（readScanBatchInPage/readScanStatusInPage）。
// fixture 全部零 data-testid 新形态为主、legacy testid 并联为辅；
// 写入类动作（发表钮/删除链）断言 exactly-1 闸——多候选/零候选不动作。
const fs = require("fs");
const path = require("path");
const {JSDOM} = require(path.join(__dirname, "harness-env", "node_modules", "jsdom"));

const EXT = path.join(__dirname, "..", "browser-extension");
const SW = path.join(EXT, "background-sw-r78.js");
const swSrc = fs.readFileSync(SW, "utf8");
const i0 = swSrc.indexOf("async function inspect(phase, expected)");
const i1 = swSrc.indexOf("\nconst bytesOf=", i0);
if (i0 < 0 || i1 < 0) { console.error("inspect extraction failed"); process.exit(1); }
const INSPECT_SRC = swSrc.slice(i0, i1);

const METRICS_SRC = fs.readFileSync(path.join(EXT, "x-post-metrics-reader.js"), "utf8");
const SCAN_SRC = fs.readFileSync(path.join(EXT, "x-read-scan.js"), "utf8");

const ACCOUNT = "@ymtuanlive";
const ORIGIN = "https://x.com";
const COMPOSE = ORIGIN + "/compose/post";

let pass = 0, failn = 0;
function ck(name, cond, extra) {
  if (cond) pass++;
  else { failn++; console.log("FAIL", name, extra === undefined ? "" : JSON.stringify(extra).slice(0, 300)); }
}

function makeDom(html, url) {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`,
    {url: url || "https://x.com/home", pretendToBeVisual: true, runScripts: "outside-only"});
  const w = dom.window;
  Object.defineProperty(w.HTMLElement.prototype, "innerText",
    {get() { return this.textContent || ""; }, configurable: true});
  w.Element.prototype.getClientRects = function () {
    return [{x: 0, y: 0, width: 10, height: 10, top: 0, left: 0, right: 10, bottom: 10}];
  };
  // jsdom isContentEditable 恒 undefined——按 contenteditable 属性语义补齐。
  Object.defineProperty(w.HTMLElement.prototype, "isContentEditable",
    {get() { const v = this.getAttribute && this.getAttribute("contenteditable");
             return v !== null && v !== "false"; }, configurable: true});
  if (!w.document.getSelection) w.document.getSelection = () => w.getSelection();
  if (w.document.visibilityState !== "visible")
    Object.defineProperty(w.document, "visibilityState", {value: "visible", configurable: true});
  return dom;
}

// full_page 发表页需要 reachable()=true：非零 rect + elementFromPoint 命中编辑器。
function makeDomReachable(html, url, hitGetter) {
  const dom = makeDom(html, url);
  const w = dom.window;
  w.HTMLElement.prototype.getBoundingClientRect = function () {
    return {x: 10, y: 10, left: 10, top: 10, right: 210, bottom: 50, width: 200, height: 40};
  };
  w.document.elementFromPoint = () => hitGetter(w);
  return dom;
}

function loadInspect(dom) {
  dom.window.eval(INSPECT_SRC + ";globalThis.__inspect=inspect;");
  return (phase, expected) => dom.window.__inspect(phase, expected);
}
function loadMetrics(dom) { dom.window.eval(METRICS_SRC); return dom.window.YangmaoPostMetrics; }
function loadScan(dom) { dom.window.eval(SCAN_SRC); return dom.window.YangmaoReadScan; }

// snowflake status_id：让 (sid>>22)+epoch 恰好落在 postMs。
function sidFor(ms) { return String((BigInt(ms - 1288834974657) << 22n) | 12345n); }

const POST_MS = Date.now() - 3600000;
const SID = sidFor(POST_MS);
const SID_OTHER = sidFor(POST_MS - 7200000);
const POSTED_AT = new Date(POST_MS).toISOString();
const PERM = `${ORIGIN}/ymtuanlive/status/${SID}`;

const EXPECTED_BASE = {origin: ORIGIN, account: ACCOUNT, composePath: "/compose/post",
  nonce: "n1", windowEnd: Date.now() + 60000};

// ============ A. composer dialog 面·新 DOM（零 testid）============
const DIALOG_NEW = `
<div role="dialog" aria-label="发帖">
  <a href="/ymtuanlive"><img src="https://pbs.twimg.com/profile_images/1/x_normal.jpg" alt="羊毛团"></a>
  <div id="ed" contenteditable="true"></div>
  <input type="file" accept="image/*" multiple hidden>
  <button aria-label="Post">Post</button>
</div>`;

async function main() {
  // —— A1 diagnose：dialog 面新锚 composer_observed ——
  {
    const dom = makeDom(DIALOG_NEW, COMPOSE);
    const inspect = loadInspect(dom);
    const r = await inspect("diagnose", EXPECTED_BASE);
    ck("A1 composer_observed", r.reason === "composer_observed", r.reason);
    ck("A1 surface dialog", r.diagnostics && r.diagnostics.composer_surface === "dialog",
      r.diagnostics && r.diagnostics.composer_surface);
    ck("A1 writable_count 1", r.diagnostics && r.diagnostics.writable_count === 1,
      r.diagnostics && r.diagnostics.writable_count);
    ck("A1 author_matched", r.diagnostics && r.diagnostics.author_matched === true);
    ck("A1 empty", r.diagnostics && r.diagnostics.empty === true);
  }

  // —— A2 prepare_text→read_text→act 全链点击 ——
  {
    const dom = makeDom(DIALOG_NEW, COMPOSE);
    const w = dom.window;
    const inspect = loadInspect(dom);
    w.__ymOwnComposer = {nonce: "n1", account: ACCOUNT};
    const prep = await inspect("prepare_text", EXPECTED_BASE);
    ck("A2 prepare focused", prep.focused === true && prep.composerSurface === "dialog", prep);
    w.document.getElementById("ed").textContent = "Hello world";
    const rt = await inspect("read_text", EXPECTED_BASE);
    ck("A2 read_text", rt.editor === true && rt.text === "Hello world", rt);
    const expected = {...EXPECTED_BASE, body: "Hello world"};
    w.document.querySelector("[role=dialog] button").addEventListener("click", () => { w.__clicked = (w.__clicked || 0) + 1; });
    const act = await inspect("act", expected);
    ck("A2 act clicked", act.clicked === true, act);
    ck("A2 click count 1", w.__clicked === 1, w.__clicked);
  }

  // —— A3 多候选发表钮：act 不动作 ——
  {
    const html = DIALOG_NEW.replace("</div>\n</div>", "") ; // placeholder no-op
    const two = `<div role="dialog" aria-label="发帖">
      <a href="/ymtuanlive"><img alt="a"></a>
      <div id="ed" contenteditable="true">Hello world</div>
      <button aria-label="Post">Post</button>
      <button aria-label="Publish">Publish</button>
    </div>`;
    const dom = makeDom(two, COMPOSE);
    const w = dom.window;
    const inspect = loadInspect(dom);
    w.__ymOwnComposer = {nonce: "n1", account: ACCOUNT, editor: w.document.getElementById("ed")};
    const expected = {...EXPECTED_BASE, body: "Hello world"};
    w.document.querySelectorAll("[role=dialog] button").forEach(b =>
      b.addEventListener("click", () => { w.__clicked = (w.__clicked || 0) + 1; }));
    const act = await inspect("act", expected);
    ck("A3 act refused", act.clicked !== true, act);
    ck("A3 no click", !w.__clicked, w.__clicked);
  }

  // —— A4 零候选发表钮：act 不动作 ——
  {
    const noBtn = `<div role="dialog" aria-label="发帖">
      <a href="/ymtuanlive"><img alt="a"></a>
      <div id="ed" contenteditable="true">Hello world</div>
      <button>Schedule</button>
    </div>`;
    const dom = makeDom(noBtn, COMPOSE);
    const w = dom.window;
    const inspect = loadInspect(dom);
    w.__ymOwnComposer = {nonce: "n1", account: ACCOUNT, editor: w.document.getElementById("ed")};
    const expected = {...EXPECTED_BASE, body: "Hello world"};
    const act = await inspect("act", expected);
    ck("A4 act refused", act.clicked !== true, act);
  }

  // —— A5 legacy testid 并联仍工作 ——
  {
    const legacy = `<div role="dialog" aria-label="Post">
      <div data-testid="Tweet-User-Avatar"><a href="/ymtuanlive"></a></div>
      <div data-testid="tweetTextarea_0" role="textbox" contenteditable="true"></div>
      <button data-testid="tweetButton">Post</button>
    </div>`;
    const dom = makeDom(legacy, COMPOSE);
    const inspect = loadInspect(dom);
    const r = await inspect("diagnose", EXPECTED_BASE);
    ck("A5 legacy observed", r.reason === "composer_observed", r.reason);
  }

  // —— A6 full_page 面（无 dialog，compose 路由）——
  {
    const page = `<main>
      <nav><a href="/ymtuanlive">Profile</a></nav>
      <div id="ed" contenteditable="true"></div>
      <button aria-label="Post">Post</button>
    </main>`;
    const dom = makeDomReachable(page, COMPOSE, w => w.document.getElementById("ed"));
    const w = dom.window;
    const inspect = loadInspect(dom);
    w.__ymOwnComposer = {nonce: "n1", account: ACCOUNT};
    const r = await inspect("diagnose", EXPECTED_BASE);
    ck("A6 full_page observed", r.reason === "composer_observed", r.reason);
    ck("A6 surface full_page", r.diagnostics && r.diagnostics.composer_surface === "full_page",
      r.diagnostics && r.diagnostics.composer_surface);
  }

  // —— A7 bind_composer_document 采纳相位 ——
  {
    const page = `<main>
      <nav><a href="/ymtuanlive">Profile</a></nav>
      <div id="ed" contenteditable="true"></div>
      <button aria-label="Post">Post</button>
    </main>`;
    const dom = makeDomReachable(page, COMPOSE, w => w.document.getElementById("ed"));
    const inspect = loadInspect(dom);
    const r = await inspect("bind_composer_document", EXPECTED_BASE);
    ck("A7 rebound", r.editor === true && r.rebound === true, r);
    ck("A7 handoff stashed", dom.window.__ymOwnComposer &&
      dom.window.__ymOwnComposer.handoffEditor === dom.window.document.getElementById("ed"));
  }

  // ============ B. hint 相位（role=alert 实况区）============
  {
    const alertHtml = `<div role="alert"><a href="${PERM}">Your post was published</a></div>`;
    const dom = makeDom(alertHtml, "https://x.com/home");
    const inspect = loadInspect(dom);
    const r = await inspect("hint", {origin: ORIGIN, account: ACCOUNT});
    ck("B hint permalink", r.permalink === PERM, r);
  }
  {
    const two = `<div role="alert">
      <a href="${PERM}">a</a><a href="${ORIGIN}/ymtuanlive/status/${SID_OTHER}">b</a></div>`;
    const dom = makeDom(two, "https://x.com/home");
    const inspect = loadInspect(dom);
    const r = await inspect("hint", {origin: ORIGIN, account: ACCOUNT});
    ck("B hint ambiguous→null", r.permalink === null, r);
  }
  {
    const foreign = `<div role="alert"><a href="${ORIGIN}/someone/status/${SID}">a</a></div>`;
    const dom = makeDom(foreign, "https://x.com/home");
    const inspect = loadInspect(dom);
    const r = await inspect("hint", {origin: ORIGIN, account: ACCOUNT});
    ck("B hint foreign filtered", r.permalink === null, r);
  }

  // ============ C. delete 两段式核验链（status 页）============
  const DEL_SID = sidFor(Date.now() - 86400000);
  const DEL_PERM = `${ORIGIN}/ymtuanlive/status/${DEL_SID}`;
  const delArticle = `
    <article>
      <div class="who"><a href="/ymtuanlive">@ymtuanlive</a></div>
      <div class="body">Post body to delete</div>
      <a href="${DEL_PERM}"><time datetime="2026-12-19T10:00:00.000Z">Dec 19</time></a>
      <div role="group" aria-label="3 条回复、1 次转帖、5 次点赞">
        <button aria-label="3 条回复">3</button>
        <button aria-label="1 次转帖">1</button>
        <button aria-label="5 次点赞">5</button>
      </div>
      <button aria-label="更多">⋯</button>
    </article>`;
  const delExpected = {origin: ORIGIN, account: ACCOUNT, permalink: DEL_PERM};

  // —— C1 delete_open：caret=「更多」唯一候选点击 ——
  {
    const dom = makeDom(`<main>${delArticle}</main>`, DEL_PERM);
    const w = dom.window;
    const inspect = loadInspect(dom);
    w.document.querySelector("[aria-label='更多']").addEventListener("click",
      () => { w.__caret = (w.__caret || 0) + 1; });
    const r = await inspect("delete_open", delExpected);
    ck("C1 open clicked", r.delete_open_clicked === true, r);
    ck("C1 caret count 1", w.__caret === 1, w.__caret);
  }

  // —— C2 delete_open 多 caret 候选不动作 ——
  {
    const twoCarets = delArticle.replace("</article>",
      `<button aria-label="操作">⋯</button></article>`);
    const dom = makeDom(`<main>${twoCarets}</main>`, DEL_PERM);
    const w = dom.window;
    const inspect = loadInspect(dom);
    w.document.querySelectorAll("button").forEach(b =>
      b.addEventListener("click", () => { w.__caret = (w.__caret || 0) + 1; }));
    const r = await inspect("delete_open", delExpected);
    ck("C2 ambiguous refused", r.delete_open_clicked !== true, r);
    ck("C2 caret_count 2", r.caret_count === 2, r.caret_count);
    ck("C2 no click", !w.__caret, w.__caret);
  }

  // —— C3 delete_pick：菜单「删除」唯一命中 ——
  {
    const menu = `<div role="menu">
      <div role="menuitem">删除</div><div role="menuitem">收藏</div>
      <div role="menuitem">关注 @someone</div></div>`;
    const dom = makeDom(`<main>${delArticle}</main>${menu}`, DEL_PERM);
    const w = dom.window;
    const inspect = loadInspect(dom);
    w.document.querySelector("[role=menuitem]").addEventListener("click",
      () => { w.__pick = (w.__pick || 0) + 1; });
    const r = await inspect("delete_pick", delExpected);
    ck("C3 pick clicked", r.delete_pick_clicked === true, r);
    ck("C3 pick count 1", w.__pick === 1, w.__pick);
  }

  // —— C4 delete_confirm：alertdialog 删除钮唯一命中 ——
  {
    const dlg = `<div role="alertdialog"><button>取消</button><button>删除</button></div>`;
    const dom = makeDom(`<main>${delArticle}</main>${dlg}`, DEL_PERM);
    const w = dom.window;
    const inspect = loadInspect(dom);
    const delBtn = [...w.document.querySelectorAll("[role=alertdialog] button")]
      .find(b => (b.textContent || "").includes("删除"));
    delBtn.addEventListener("click", () => { w.__confirm = (w.__confirm || 0) + 1; });
    const r = await inspect("delete_confirm", delExpected);
    ck("C4 confirm clicked", r.delete_confirm_clicked === true, r);
    ck("C4 confirm count 1", w.__confirm === 1, w.__confirm);
  }

  // —— C5 delete_verify：帖在→still_present；帖消→deleted ——
  {
    const dom = makeDom(`<main>${delArticle}</main>`, DEL_PERM);
    const inspect = loadInspect(dom);
    const r = await inspect("delete_verify", delExpected);
    ck("C5 still present", r.deleted === false && r.reason === "tweet_still_present", r);
  }
  {
    const tomb = `<main><article><div>This post was deleted</div></article></main>`;
    const dom = makeDom(tomb, DEL_PERM);
    const inspect = loadInspect(dom);
    const r = await inspect("delete_verify", delExpected);
    ck("C5 deleted", r.deleted === true, r);
  }

  // ============ D. x-post-metrics-reader readPermalink ============
  function metricsFixture({sid = SID, perm = PERM, body = "Hello world post body",
      metricsAria = "26 条回复、155 转帖、264 次点赞、118 次收藏",
      analytics = true, quote = true, author = "ymtuanlive"} = {}) {
    const quoteHtml = quote ? `
      <div role="link" class="quote">
        <a href="${ORIGIN}/someone/status/${SID_OTHER}"><time datetime="${POSTED_AT}">Dec 18</time></a>
        <div>quoted body text that must not leak</div>
        <div role="group" aria-label="999 条回复、888 次转帖、777 次点赞、666 次收藏"></div>
      </div>` : "";
    const analyticsHtml = analytics ?
      `<a href="${perm}/analytics" aria-label="1,234 次查看">Analytics</a>` : "";
    return `
    <nav><a href="https://x.com/ymtuanlive">Profile</a></nav>
    <main>
      <article>
        <div class="avatar"><a href="/ymtuanlive"><img src="https://pbs.twimg.com/profile_images/1/x_normal.jpg"></a></div>
        <div class="content">
          <div class="header"><a href="/${author}">@${author}</a><a href="${perm}"><time datetime="${POSTED_AT}">Dec 19</time></a></div>
          <div class="body">${body}</div>
          <div role="group" aria-label="${metricsAria}"><span>26</span><span>155</span><span>264</span></div>
          ${analyticsHtml}
          <img src="https://pbs.twimg.com/media/ABC123/photo.jpg">
        </div>
        ${quoteHtml}
      </article>
    </main>`;
  }
  function metricsPacket(over = {}) {
    return {permalink: PERM, status_id: SID,
      lookup: {body: "Hello world post body",
        intent: new Date(POST_MS - 1800000).toISOString(),
        expires_at: new Date(POST_MS + 7200000).toISOString()},
      ...over};
  }

  // —— D1 新 DOM 卡片全指标 ——
  {
    const dom = makeDom(metricsFixture(), PERM);
    const M = loadMetrics(dom);
    ck("D exports", M && typeof M.readPermalink === "function" &&
      typeof M.profileMatch === "function" && typeof M.nextProfileScreen === "function");
    const r = M.readPermalink(metricsPacket());
    ck("D1 permalink", r.permalink === PERM, r.reason || r.permalink);
    ck("D1 status_id", r.status_id === SID);
    ck("D1 author", r.author === "@ymtuanlive");
    ck("D1 published_at", r.published_at === POSTED_AT, r.published_at);
    ck("D1 replies", r.metrics && r.metrics.replies.count === 26, r.metrics && r.metrics.replies);
    ck("D1 reposts", r.metrics && r.metrics.reposts.count === 155, r.metrics && r.metrics.reposts);
    ck("D1 likes", r.metrics && r.metrics.likes.count === 264, r.metrics && r.metrics.likes);
    ck("D1 bookmarks", r.metrics && r.metrics.bookmarks.count === 118, r.metrics && r.metrics.bookmarks);
    ck("D1 views", r.metrics && r.metrics.views.count === 1234, r.metrics && r.metrics.views);
    ck("D1 engagement_label", r.engagement_label && r.engagement_label.includes("条回复"),
      r.engagement_label);
    ck("D1 image_count", r.readback && r.readback.image_count === 1, r.readback);
    // 引用卡 999/888/777/666 不得混入：replies=26 已证；正文比对过=引用文本未泄漏。
  }

  // —— D2 status_id 不符 → post_not_rendered ——
  {
    const dom = makeDom(metricsFixture(), PERM);
    const M = loadMetrics(dom);
    const r = M.readPermalink(metricsPacket({status_id: SID_OTHER}));
    ck("D2 not rendered", r.reason === "post_not_rendered", r.reason);
  }

  // —— D3 permalink 目标变化 → permalink_target_changed ——
  {
    const dom = makeDom(metricsFixture(), "https://x.com/home");
    const M = loadMetrics(dom);
    const r = M.readPermalink(metricsPacket());
    ck("D3 target changed", r.reason === "permalink_target_changed", r.reason);
  }

  // —— D4 正文不符 → work_content_mismatch ——
  {
    const dom = makeDom(metricsFixture(), PERM);
    const M = loadMetrics(dom);
    const r = M.readPermalink(metricsPacket({
      lookup: {body: "different body entirely",
        intent: new Date(POST_MS - 1800000).toISOString(),
        expires_at: new Date(POST_MS + 7200000).toISOString()}}));
    ck("D4 content mismatch", r.reason === "work_content_mismatch", r.reason);
  }

  // —— D5 作者不符 → author_mismatch（permalink 本身是他号状态）——
  {
    const someonePerm = `${ORIGIN}/someone/status/${SID}`;
    const html = metricsFixture({author: "someone"}).replaceAll(PERM, someonePerm);
    const dom = makeDom(html, someonePerm);
    const M = loadMetrics(dom);
    const r = M.readPermalink({permalink: someonePerm, status_id: SID,
      lookup: {body: "Hello world post body",
        intent: new Date(POST_MS - 1800000).toISOString(),
        expires_at: new Date(POST_MS + 7200000).toISOString()}});
    ck("D5 author mismatch", r.reason === "author_mismatch", r.reason);
  }

  // —— D6 双主栏 → primary_column_unconfirmed ——
  {
    const html = metricsFixture().replace("</main>", "</main><main><article>x</article></main>");
    const dom = makeDom(html, PERM);
    const M = loadMetrics(dom);
    const r = M.readPermalink(metricsPacket());
    ck("D6 columns", r.reason === "primary_column_unconfirmed", r.reason);
  }

  // —— D7 legacy testid 并联（旧 DOM 形态仍工作）——
  {
    const legacy = `
    <nav><a href="https://x.com/ymtuanlive">Profile</a></nav>
    <div data-testid="primaryColumn">
      <article data-testid="tweet">
        <div class="ts"><a href="${PERM}"><time datetime="${POSTED_AT}">Dec 19</time></a></div>
        <div data-testid="tweetText">Legacy body text</div>
        <div>
          <button data-testid="reply" aria-label="7 条回复">7</button>
          <button data-testid="retweet" aria-label="3 次转帖">3</button>
          <button data-testid="like" aria-label="9 次点赞">9</button>
          <button data-testid="bookmark" aria-label="2 次收藏">2</button>
        </div>
      </article>
    </div>`;
    const dom = makeDom(legacy, PERM);
    const M = loadMetrics(dom);
    const r = M.readPermalink({permalink: PERM, status_id: SID,
      lookup: {body: "Legacy body text",
        intent: new Date(POST_MS - 1800000).toISOString(),
        expires_at: new Date(POST_MS + 7200000).toISOString()}});
    ck("D7 legacy permalink", r.permalink === PERM, r.reason || r.permalink);
    ck("D7 legacy replies", r.metrics && r.metrics.replies.count === 7, r.metrics && r.metrics.replies);
    ck("D7 legacy likes", r.metrics && r.metrics.likes.count === 9, r.metrics && r.metrics.likes);
    ck("D7 legacy views missing honest", r.metrics && r.metrics.views.count === null,
      r.metrics && r.metrics.views);
  }

  // ============ E. x-read-scan 批量/单帖提取 ============
  const SID_A = sidFor(Date.now() - 7200000);
  const SID_B = sidFor(Date.now() - 5400000);
  const SID_C = sidFor(Date.now() - 9000000);
  const AT_A = new Date(Date.now() - 7200000).toISOString();
  const AT_B = new Date(Date.now() - 5400000).toISOString();
  const AT_C = new Date(Date.now() - 9000000).toISOString();
  const timelineHtml = `<main>
    <article>
      <div class="h"><a href="/alice"><span>Alice</span></a>
        <a href="${ORIGIN}/alice/status/${SID_A}"><time datetime="${AT_A}">2h</time></a></div>
      <div class="b">First post about AI agents</div>
      <img src="https://pbs.twimg.com/media/AAA/photo.jpg">
    </article>
    <article>
      <div class="h"><a href="/bob"><span>Bob</span></a>
        <a href="${ORIGIN}/bob/status/${SID_B}"><time datetime="${AT_B}">1h</time></a></div>
      <div class="b">Second post with quote</div>
      <div role="link" class="quote">
        <a href="${ORIGIN}/carol/status/${SID_C}"><time datetime="${AT_C}">3h</time></a>
        <div>quoted content</div>
      </div>
    </article>
  </main>`;

  // —— E1 readScanBatchInPage：两帖提取+引用排除+媒体计数 ——
  {
    const dom = makeDom(timelineHtml, "https://x.com/home");
    const S = loadScan(dom);
    const r = S.readScanBatchInPage();
    ck("E1 posts 2", r.posts && r.posts.length === 2, r.posts && r.posts.length);
    const p0 = r.posts && r.posts[0];
    ck("E1 p0 id", p0 && p0.status_id === SID_A, p0 && p0.status_id);
    ck("E1 p0 author", p0 && p0.author === "alice", p0 && p0.author);
    ck("E1 p0 url", p0 && p0.url === `${ORIGIN}/alice/status/${SID_A}`, p0 && p0.url);
    ck("E1 p0 posted_at", p0 && p0.posted_at === AT_A, p0 && p0.posted_at);
    ck("E1 p0 text", p0 && p0.text.includes("First post about AI agents"), p0 && p0.text);
    ck("E1 p0 image", p0 && p0.image_count === 1, p0 && p0.image_count);
    const p1 = r.posts && r.posts[1];
    ck("E1 p1 author bob", p1 && p1.author === "bob", p1 && p1.author);
    ck("E1 quote excluded", !(r.posts || []).some(p => p.status_id === SID_C));
    ck("E1 no carol text", !(r.posts || []).some(p => (p.text || "").includes("quoted content")));
  }

  // —— E2 readScanStatusInPage：目标帖命中 ——
  {
    const statusHtml = `<main><article>
      <div class="h"><a href="/ymtuanlive"><span>羊毛团</span></a>
        <a href="${PERM}"><time datetime="${POSTED_AT}">Dec 19</time></a></div>
      <div class="b">Hello world post body</div>
    </article></main>`;
    const dom = makeDom(statusHtml, PERM);
    const S = loadScan(dom);
    const r = S.readScanStatusInPage(PERM);
    ck("E2 found", r.found && r.found.status_id === SID, r.found || r);
    ck("E2 author", r.found && r.found.author === "ymtuanlive", r.found && r.found.author);
    ck("E2 posted_at", r.found && r.found.posted_at === POSTED_AT, r.found && r.found.posted_at);
    ck("E2 text", r.found && r.found.text.includes("Hello world post body"), r.found && r.found.text);
  }

  // —— E3 readScanStatusInPage：404 形态 absent ——
  {
    const dom = makeDom(`<div>This page doesn't exist</div>`, PERM);
    const S = loadScan(dom);
    const r = S.readScanStatusInPage(PERM);
    ck("E3 absent", r.absent === true && !r.found, r);
  }

  // —— E4 readScanStatusInPage：location 不符 ——
  {
    const dom = makeDom(`<main><article>x</article></main>`, "https://x.com/home");
    const S = loadScan(dom);
    const r = S.readScanStatusInPage(PERM);
    ck("E4 mismatch", typeof r.location_mismatch === "string", r);
  }

  console.log(`shortpost-anchor-check: ${pass} passed, ${failn} failed`);
  process.exit(failn ? 1 : 0);
}

main().catch(e => { console.error("HARNESS ERROR", e); process.exit(1); });
