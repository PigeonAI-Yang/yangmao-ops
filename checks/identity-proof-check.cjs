// identity-proof 证据模型 harness（12-20 testid 灭绝重建回归门）。
// 从真实 browser-extension/identity-proof.js 提取模块源码，在 vm 沙箱装载
// 出 YangmaoIdentityProof，再把 identityProofInPage/domForensicsInPage 的
// 函数源码字符串（与 executeScript 序列化/expected.identity_src 通道同源）
// 放进 jsdom 页内 eval——断言四独立证据项的命中/矛盾/缺失记账与裁决。
const fs = require("fs");
const vm = require("vm");
const path = require("path");
const {JSDOM} = require(path.join(__dirname, "harness-env", "node_modules", "jsdom"));

const MODULE = path.join(__dirname, "..", "browser-extension", "identity-proof.js");
const src = fs.readFileSync(MODULE, "utf8");
const sandbox = {globalThis: {}};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(src, sandbox);
const MOD = sandbox.YangmaoIdentityProof;
if (!MOD?.source || !MOD?.forensicsSource) { console.error("module extraction failed"); process.exit(1); }

const HOME = "https://x.com/home";
const LIST = "https://x.com/i/lists/1606856138064633856";
const ACCOUNT = "@ymtuanlive";

let pass = 0, failn = 0;
function ck(name, cond, extra) {
  if (cond) pass++;
  else { failn++; console.log("FAIL", name, extra || ""); }
}

function makeDom(html, url) {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`,
    {url: url || LIST, pretendToBeVisual: true, runScripts: "outside-only"});
  const w = dom.window;
  // jsdom 环境补丁：innerText→textContent、getClientRects 非空（可见判定依赖）。
  Object.defineProperty(w.HTMLElement.prototype, "innerText",
    {get() { return this.textContent; }, configurable: true});
  w.Element.prototype.getClientRects = function () { return [{x: 0, y: 0, width: 10, height: 10}]; };
  return dom;
}
function runProof(dom, account, url) {
  return dom.window.eval("(" + MOD.source + ")")(account, url);
}
function runForensics(dom, opts) {
  return dom.window.eval("(" + MOD.forensicsSource + ")")(opts);
}

// —— 12-20 新版 markup（job44 实据形态）：无 testid，nav 资料锚 +
// 账号行（href 本号 + innerText 含 @handle + 头像 img）。
const NAV_NEW = `
<nav role="navigation" aria-label="Primary">
  <a href="/home">主页</a>
  <a href="/explore">探索</a>
  <a href="/notifications">通知</a>
  <a href="/messages">私信</a>
  <a href="/i/bookmarks">书签</a>
  <a href="/jobs">Jobs</a>
  <a href="/i/communities">社群</a>
  <a href="/i/premium_sign_up">Premium</a>
  <a href="/ymtuanlive">个人资料</a>
  <a href="/more">更多</a>
</nav>`;
const ACCOUNT_ROW = (href, name, handle) => `
<a href="${href}" aria-label="${name} ${handle}">
  <div>${name}</div><div>${handle}</div>
  <img src="https://pbs.twimg.com/profile_images/1999999999/abc_normal.jpg">
</a>`;
const HEADER_NEW = `<header role="banner">${NAV_NEW}${ACCOUNT_ROW("/ymtuanlive", "羊毛团 | Dibo", "@ymtuanlive")}
  <a href="/compose/post">发帖</a></header>`;

// —— 旧 testid markup（放量期可能存活）。
const HEADER_LEGACY = `
<header role="banner">
<nav role="navigation" aria-label="Primary">
  <a href="/home" data-testid="AppTabBar_Home_Link">主页</a>
  <a href="/ymtuanlive" data-testid="AppTabBar_Profile_Link" aria-label="个人资料">个人资料</a>
</nav>
<button data-testid="SideNav_AccountSwitcher_Button" aria-label="羊毛团 | Dibo @ymtuanlive">
  <div data-testid="UserAvatar-Container-ymtuanlive"><img alt="" src="https://pbs.twimg.com/profile_images/1999999999/abc_normal.jpg"></div>
  <div>羊毛团 | Dibo</div><div>@ymtuanlive</div>
</button></header>`;

// Case 1: 新版 markup 全命中 → confirmed，三项独立命中记账。
{
  const r = runProof(makeDom(HEADER_NEW), ACCOUNT, LIST);
  ck("new markup confirmed", r.verdict === "confirmed", r.verdict);
  ck("new markup hits>=3", r.hits >= 3, "hits=" + r.hits);
  ck("new markup exact_url", r.exact_url === true);
  ck("nav_profile_href hit", r.evidence.some(e => e.signal === "nav_profile_href" && e.state === "hit"));
  ck("account_row_href hit", r.evidence.some(e => e.signal === "account_row_href" && e.state === "hit"));
  ck("account_row_text hit", r.evidence.some(e => e.signal === "account_row_text" && e.state === "hit"));
  ck("legacy_testid miss recorded", r.evidence.some(e => e.signal === "legacy_testid" && e.state === "miss"));
  ck("no contradictions", r.contradictions === 0);
  ck("not uncertain", r.identity_uncertain === false);
  ck("display_name collected", r.display_name != null, r.display_name);
  ck("portrait fingerprint", r.portrait === "/profile_images/1999999999/abc.jpg", r.portrait);
  ck("legacy mirror numeric", typeof r.legacy.avatars === "number" && typeof r.legacy.profiles === "number");
}

// Case 2: 旧 testid markup → confirmed（(a)+(d) 命中）。
{
  const r = runProof(makeDom(HEADER_LEGACY), ACCOUNT, LIST);
  ck("legacy markup confirmed", r.verdict === "confirmed", r.verdict);
  ck("legacy_testid hit", r.evidence.some(e => e.signal === "legacy_testid" && e.state === "hit"));
}

// Case 3: 错号 markup → wrong（矛盾优先，多条记账）。
{
  const wrong = `<header role="banner">${NAV_NEW.replace("/ymtuanlive", "/otheruser")}
    ${ACCOUNT_ROW("/otheruser", "别人", "@otheruser")}</header>`;
  const r = runProof(makeDom(wrong), ACCOUNT, LIST);
  ck("wrong account verdict", r.verdict === "wrong", r.verdict);
  ck("wrong contradictions>=2", r.contradictions >= 2, r.contradictions);
  ck("wrong_handle captured", r.wrong_handle === "@otheruser", r.wrong_handle);
  ck("nav contradiction entry", r.evidence.some(e => e.signal === "nav_profile_href" && e.state === "contradiction"));
  ck("row contradiction entry", r.evidence.some(e => e.signal === "account_row_href" && e.state === "contradiction"));
  ck("text contradiction entry", r.evidence.some(e => e.signal === "account_row_text" && e.state === "contradiction"));
}

// Case 4: 单证据降级 → uncertain（只有 nav 锚命中，账号行/legacy 全缺）。
{
  const only = `<header role="banner">${NAV_NEW}</header>`;
  const r = runProof(makeDom(only), ACCOUNT, LIST);
  ck("single evidence uncertain", r.verdict === "uncertain", r.verdict);
  ck("identity_uncertain flag", r.identity_uncertain === true);
  ck("hits===1", r.hits === 1, r.hits);
  ck("no contradiction", r.contradictions === 0);
}

// Case 5: 零命中零矛盾 → unconfirmed（absent_layout）。
{
  const r = runProof(makeDom(`<main><article><div>content</div></article></main>`), ACCOUNT, LIST);
  ck("absent layout unconfirmed", r.verdict === "unconfirmed", r.verdict);
  ck("absent hits 0", r.hits === 0);
  ck("miss entries recorded", r.evidence.filter(e => e.state === "miss").length >= 3);
}

// Case 6: URL/canonical 变体仍命中（大小写、绝对/相对、尾斜杠）。
{
  const variants = [
    `<header role="banner"><nav><a href="https://x.com/ymtuanlive">个人资料</a></nav>${ACCOUNT_ROW("/ymtuanlive/", "羊毛团 | Dibo", "@ymtuanlive")}</header>`,
    `<header role="banner"><nav><a href="/YMTUANLIVE">个人资料</a></nav>${ACCOUNT_ROW("https://x.com/Ymtuanlive", "羊毛团 | Dibo", "@ymtuanlive")}</header>`,
  ];
  variants.forEach((html, i) => {
    const r = runProof(makeDom(html), ACCOUNT, LIST);
    ck(`canonical variant ${i} confirmed`, r.verdict === "confirmed", r.verdict + " hits=" + r.hits);
  });
}

// Case 7: URL 不匹配时不判 confirmed（exact_url 要求）。
{
  const r = runProof(makeDom(HEADER_NEW), ACCOUNT, "https://x.com/other-page");
  ck("url mismatch not confirmed", r.verdict !== "confirmed" && r.verdict !== "wrong", r.verdict);
  ck("exact_url false", r.exact_url === false);
}

// Case 8: 弹层在场时不判 confirmed（dialog 阻塞）。
{
  const html = HEADER_NEW + `<div role="dialog"><h2>确认</h2></div>`;
  const r = runProof(makeDom(html), ACCOUNT, LIST);
  ck("dialog blocks confirmed", r.verdict !== "confirmed" && r.verdict !== "wrong", r.verdict);
  ck("dialogs counted", r.dialogs === 1);
}

// Case 9: 矛盾优先于命中（同页既有本号锚又有他人账号行）。
{
  const mixed = `<header role="banner">${NAV_NEW}${ACCOUNT_ROW("/otheruser", "别人", "@otheruser")}</header>`;
  const r = runProof(makeDom(mixed), ACCOUNT, LIST);
  ck("contradiction beats hits", r.verdict === "wrong", r.verdict);
  ck("hit still recorded", r.evidence.some(e => e.signal === "nav_profile_href" && e.state === "hit"));
}

// Case 10: domForensics 结构普查（article_skeleton + compose_reachability + census）。
{
  const html = `
  <a href="/compose/post">发帖</a>
  <article><div role="group"><a href="/ymtuanlive/status/1"><time datetime="2026-12-20T01:00:00Z">1h</time></a>
    <div lang="zh">正文正文正文</div><img src="https://pbs.twimg.com/media/AAA/name=small"></div></article>
  <article><div>第二条</div></article>
  <article><div>第三条(不入 census)</div></article>`;
  const f = runForensics(makeDom(html), {skeleton: true});
  ck("skeleton present", f.article_skeleton && Array.isArray(f.article_skeleton.items));
  ck("skeleton first 2 only", f.article_skeleton.items.length === 2 && f.article_skeleton.total_articles === 3,
    JSON.stringify(f.article_skeleton && {n: f.article_skeleton.items.length, t: f.article_skeleton.total_articles}));
  ck("skeleton truncated flag", f.article_skeleton.truncated === true);
  const a0 = f.article_skeleton.items[0];
  ck("skeleton tag", a0.tag === "article");
  ck("skeleton children", Array.isArray(a0.children) && a0.children.length >= 1);
  ck("skeleton text_len", typeof a0.text_len === "number");
  ck("skeleton lang div", f.article_skeleton.items.some(i => JSON.stringify(i).includes('"has_lang_div":true')));
  const skelBlob = JSON.stringify(f.article_skeleton.items);
  ck("skeleton href collected", skelBlob.includes('"href":"/ymtuanlive/status/1"'), skelBlob.slice(0, 200));
  ck("skeleton time collected", skelBlob.includes('"time":"2026-12-20T01:00:00Z"'));
  ck("skeleton img host+path", /"img":"pbs\.twimg\.com\/media\//.test(skelBlob));
  ck("compose reachability", f.compose_reachability && f.compose_reachability.total === 1 &&
    f.compose_reachability.items[0].href === "/compose/post", JSON.stringify(f.compose_reachability));
  ck("testid census shape", f.testid_census && typeof f.testid_census.total === "number");
  ck("basics present", typeof f.react_root === "boolean" && typeof f.readyState === "string");
}

// Case 11: domForensics 分段开关（成功路径只要 skeleton）。
{
  const f = runForensics(makeDom(`<article><div>x</div></article>`),
    {basics: false, census: false, links: false, aria: false, skeleton: true, compose: false});
  ck("skeleton-only mode", f.article_skeleton && f.testid_census === undefined &&
    f.compose_reachability === undefined && f.react_root === undefined);
}

// —— 12-20 r82 区域排除回归（job46 死因：census 形态 nav 无 header/banner
// 祖先，scope=null 致 account_row 双 miss）。修复后 account_row 全文档枚举
// + 排除 main/article/[role=main]/nav 内部节点，命中/矛盾记祖先链，
// miss 记 exclusion_stats 三项。
const NAV_CENSUS = `
<nav role="navigation" aria-label="Primary">
  <a href="/home">主页</a><a href="/explore">探索</a><a href="/notifications">通知</a>
  <a href="/messages">私信</a><a href="/i/grok">Grok</a><a href="/i/bookmarks">书签</a>
  <a href="/i/communities">社群</a><a href="/i/premium_sign_up">Premium</a>
  <a href="/i/verified-orgs-signup">已认证组织</a><a href="/ymtuanlive">个人资料</a>
  <a href="/settings">设置</a><a href="/i/more">更多</a>
</nav>`;
const CHIP = ACCOUNT_ROW("/ymtuanlive", "羊毛团 | Dibo", "@ymtuanlive");
const ancOk = v => typeof v === "string" && v.length <= 64 &&
  /^[a-z?]+(>[a-z?]+){0,2}$/.test(v);
const statsOk = s => s && typeof s === "object" &&
  Number.isInteger(s.enumerated) && Number.isInteger(s.excluded_region) &&
  Number.isInteger(s.filtered_invisible);

// Case 12 (i): chip 挂 nav 尾部槽位（nav 外紧邻兄弟，无 header/banner 包裹）
// → confirmed；命中记账含祖先链。
{
  const html = `<div>${NAV_CENSUS}${CHIP}</div>`;
  const r = runProof(makeDom(html), ACCOUNT, LIST);
  ck("nav-tail chip confirmed", r.verdict === "confirmed", r.verdict);
  ck("nav-tail hits>=3", r.hits >= 3, "hits=" + r.hits);
  const rowHit = r.evidence.find(e => e.signal === "account_row_href" && e.state === "hit");
  ck("nav-tail row_href hit", !!rowHit);
  ck("nav-tail hit ancestors recorded", ancOk(rowHit?.ancestors), rowHit?.ancestors);
  const navHit = r.evidence.find(e => e.signal === "nav_profile_href" && e.state === "hit");
  ck("nav hit ancestors recorded", ancOk(navHit?.ancestors), navHit?.ancestors);
}

// Case 13 (ii): job44 真实形态——nav 12 锚 + chip 裸挂散置 body div，
// 无 header/banner 包裹 → 必须 confirmed。
{
  const html = `<div>${NAV_CENSUS}</div><div><div>${CHIP}</div></div><div>散置内容</div>`;
  const r = runProof(makeDom(html), ACCOUNT, LIST);
  ck("scattered chip confirmed", r.verdict === "confirmed", r.verdict);
  ck("scattered row_href hit", r.evidence.some(e => e.signal === "account_row_href" && e.state === "hit"));
  ck("scattered row_text hit", r.evidence.some(e => e.signal === "account_row_text" && e.state === "hit"));
  const rowHit = r.evidence.find(e => e.signal === "account_row_href" && e.state === "hit");
  ck("scattered ancestors shape", ancOk(rowHit?.ancestors) && rowHit.ancestors.split(">").length >= 2,
    rowHit?.ancestors);
}

// Case 14 (iii): chip 缺席仅 nav 命中 → uncertain 不判死；miss 记
// exclusion_stats 三项分开。
{
  const r = runProof(makeDom(`<div>${NAV_CENSUS}</div>`), ACCOUNT, LIST);
  ck("chip absent uncertain", r.verdict === "uncertain", r.verdict);
  ck("chip absent hits===1", r.hits === 1, r.hits);
  ck("chip absent no contradiction", r.contradictions === 0);
  const hrefMiss = r.evidence.find(e => e.signal === "account_row_href" && e.state === "miss");
  ck("href miss exclusion_stats", statsOk(hrefMiss?.exclusion_stats),
    JSON.stringify(hrefMiss?.exclusion_stats));
  const textMiss = r.evidence.find(e => e.signal === "account_row_text" && e.state === "miss");
  ck("text miss exclusion_stats", statsOk(textMiss?.exclusion_stats));
}

// Case 15 (iv): 错号 chip 在散置区 → wrong 优先；矛盾记账含祖先链。
{
  const html = `<div>${NAV_CENSUS}</div><div>${ACCOUNT_ROW("/otheruser", "别人", "@otheruser")}</div>`;
  const r = runProof(makeDom(html), ACCOUNT, LIST);
  ck("scattered wrong verdict", r.verdict === "wrong", r.verdict);
  ck("scattered wrong_handle", r.wrong_handle === "@otheruser", r.wrong_handle);
  const rowContra = r.evidence.find(e => e.signal === "account_row_href" && e.state === "contradiction");
  ck("wrong contradiction ancestors", ancOk(rowContra?.ancestors), rowContra?.ancestors);
}

// Case 16 (v): own-list 头部形态——main 内本号 handle 文本 + chip 缺席
// → 排除区不命中不矛盾，配合 nav 单命中落 uncertain。
{
  const html = `<div>${NAV_CENSUS}</div>
  <main><div><a href="/ymtuanlive">羊毛团 | Dibo</a><span>@ymtuanlive</span></div>
    <article><div>名单内帖子</div></article></main>`;
  const r = runProof(makeDom(html), ACCOUNT, LIST);
  ck("own-list header uncertain", r.verdict === "uncertain", r.verdict);
  ck("own-list no contradiction", r.contradictions === 0, r.contradictions);
  ck("own-list row_href miss", r.evidence.some(e => e.signal === "account_row_href" && e.state === "miss"));
  const hrefMiss = r.evidence.find(e => e.signal === "account_row_href" && e.state === "miss");
  ck("own-list excluded_region counted",
    statsOk(hrefMiss?.exclusion_stats) &&
    hrefMiss.exclusion_stats.excluded_region === hrefMiss.exclusion_stats.enumerated &&
    hrefMiss.exclusion_stats.excluded_region >= 13,
    JSON.stringify(hrefMiss?.exclusion_stats));
}

console.log(`\nidentity-proof-check: ${pass} passed, ${failn} failed`);
process.exit(failn ? 1 : 0);
