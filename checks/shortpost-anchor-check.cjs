// shortpost-anchor harness（12-20 testid 灭绝重建回归门，12-23 r127 起改指
// background.js 生产同构源——r126 生产快照的 composer 段是纯 testid 绑定，
// r78 旧快照留档不代表现役）。
// 覆盖三件套：
//  1) background.js 内联 inspect() 的短帖 composer/delete/hint 区段
//     （函数体与生产 executeScript 序列化通道同源，整段 eval 进 jsdom）。
//  2) x-post-metrics-reader.js 整模块（readPermalink 新 DOM 卡片解析）。
//  3) x-read-scan.js 整模块（readScanBatchInPage/readScanStatusInPage）。
// fixture 全部零 data-testid 新形态为主、legacy testid 并联为辅；
// 写入类动作（发表钮/删除链）断言 exactly-1 闸——多候选/零候选不动作。
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const nodeCrypto = require("crypto");
const {JSDOM} = require(path.join(__dirname, "harness-env", "node_modules", "jsdom"));

const EXT = path.join(__dirname, "..", "browser-extension");
const SW = path.join(EXT, "background.js");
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
  w.Element.prototype.scrollIntoView = function () {};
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

  // —— A5R x_thread 回复撰写器：Replying to 上下文必须甄别原生 reply composer ——
  {
    const parentPath = `/ymtuanlive/status/${SID}`;
    const replyDialog = `<main><article><div>parent post</div></article>
      <div contenteditable="true" aria-label="Post your reply"></div>
      <div role="dialog" aria-label="Reply">
        <div>Replying to <a href="/ymtuanlive">@ymtuanlive</a></div>
        <a href="/ymtuanlive"><img src="https://pbs.twimg.com/profile_images/1/x_normal.jpg" alt="羊毛团"></a>
        <div id="replyed" contenteditable="true"></div>
        <button aria-label="Reply">Reply</button>
      </div></main>`;
    const dom = makeDom(replyDialog, ORIGIN + parentPath);
    const w = dom.window;
    w.__ymOwnComposer = {nonce: "n1", account: ACCOUNT};
    const inspect = loadInspect(dom);
    const r = await inspect("diagnose", {...EXPECTED_BASE, composePath: parentPath, reply_to: "ymtuanlive", parent_url: PERM});
    ck("A5R reply composer observed", r.reason === "composer_observed", r.reason);
    ck("A5R exactly one reply editor", r.diagnostics && r.diagnostics.writable_count === 1,
      r.diagnostics && r.diagnostics.writable_count);
    ck("A5R author matched", r.diagnostics && r.diagnostics.author_matched === true,
      r.diagnostics && r.diagnostics.author_matched);
  }

  // —— A5R1 中文 X 的 bare「回复 @…」上下文也算显式绑定 ——
  {
    const parentPath = `/ymtuanlive/status/${SID}`;
    const replyDialog = `<main><div role="dialog" aria-label="Reply">
      <div>回复 <a href="/ymtuanlive">@ymtuanlive</a></div>
      <a href="/ymtuanlive"><img src="https://pbs.twimg.com/profile_images/1/x_normal.jpg" alt="羊毛团"></a>
      <div id="replyed" contenteditable="true"></div>
      <button aria-label="回复">回复</button>
    </div></main>`;
    const dom = makeDom(replyDialog, ORIGIN + parentPath);
    const w = dom.window;
    w.__ymOwnComposer = {nonce: "n1", account: ACCOUNT};
    const inspect = loadInspect(dom);
    const r = await inspect("diagnose", {...EXPECTED_BASE, composePath: parentPath, reply_to: "ymtuanlive", parent_url: PERM});
    ck("A5R1 bare Chinese reply context observed", r.reason === "composer_observed" &&
      r.diagnostics?.candidates?.[0]?.reply_binding === "explicit_context", r);
  }

  // —— A5R1n 只有作者上下文、没有 exact parent_url 时仍 fail-closed ——
  {
    const parentPath = `/ymtuanlive/status/${SID}`;
    const replyDialog = `<main><div role="dialog" aria-label="Reply">
      <div>Replying to <a href="/ymtuanlive">@ymtuanlive</a></div>
      <a href="/ymtuanlive"><img src="https://pbs.twimg.com/profile_images/1/x_normal.jpg" alt="羊毛团"></a>
      <div id="replyed" contenteditable="true"></div>
      <button aria-label="Reply">Reply</button>
    </div></main>`;
    const dom = makeDom(replyDialog, ORIGIN + parentPath);
    const w = dom.window;
    w.__ymOwnComposer = {nonce: "n1", account: ACCOUNT};
    const inspect = loadInspect(dom);
    const r = await inspect("diagnose", {...EXPECTED_BASE, composePath: parentPath, reply_to: "ymtuanlive"});
    ck("A5R1n author-only reply context refused without parent_url", r.reason === "composer_unconfirmed" &&
      r.diagnostics?.candidates?.[0]?.reason === "not_reply_composer", r);
  }

  // —— A5R2 生产 reply modal：无 Replying 文本时，同 dialog 父帖 canonical 卡片仍绑定 ——
  {
    const parentPath = `/ymtuanlive/status/${SID}`;
    const modal = `<main><div role="dialog" aria-modal="true" aria-label="Reply">
      <article data-testid="tweet"><a href="/ymtuanlive"><span>羊毛团 | Dibo</span></a>
        <a href="/ymtuanlive/status/${SID}"><time datetime="${POSTED_AT}">21:11</time></a>
        <div data-testid="tweetText">parent post</div></article>
      <a href="/ymtuanlive"><img src="https://pbs.twimg.com/profile_images/1/x_normal.jpg" alt="羊毛团"></a>
      <div id="replyed" contenteditable="true"></div>
      <button aria-label="Reply">Reply</button>
    </div></main>`;
    const dom = makeDom(modal, ORIGIN + parentPath);
    const w = dom.window;
    w.__ymOwnComposer = {nonce: "n1", account: ACCOUNT};
    const inspect = loadInspect(dom);
    const expected = {...EXPECTED_BASE, composePath: parentPath, reply_to: "ymtuanlive", parent_url: PERM};
    const r = await inspect("diagnose", expected);
    ck("A5R2 canonical-bound reply modal observed", r.reason === "composer_observed", r);
    ck("A5R2 binding kind parent_context_link", r.diagnostics?.candidates?.[0]?.reply_binding === "parent_context_link",
      r.diagnostics?.candidates);
  }

  // —— A5R2b 父帖上下文里的 Reply 动作不是 composer 提交钮 ——
  {
    const parentPath = `/ymtuanlive/status/${SID}`;
    const modal = `<main><div role="dialog" aria-modal="true" aria-label="Reply">
      <article data-testid="tweet"><a href="/ymtuanlive/status/${SID}"><time datetime="${POSTED_AT}">21:11</time></a>
        <div data-testid="tweetText">parent post</div>
        <button aria-label="Reply">Reply</button></article>
      <a href="/ymtuanlive"><img src="https://pbs.twimg.com/profile_images/1/x_normal.jpg" alt="羊毛团"></a>
      <div id="replyed" contenteditable="true">reply body</div>
      <button id="composer-submit" aria-label="Reply">Reply</button>
    </div></main>`;
    const dom = makeDom(modal, ORIGIN + parentPath);
    const w = dom.window;
    const editor = w.document.getElementById("replyed");
    w.__ymOwnComposer = {nonce: "n1", account: ACCOUNT, editor};
    w.document.getElementById("composer-submit").addEventListener("click", () => { w.__composerClicks = (w.__composerClicks || 0) + 1; });
    const inspect = loadInspect(dom);
    const expected = {...EXPECTED_BASE, composePath: parentPath, reply_to: "ymtuanlive", parent_url: PERM, body: "reply body"};
    const r = await inspect("act", expected);
    ck("A5R2b article Reply action excluded from submit exactly-one gate", r.clicked === true, r);
    ck("A5R2b only composer submit clicked", w.__composerClicks === 1, w.__composerClicks);
  }

  // —— A5R2c trusted_click 只返回命中核验过的提交钮坐标，不在页内 synthetic click ——
  {
    const parentPath = `/ymtuanlive/status/${SID}`;
    const modal = `<main><div role="dialog" aria-modal="true" aria-label="Reply">
      <article data-testid="tweet"><a href="/ymtuanlive/status/${SID}"><time datetime="${POSTED_AT}">21:11</time></a>
        <div data-testid="tweetText">parent post</div></article>
      <a href="/ymtuanlive"><img src="https://pbs.twimg.com/profile_images/1/x_normal.jpg" alt="羊毛团"></a>
      <div id="replyed" contenteditable="true">reply body</div>
      <button id="composer-submit" aria-label="Reply">Reply</button>
    </div></main>`;
    const dom = makeDom(modal, ORIGIN + parentPath);
    const w = dom.window;
    const editor = w.document.getElementById("replyed");
    const submit = w.document.getElementById("composer-submit");
    w.__ymOwnComposer = {nonce: "n1", account: ACCOUNT, editor};
    submit.addEventListener("click", () => { w.__composerClicks = (w.__composerClicks || 0) + 1; });
    const rect = {x: 300, y: 200, left: 300, top: 200, right: 380, bottom: 232, width: 80, height: 32};
    Object.defineProperty(submit, "getBoundingClientRect", {value: () => rect, configurable: true});
    w.document.elementFromPoint = (x, y) => (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom ? submit : null);
    const inspect = loadInspect(dom);
    const expected = {...EXPECTED_BASE, composePath: parentPath, reply_to: "ymtuanlive", parent_url: PERM,
      body: "reply body", trusted_click: true};
    const r = await inspect("act", expected);
    ck("A5R2c trusted act returns click target", r.click_target === true && r.hit === true &&
      r.x === rect.x + rect.width / 2 && r.y === rect.y + rect.height / 2 && r.visible === true, r);
    ck("A5R2c trusted act does not synthetic-click", !w.__composerClicks, w.__composerClicks);
  }

  // —— A5R3 reply modal 出现他人 canonical 卡片：不得当成本父帖回复器 ——
  {
    const parentPath = `/ymtuanlive/status/${SID}`;
    const foreignModal = `<main><div role="dialog" aria-modal="true" aria-label="Reply">
      <div>Replying to <a href="/ymtuanlive">@ymtuanlive</a></div>
      <article data-testid="tweet"><a href="/other/status/${SID_OTHER}"><time datetime="${POSTED_AT}">21:11</time></a>
        <div data-testid="tweetText">other post</div></article>
      <a href="/ymtuanlive"><img src="https://pbs.twimg.com/profile_images/1/x_normal.jpg" alt="羊毛团"></a>
      <div id="replyed" contenteditable="true"></div>
      <button aria-label="Reply">Reply</button>
    </div></main>`;
    const dom = makeDom(foreignModal, ORIGIN + parentPath);
    const w = dom.window;
    w.__ymOwnComposer = {nonce: "n1", account: ACCOUNT};
    const inspect = loadInspect(dom);
    const expected = {...EXPECTED_BASE, composePath: parentPath, reply_to: "ymtuanlive", parent_url: PERM};
    const r = await inspect("diagnose", expected);
    ck("A5R3 foreign reply context refused", r.reason === "composer_unconfirmed" &&
      r.diagnostics?.candidates?.[0]?.reason === "foreign_reply_context", r);
  }

  // —— A5R4 详情页 inline reply：exact parent 路由绑定，不靠 Replying 文案 ——
  {
    const parentPath = `/ymtuanlive/status/${SID}`;
    const inline = `<main>
      <article data-testid="tweet"><a href="/ymtuanlive/status/${SID}"><time datetime="${POSTED_AT}">21:11</time></a>
        <div data-testid="tweetText">parent post</div></article>
      <section><a href="/ymtuanlive"><img src="https://pbs.twimg.com/profile_images/1/x_normal.jpg" alt="羊毛团"></a>
        <div id="inlineed" contenteditable="true"></div>
        <button aria-label="Reply">Reply</button></section>
      <article data-testid="tweet"><div data-testid="tweetText">existing reply</div></article>
    </main>`;
    const dom = makeDomReachable(inline, ORIGIN + parentPath, w => w.document.getElementById("inlineed"));
    const w = dom.window;
    w.__ymOwnComposer = {nonce: "n1", account: ACCOUNT};
    const inspect = loadInspect(dom);
    const expected = {...EXPECTED_BASE, composePath: parentPath, reply_to: "ymtuanlive", parent_url: PERM};
    const r = await inspect("diagnose", expected);
    ck("A5R4 inline reply observed", r.reason === "composer_observed", r);
    ck("A5R4 binding kind inline_parent_route", r.diagnostics?.candidates?.[0]?.reply_binding === "inline_parent_route",
      r.diagnostics?.candidates);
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

  // ============ A-TA. 12-23 r127：/compose/post 新 textarea 撰写器 ============
  // job501 实机形状：dialog 内 0 个 data-testid；编辑器=原生 textarea
  // （无 role/contenteditable）；发表钮=纯 button 文本/aria-label「发帖」,
  // 空稿 disabled。旁边控件「预排期帖子/草稿/关闭/更多」不得被误收。
  const DIALOG_TA = `
<div role="dialog" aria-label="发帖">
  <a href="/ymtuanlive"><img src="https://pbs.twimg.com/profile_images/1/x_normal.jpg" alt="羊毛团"></a>
  <textarea placeholder="有什么新鲜事？" aria-label="有什么新鲜事？" rows="4"></textarea>
  <input type="file" accept="image/*" multiple hidden>
  <button aria-label="关闭">×</button>
  <button aria-label="草稿">草稿</button>
  <button aria-label="添加媒体">媒体</button>
  <button aria-label="添加 GIF">GIF</button>
  <button aria-label="添加表情符号">表情</button>
  <button aria-label="添加投票">投票</button>
  <button aria-label="预排期帖子">排期</button>
  <button aria-label="内容披露">披露</button>
  <button aria-label="添加位置">位置</button>
  <button aria-label="谁可以回复：每个人">谁可以回复</button>
  <button aria-label="发帖" disabled>发帖</button>
</div>`;

  // —— TA1 diagnose：textarea 候选 composer_observed，形状记 textarea ——
  {
    const dom = makeDom(DIALOG_TA, COMPOSE);
    const inspect = loadInspect(dom);
    const r = await inspect("diagnose", EXPECTED_BASE);
    ck("TA1 composer_observed", r.reason === "composer_observed", r.reason);
    ck("TA1 writable_count 1", r.diagnostics && r.diagnostics.writable_count === 1,
      r.diagnostics && r.diagnostics.writable_count);
    ck("TA1 candidate_count 1", r.diagnostics && r.diagnostics.candidate_count === 1,
      r.diagnostics && r.diagnostics.candidate_count);
    ck("TA1 surface dialog", r.diagnostics && r.diagnostics.composer_surface === "dialog",
      r.diagnostics && r.diagnostics.composer_surface);
    ck("TA1 form textarea", r.diagnostics && r.diagnostics.composer_editor_form === "textarea",
      r.diagnostics && r.diagnostics.composer_editor_form);
    ck("TA1 empty", r.diagnostics && r.diagnostics.empty === true, r.diagnostics && r.diagnostics.empty);
    ck("TA1 author_matched", r.diagnostics && r.diagnostics.author_matched === true);
  }

  // —— TA2 prepare_text→写入→read_text→act 全链（发帖钮 enabled 后点击）——
  {
    const dom = makeDom(DIALOG_TA, COMPOSE);
    const w = dom.window;
    const inspect = loadInspect(dom);
    w.__ymOwnComposer = {nonce: "n1", account: ACCOUNT};
    const prep = await inspect("prepare_text", EXPECTED_BASE);
    ck("TA2 prepare focused", prep.focused === true && prep.composerSurface === "dialog", prep);
    const ta = w.document.querySelector("textarea");
    ta.value = "你好 世界\n第二行";
    const rt = await inspect("read_text", EXPECTED_BASE);
    ck("TA2 read_text exact", rt.editor === true && rt.text === "你好 世界\n第二行", rt);
    ck("TA2 read focused", rt.focused === true, rt);
    const btn = [...w.document.querySelectorAll("button")].find(b => b.getAttribute("aria-label") === "发帖");
    btn.disabled = false;
    btn.addEventListener("click", () => { w.__clicked = (w.__clicked || 0) + 1; });
    const act = await inspect("act", {...EXPECTED_BASE, body: "你好 世界\n第二行"});
    ck("TA2 act clicked", act.clicked === true, act);
    ck("TA2 click count 1", w.__clicked === 1, w.__clicked);
  }

  // —— TA3 发帖钮 disabled：ready=false act 不动作 ——
  {
    const dom = makeDom(DIALOG_TA, COMPOSE);
    const w = dom.window;
    const inspect = loadInspect(dom);
    w.__ymOwnComposer = {nonce: "n1", account: ACCOUNT};
    await inspect("prepare_text", EXPECTED_BASE);
    const ta = w.document.querySelector("textarea");
    ta.value = "你好";
    const btn = [...w.document.querySelectorAll("button")].find(b => b.getAttribute("aria-label") === "发帖");
    btn.disabled = true;
    btn.addEventListener("click", () => { w.__clicked = (w.__clicked || 0) + 1; });
    const act = await inspect("act", {...EXPECTED_BASE, body: "你好"});
    ck("TA3 act refused", act.clicked !== true, act);
    ck("TA3 no click", !w.__clicked, w.__clicked);
  }

  // —— TA4 排期/草稿/关闭等近义控件不得误收为发表钮 ——
  {
    // 移除真正的发帖钮，只留干扰控件：act 必须不动作（exactly-1 闸）。
    const noPost = DIALOG_TA.replace('<button aria-label="发帖" disabled>发帖</button>', "");
    const dom = makeDom(noPost, COMPOSE);
    const w = dom.window;
    const inspect = loadInspect(dom);
    w.__ymOwnComposer = {nonce: "n1", account: ACCOUNT};
    await inspect("prepare_text", EXPECTED_BASE);
    const ta = w.document.querySelector("textarea");
    ta.value = "你好";
    w.document.querySelectorAll("button").forEach(b =>
      b.addEventListener("click", () => { w.__clicked = (w.__clicked || 0) + 1; }));
    const act = await inspect("act", {...EXPECTED_BASE, body: "你好"});
    ck("TA4 act refused", act.clicked !== true, act);
    ck("TA4 no click", !w.__clicked, w.__clicked);
  }

  // —— TA5 两个「发帖」候选：exactly-1 闸不动作 ——
  {
    const two = DIALOG_TA.replace('<button aria-label="发帖" disabled>发帖</button>',
      '<button aria-label="发帖">发帖</button><button>发帖</button>');
    const dom = makeDom(two, COMPOSE);
    const w = dom.window;
    const inspect = loadInspect(dom);
    w.__ymOwnComposer = {nonce: "n1", account: ACCOUNT};
    await inspect("prepare_text", EXPECTED_BASE);
    const ta = w.document.querySelector("textarea");
    ta.value = "你好";
    w.document.querySelectorAll("button").forEach(b =>
      b.addEventListener("click", () => { w.__clicked = (w.__clicked || 0) + 1; }));
    const act = await inspect("act", {...EXPECTED_BASE, body: "你好"});
    ck("TA5 act refused", act.clicked !== true, act);
    ck("TA5 no click", !w.__clicked, w.__clicked);
  }

  // —— TA6 readonly textarea 不算 writable ——
  {
    const ro = DIALOG_TA.replace("<textarea ", "<textarea readonly ");
    const dom = makeDom(ro, COMPOSE);
    const inspect = loadInspect(dom);
    const r = await inspect("diagnose", EXPECTED_BASE);
    ck("TA6 readonly unconfirmed", r.reason === "composer_unconfirmed", r.reason);
    ck("TA6 writable 0", r.diagnostics && r.diagnostics.writable_count === 0,
      r.diagnostics && r.diagnostics.writable_count);
  }

  // —— TA7 restore_focus：textarea 光标置末尾 ——
  {
    const dom = makeDom(DIALOG_TA, COMPOSE);
    const w = dom.window;
    const inspect = loadInspect(dom);
    w.__ymOwnComposer = {nonce: "n1", account: ACCOUNT};
    await inspect("prepare_text", EXPECTED_BASE);
    const ta = w.document.querySelector("textarea");
    ta.value = "hello";
    ta.blur();
    const rf = await inspect("restore_focus", EXPECTED_BASE);
    ck("TA7 restored", rf.editor === true && rf.restored === true, rf);
    ck("TA7 caret at end", ta.selectionStart === 5 && ta.selectionEnd === 5,
      [ta.selectionStart, ta.selectionEnd]);
  }

  // —— TA8 paste_mention_break：textarea 末尾插入 + input 事件 ——
  {
    const dom = makeDom(DIALOG_TA, COMPOSE);
    const w = dom.window;
    const inspect = loadInspect(dom);
    w.__ymOwnComposer = {nonce: "n1", account: ACCOUNT};
    await inspect("prepare_text", EXPECTED_BASE);
    const ta = w.document.querySelector("textarea");
    ta.value = "@ymtuanlive";
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
    let inputSeen = 0;
    ta.addEventListener("input", () => inputSeen++);
    const r = await inspect("paste_mention_break", {...EXPECTED_BASE, prior: "@ymtuanlive", piece: "\n下"});
    ck("TA8 dispatched", r.dispatched === true, r);
    ck("TA8 value appended", ta.value === "@ymtuanlive\n下", ta.value);
    ck("TA8 input event", inputSeen === 1, inputSeen);
  }

  // —— TA9 bind_composer_document 采纳相位（textarea 空稿）——
  {
    const page = `<main>
      <nav><a href="/ymtuanlive">Profile</a></nav>
      <textarea id="ed" placeholder="有什么新鲜事？" aria-label="有什么新鲜事？"></textarea>
      <button aria-label="Post">Post</button>
    </main>`;
    const dom = makeDomReachable(page, COMPOSE, w => w.document.getElementById("ed"));
    const inspect = loadInspect(dom);
    const r = await inspect("bind_composer_document", EXPECTED_BASE);
    ck("TA9 rebound", r.editor === true && r.rebound === true, r);
    ck("TA9 handoff stashed", dom.window.__ymOwnComposer &&
      dom.window.__ymOwnComposer.handoffEditor === dom.window.document.getElementById("ed"));
  }

  // —— TA10 草稿已有内容：prepare_text 拒写 draft_already_populated ——
  {
    const dom = makeDom(DIALOG_TA, COMPOSE);
    const w = dom.window;
    const inspect = loadInspect(dom);
    w.__ymOwnComposer = {nonce: "n1", account: ACCOUNT};
    const ta = w.document.querySelector("textarea");
    ta.value = "别人留下的草稿";
    const prep = await inspect("prepare_text", EXPECTED_BASE);
    ck("TA10 populated refused", prep.reason === "draft_already_populated", prep);
  }

  // —— R1 budget_wait 重绑：同文档框架重渲染换 editor 节点，正文精确不变可恢复 ——
  {
    const dom = makeDom(DIALOG_NEW, COMPOSE);
    const w = dom.window;
    const inspect = loadInspect(dom);
    const stale = w.document.createElement("div");
    w.__ymOwnComposer = {nonce: "n1", account: ACCOUNT, editor: stale};
    w.document.getElementById("ed").textContent = "Hello world";
    const expected = {...EXPECTED_BASE, body: "Hello world"};
    const r = await inspect("rebind_filled_composer", expected);
    ck("R1 same-document rerender rebound", r.editor === true && r.rebound === true &&
      r.rebound_kind === "same_document_rerender", r);
    const again = await inspect("composer", expected);
    ck("R1 rebound composer ready", again.ready === true && again.textMatches === true, again);
  }

  // —— R2 正文被替换：不得重绑 ——
  {
    const dom = makeDom(DIALOG_NEW, COMPOSE);
    const w = dom.window;
    const inspect = loadInspect(dom);
    const stale = w.document.createElement("div");
    w.__ymOwnComposer = {nonce: "n1", account: ACCOUNT, editor: stale};
    w.document.getElementById("ed").textContent = "changed body";
    const r = await inspect("rebind_filled_composer", {...EXPECTED_BASE, body: "Hello world"});
    ck("R2 real content replacement refused", r.reason === "filled_composer_rebind_unconfirmed" &&
      r.diagnostics?.rebind_checks?.body_exact === false, r);
  }

  // —— R3 跨文档纯文恢复：无旧 proof 但账号/正文/零附件/发表控件全部精确 ——
  {
    const dom = makeDom(DIALOG_NEW, COMPOSE);
    const w = dom.window;
    const inspect = loadInspect(dom);
    w.document.getElementById("ed").textContent = "Hello world";
    const expected = {...EXPECTED_BASE, body: "Hello world"};
    const r = await inspect("rebind_filled_composer", expected);
    ck("R3 document rebind text-only", r.editor === true && r.rebound === true &&
      r.rebound_kind === "document_rebind", r);
    const again = await inspect("composer", expected);
    ck("R3 document rebind ready", again.ready === true && again.textMatches === true, again);
  }

  // —— R3b 跨文档 full_page 纯文恢复：full_page 专属作者/提交区证据也必须可用 ——
  {
    const page = `<main>
      <nav><a href="/ymtuanlive">Profile</a></nav>
      <div id="ed" contenteditable="true">Hello world</div>
      <button aria-label="Post">Post</button>
    </main>`;
    const dom = makeDomReachable(page, COMPOSE, w => w.document.getElementById("ed"));
    const w = dom.window;
    const ed = w.document.getElementById("ed");
    const postButton = w.document.querySelector("button");
    w.HTMLElement.prototype.getBoundingClientRect = function () {
      return this === postButton ?
        {x: 10, y: 60, left: 10, top: 60, right: 210, bottom: 100, width: 200, height: 40} :
        {x: 10, y: 10, left: 10, top: 10, right: 210, bottom: 50, width: 200, height: 40};
    };
    w.document.elementFromPoint = (x, y) => y >= 60 ? postButton : ed;
    const inspect = loadInspect(dom);
    const expected = {...EXPECTED_BASE, body: "Hello world"};
    const r = await inspect("rebind_filled_composer", expected);
    ck("R3b document rebind full_page", r.editor === true && r.rebound === true &&
      r.rebound_kind === "document_rebind", r);
    const again = await inspect("composer", expected);
    ck("R3b full_page rebound ready", again.ready === true && again.textMatches === true, again);
  }

  // —— R4 跨文档单图恢复：pbs media_id 必须命中本单上传会话证明 ——
  {
    const mediaId = "1234567890123456789";
    const html = `<div role="dialog" aria-label="发帖">
      <a href="/ymtuanlive"><img alt="羊毛团"></a>
      <div id="ed" contenteditable="true">Hello world</div>
      <div id="attach"><img id="preview" src="https://pbs.twimg.com/media/${mediaId}/photo/1"></div>
      <button aria-label="Post">Post</button>
    </div>`;
    const dom = makeDom(html, COMPOSE);
    const w = dom.window;
    const inspect = loadInspect(dom);
    const img = w.document.getElementById("preview");
    Object.defineProperty(img, "complete", {value: true});
    Object.defineProperty(img, "naturalWidth", {value: 100});
    Object.defineProperty(img, "naturalHeight", {value: 100});
    const expected = {...EXPECTED_BASE, body: "Hello world", media: {sha: "sha-media", width: 100, height: 100},
      rebind_media_proof: {single_media_ids: [mediaId]}};
    const r = await inspect("rebind_filled_composer", expected);
    ck("R4 document rebind media session proof", r.editor === true && r.rebound === true &&
      r.rebound_kind === "document_rebind" && r.diagnostics?.media_facts?.single_media?.upload_session_match === true, r);
    const again = await inspect("composer", {...EXPECTED_BASE, body: "Hello world", media: {sha: "sha-media", width: 100, height: 100}});
    ck("R4 media rebound composer ready", again.ready === true && again.uploadedSha === "sha-media", again);
  }

  // —— R5 跨文档单图缺上传会话证明：不得重绑 ——
  {
    const mediaId = "1234567890123456789";
    const html = `<div role="dialog" aria-label="发帖">
      <a href="/ymtuanlive"><img alt="羊毛团"></a>
      <div id="ed" contenteditable="true">Hello world</div>
      <div id="attach"><img id="preview" src="https://pbs.twimg.com/media/${mediaId}/photo/1"></div>
      <button aria-label="Post">Post</button>
    </div>`;
    const dom = makeDom(html, COMPOSE);
    const w = dom.window;
    const inspect = loadInspect(dom);
    const img = w.document.getElementById("preview");
    Object.defineProperty(img, "complete", {value: true});
    Object.defineProperty(img, "naturalWidth", {value: 100});
    Object.defineProperty(img, "naturalHeight", {value: 100});
    const r = await inspect("rebind_filled_composer", {...EXPECTED_BASE, body: "Hello world",
      media: {sha: "sha-media", width: 100, height: 100}, rebind_media_proof: {single_media_ids: []}});
    ck("R5 unproven media refused", r.reason === "filled_composer_rebind_unconfirmed" &&
      r.diagnostics?.rebind_checks?.media === false, r);
  }

  // —— R4b 跨文档有序多图恢复：逐位 pbs media_id 必须按位置命中本单上传会话 ——
  {
    const mediaId1 = "2234567890123456781";
    const mediaId2 = "2234567890123456782";
    const html = `<div role="dialog" aria-label="发帖">
      <a href="/ymtuanlive"><img alt="羊毛团"></a>
      <div id="ed" contenteditable="true">Hello world</div>
      <div id="attach">
        <img id="preview1" src="https://pbs.twimg.com/media/${mediaId1}/photo/1">
        <img id="preview2" src="https://pbs.twimg.com/media/${mediaId2}/photo/1">
      </div>
      <button aria-label="Post">Post</button>
    </div>`;
    const dom = makeDom(html, COMPOSE);
    const w = dom.window;
    const inspect = loadInspect(dom);
    for (const id of ["preview1", "preview2"]) {
      const img = w.document.getElementById(id);
      Object.defineProperty(img, "complete", {value: true});
      Object.defineProperty(img, "naturalWidth", {value: 100});
      Object.defineProperty(img, "naturalHeight", {value: 100});
    }
    const expected = {...EXPECTED_BASE, body: "Hello world", orderedSha: ["sha-one", "sha-two"], orderedCount: 2,
      rebind_media_proof: {ordered_media_ids: [[mediaId1], [mediaId2]]}};
    const r = await inspect("rebind_filled_composer", expected);
    ck("R4b ordered document rebind media session proof", r.editor === true && r.rebound === true &&
      r.rebound_kind === "document_rebind" && r.diagnostics?.media_facts?.ordered_tile_proofs?.join(",") === "upload_session_media_id,upload_session_media_id", r);
    const again = await inspect("composer", {...EXPECTED_BASE, body: "Hello world", orderedSha: ["sha-one", "sha-two"], orderedCount: 2});
    ck("R4b ordered rebound composer ready", again.ready === true && again.orderedReady === true, again);
  }

  // —— R4c 跨文档有序多图顺序错位：逐位证明不符不得重绑 ——
  {
    const mediaId1 = "2234567890123456781";
    const mediaId2 = "2234567890123456782";
    const html = `<div role="dialog" aria-label="发帖">
      <a href="/ymtuanlive"><img alt="羊毛团"></a>
      <div id="ed" contenteditable="true">Hello world</div>
      <div id="attach">
        <img id="preview1" src="https://pbs.twimg.com/media/${mediaId1}/photo/1">
        <img id="preview2" src="https://pbs.twimg.com/media/${mediaId2}/photo/1">
      </div>
      <button aria-label="Post">Post</button>
    </div>`;
    const dom = makeDom(html, COMPOSE);
    const w = dom.window;
    const inspect = loadInspect(dom);
    for (const id of ["preview1", "preview2"]) {
      const img = w.document.getElementById(id);
      Object.defineProperty(img, "complete", {value: true});
      Object.defineProperty(img, "naturalWidth", {value: 100});
      Object.defineProperty(img, "naturalHeight", {value: 100});
    }
    const r = await inspect("rebind_filled_composer", {...EXPECTED_BASE, body: "Hello world",
      orderedSha: ["sha-one", "sha-two"], orderedCount: 2,
      rebind_media_proof: {ordered_media_ids: [[mediaId2], [mediaId1]]}});
    ck("R4c ordered media order mismatch refused", r.reason === "filled_composer_rebind_unconfirmed" &&
      r.diagnostics?.rebind_checks?.media === false, r);
  }

  // —— R6 作者身份不符：即使正文精确也不得重绑 ——
  {
    const html = DIALOG_NEW.replace('href="/ymtuanlive"', 'href="/someoneelse"');
    const dom = makeDom(html, COMPOSE);
    const w = dom.window;
    const inspect = loadInspect(dom);
    w.document.getElementById("ed").textContent = "Hello world";
    const r = await inspect("rebind_filled_composer", {...EXPECTED_BASE, body: "Hello world"});
    ck("R6 wrong author refused", r.reason === "filled_composer_rebind_unconfirmed" &&
      r.diagnostics?.rebind_checks?.author === false, r);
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
          <div class="header"><a href="/${author}">@${author}</a><a role="link" href="${perm}"><time datetime="${POSTED_AT}">Dec 19</time></a></div>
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

  // —— D8 新 DOM lang 容器分段正文：叶子截断不得遮蔽整段正文 ——
  {
    const splitHtml = `<div lang="en"><span>Hello world </span><span>post body</span></div>`;
    const dom = makeDom(metricsFixture({body: splitHtml}), PERM);
    const M = loadMetrics(dom);
    const r = M.readPermalink(metricsPacket());
    ck("D8 permalink", r.permalink === PERM, r.reason || r.permalink);
    ck("D8 split body accepted", !r.reason, r.reason);
  }

  // ============ D350. public_readback 单图媒体选择（Issue #350 复现）============
  function publicReadbackFixture(mediaHtml, body = "Hello world post body") {
    return `<main><article>
      <div class="header"><a href="/ymtuanlive"><span>羊毛团 @ymtuanlive</span></a>
        <a href="${PERM}"><time datetime="${POSTED_AT}">Dec 19</time></a></div>
      <div class="body" lang="en">${body}</div>
      ${mediaHtml || ""}
    </article></main>`;
  }
  function loadPublicImages(dom) {
    for(const img of dom.window.document.querySelectorAll('img[src*="pbs.twimg.com/media/"]')) {
      Object.defineProperty(img, "complete", {value: true});
      Object.defineProperty(img, "naturalWidth", {value: 640});
      Object.defineProperty(img, "naturalHeight", {value: 360});
    }
  }
  function publicExpected(over = {}) {
    return {...EXPECTED_BASE, body: "Hello world post body", permalink: PERM,
      intentAt: POSTED_AT, expectsImage: true, ...over};
  }

  {
    const media = `<div role="link" class="media-link">
      <a href="${PERM}/photo/1"><img src="https://pbs.twimg.com/media/LINKWRAPPED/photo.jpg" alt="image"></a>
    </div>`;
    const dom = makeDom(publicReadbackFixture(media), PERM);
    loadPublicImages(dom);
    const inspect = loadInspect(dom);
    const r = await inspect("public", publicExpected());
    ck("D350 role=link wrapped media counted", r.media_verified === true && r.image_count === 1,
      {reason: r.reason, image_count: r.image_count, samples: r.media_samples});
  }

  {
    const media = `<div role="link" aria-hidden="true" class="media-link">
      <a href="${PERM}/photo/1"><img src="https://pbs.twimg.com/media/ARIAHIDDEN/photo.jpg" alt="image"></a>
    </div>`;
    const dom = makeDom(publicReadbackFixture(media), PERM);
    loadPublicImages(dom);
    const inspect = loadInspect(dom);
    const r = await inspect("public", publicExpected());
    ck("D350 aria-hidden rendered media counted", r.media_verified === true && r.image_count === 1,
      {reason: r.reason, image_count: r.image_count, samples: r.media_samples});
  }

  {
    const quote = `<div role="link" class="quote">
      <a href="${ORIGIN}/someone/status/${SID_OTHER}"><time datetime="${POSTED_AT}">Dec 18</time></a>
      <div>quoted body</div>
      <img src="https://pbs.twimg.com/media/QUOTED/photo.jpg" alt="quoted">
    </div>`;
    const dom = makeDom(publicReadbackFixture(quote), PERM);
    loadPublicImages(dom);
    const inspect = loadInspect(dom);
    const r = await inspect("public", publicExpected({expectsImage: false}));
    ck("D350 quote card media still excluded", r.media_verified === true && r.image_count === 0,
      {reason: r.reason, image_count: r.image_count, samples: r.media_samples});
  }

  {
    const media = `<div role="link" aria-hidden="true" hidden class="media-link">
      <a href="${PERM}/photo/1"><img src="https://pbs.twimg.com/media/FILTERED/photo.jpg" alt="image"></a>
    </div>`;
    const dom = makeDom(publicReadbackFixture(media), PERM);
    loadPublicImages(dom);
    const inspect = loadInspect(dom);
    const r = await inspect("public", publicExpected());
    const sample = Array.isArray(r.media_samples) && r.media_samples[0];
    ck("D350 media_samples raw fallback", r.reason === "original_media_unconfirmed" &&
      r.image_count === 0 && sample && sample.src.includes("FILTERED") &&
      sample.closest_role === "link" && sample.closest_aria_hidden === true,
      {reason: r.reason, image_count: r.image_count, samples: r.media_samples});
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
        <a role="link" href="${ORIGIN}/alice/status/${SID_A}"><time datetime="${AT_A}">2h</time></a></div>
      <div class="b">First post about AI agents</div>
      <img src="https://pbs.twimg.com/media/AAA/photo.jpg">
    </article>
    <article>
      <div class="h"><a href="/bob"><span>Bob</span></a>
        <a role="link" href="${ORIGIN}/bob/status/${SID_B}"><time datetime="${AT_B}">1h</time></a></div>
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

  // —— E1b readScanBatchInPage：lang 容器分段正文取整段 ——
  {
    const splitTimeline = `<main><article>
      <div class="h"><a href="/alice"><span>Alice</span></a>
        <a role="link" href="${ORIGIN}/alice/status/${SID_A}"><time datetime="${AT_A}">2h</time></a></div>
      <div lang="en"><span>First scan </span><span>split body</span></div>
    </article></main>`;
    const dom = makeDom(splitTimeline, "https://x.com/home");
    const S = loadScan(dom);
    const r = S.readScanBatchInPage();
    ck("E1b split text", r.posts && r.posts[0] && r.posts[0].text === "First scan split body",
      r.posts && r.posts[0] && r.posts[0].text);
  }

  // —— E2 readScanStatusInPage：目标帖命中 ——
  {
    const statusHtml = `<main><article>
      <div class="h"><a href="/ymtuanlive"><span>羊毛团</span></a>
        <a role="link" href="${PERM}"><time datetime="${POSTED_AT}">Dec 19</time></a></div>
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

  // —— E5 publish_verify 扫描媒体懒加载：命中正文指纹不等于可收割；
  // expects_media 的目标必须唤醒/等待配图节点，不能把首轮空媒体快照当事实 ——
  {
    const lazyStatusHtml = `<main><article>
      <div class="h"><a href="/ymtuanlive"><span>羊毛团</span></a>
        <a href="${PERM}"><time datetime="${POSTED_AT}">Dec 19</time></a></div>
      <div class="b">Lazy media direct post body</div>
    </article></main>`;
    const dom = makeDom(lazyStatusHtml, PERM);
    const S = loadScan(dom);
    let evals = 0;
    const adapter = {
      evalIn: async (fn, args) => {evals++; return fn(...args);},
      waiting: async () => {
        if(!dom.window.document.querySelector('img[src*="pbs.twimg.com/media/"]')){
          const img = dom.window.document.createElement("img");
          img.setAttribute("src", "https://pbs.twimg.com/media/lazy/photo.jpg");
          Object.defineProperty(img, "complete", {value: true});
          Object.defineProperty(img, "naturalWidth", {value: 640});
          Object.defineProperty(img, "naturalHeight", {value: 360});
          dom.window.document.querySelector("article").appendChild(img);
        }
      },
    };
    const out = await S.run({packet:{kind:"status_verify",url:PERM,
        target:{kind:"publish_verify",expects_media:true}},
      deadline:new Date(Date.now()+10000).toISOString()}, adapter);
    ck("E5 status_verify waits lazy media", out.status_result?.found?.image_count === 1 &&
      out.status_result?.found?.image_loaded === true && evals >= 2,
      {evals, found: out.status_result && out.status_result.found});
  }
  {
    const lazyTimelineHtml = `<main><article>
      <div class="h"><a href="/alice"><span>Alice</span></a>
        <a role="link" href="${ORIGIN}/alice/status/${SID_A}"><time datetime="${AT_A}">2h</time></a></div>
      <div class="b">Lazy timeline media fingerprint body</div>
    </article></main>`;
    const dom = makeDom(lazyTimelineHtml, "https://x.com/alice");
    const S = loadScan(dom);
    let batchEvals = 0;
    const adapter = {
      evalIn: async (fn, args) => {
        if(fn === S.readScanBatchInPage)batchEvals++;
        return fn(...args);
      },
      waiting: async () => {
        if(!dom.window.document.querySelector('img[src*="pbs.twimg.com/media/"]')){
          const img = dom.window.document.createElement("img");
          img.setAttribute("src", "https://pbs.twimg.com/media/lazy-timeline/photo.jpg");
          Object.defineProperty(img, "complete", {value: true});
          Object.defineProperty(img, "naturalWidth", {value: 640});
          Object.defineProperty(img, "naturalHeight", {value: 360});
          dom.window.document.querySelector("article").appendChild(img);
        }
      },
    };
    const out = await S.run({packet:{kind:"timeline_scan",url:ORIGIN+"/alice",
        fingerprint:"Lazy timeline media fingerprint",max_viewports:1,
        target:{kind:"publish_verify",expects_media:true}},
      deadline:new Date(Date.now()+10000).toISOString()}, adapter);
    const hit = out.posts.find(p => p.status_id === SID_A);
    ck("E5 timeline fingerprint waits lazy media", out.stop_reason === "fingerprint_matched" &&
      hit?.image_count === 1 && hit?.image_loaded === true && batchEvals >= 2,
      {stop_reason: out.stop_reason, hit, batchEvals});
  }

  // —— R7 sourceMedia 生产函数：单图字节包必须携带 md5，供跨文档 rebound 的上传会话证据归位 ——
  {
    const start = swSrc.indexOf("async function sourceMedia(send,pack){");
    const end = swSrc.indexOf("// pickWindow", start);
    ck("R7 sourceMedia extraction", start >= 0 && end > start, {start, end});
    if(start >= 0 && end > start){
      const bytes = nodeCrypto.randomBytes(521);
      const sha = nodeCrypto.createHash("sha256").update(bytes).digest("hex");
      const md5 = nodeCrypto.createHash("md5").update(bytes).digest("hex");
      const sandbox = {console, Uint8Array, DataView, Math, Number, String, Object, Array, Error, Promise, Blob,
        atob: value => Buffer.from(value, "base64").toString("binary"),
        crypto, URL,
        createImageBitmap: async () => ({width: 20, height: 10, close(){}})};
      sandbox.globalThis = sandbox;
      vm.createContext(sandbox);
      vm.runInContext(fs.readFileSync(path.join(EXT, "upload-bind.js"), "utf8"), sandbox);
      vm.runInContext("const bytesOf=value=>Uint8Array.from(atob(value),c=>c.charCodeAt(0));\n" +
        "const sha256=async bytes=>[...new Uint8Array(await crypto.subtle.digest(\"SHA-256\",bytes))].map(b=>b.toString(16).padStart(2,\"0\")).join(\"\");\n" +
        swSrc.slice(start, end).replace(/\s+$/, "") + "\n;globalThis.__sourceMedia=sourceMedia;", sandbox);
      const got = await sandbox.__sourceMedia(async () => ({base64: bytes.toString("base64"), mime: "image/png"}),
        {media: {id: sha, href: "/media/one", mime: "image/png"}});
      ck("R7 sourceMedia carries upload md5", got && got.sha === sha && got.md5 === md5 &&
        got.width === 20 && got.height === 10, got && {sha: got.sha, md5: got.md5, width: got.width, height: got.height});
    }
  }

  // —— R8 compactUploadEvidence 回执副本：APPEND 二进制不进表,
  // INIT/FINALIZE 优先保留,诊断总量必须远在 receipt 存档帽以内 ——
  {
    const sandbox = {console, URL};
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(EXT, "upload-bind.js"), "utf8"), sandbox);
    const entries = [
      {command: "APPEND", at: 0, url: "https://upload.x.com/i/media/upload.json?command=APPEND&media_id=1",
        postData: "binary".repeat(1000), responseStatus: 200, responseBody: "x".repeat(1000)},
    ];
    for (let i = 0; i < 4; i++) entries.push({command: "INIT", at: i + 1,
      url: "https://upload.x.com/i/media/upload.json?command=INIT&total_bytes=100&media_type=image/png",
      postData: "p".repeat(500), responseStatus: 200, responseBody: "b".repeat(700)});
    for (let i = 0; i < 30; i++) entries.push({command: "STATUS", at: 10 + i,
      url: "https://upload.x.com/i/media/upload.json?command=STATUS&media_id=90" + i,
      postData: "p".repeat(500), responseStatus: 200, responseBody: "b".repeat(700)});
    for (let i = 0; i < 4; i++) entries.push({command: "FINALIZE", at: 50 + i,
      url: "https://upload.x.com/i/media/upload.json?command=FINALIZE&media_id=90123456789012345" + i,
      postData: "p".repeat(500), responseStatus: 200, responseBody: "b".repeat(700)});
    const compact = sandbox.YangmaoUploadBind.compactUploadEvidence(entries);
    const bytes = JSON.stringify(compact).length;
    ck("R8 compact upload evidence bounded and keeps finalize chain", bytes <= 12000 &&
      !compact.some(e => e.command === "APPEND") &&
      compact.filter(e => e.command === "FINALIZE").length === 4 &&
      compact.filter(e => e.command === "INIT").length === 4,
      {bytes, commands: compact.map(e => e.command)});
  }

  console.log(`shortpost-anchor-check: ${pass} passed, ${failn} failed`);
  process.exit(failn ? 1 : 0);
}

main().catch(e => { console.error("HARNESS ERROR", e); process.exit(1); });
