// relationship-anchor 证据模型 harness（12-20 testid 灭绝重建回归门）。
// 从真实 browser-extension/relationship-follow.js 提取 relationFollowRead
// 函数源码（与 executeScript 序列化通道同源），在 jsdom 页内 eval 后用
// identitySrc=identity-proof.js 的 MOD.source 驱动——与生产
// YangmaoIdentityProof.source args 通道逐字一致。覆盖：新版零 testid
// 关注/取关按钮、确认弹层中英双形态、legacy testid 兼容、错号防误点、
// 控件缺席降级、身份 proof 集成、菜单兜底、uid rest_id 守卫、
// account_controls 取证字段。
const fs = require("fs");
const vm = require("vm");
const path = require("path");
const {JSDOM} = require(path.join(__dirname, "harness-env", "node_modules", "jsdom"));

const EXT = path.join(__dirname, "..", "browser-extension");
const src = fs.readFileSync(path.join(EXT, "relationship-follow.js"), "utf8");
const a = src.indexOf("function relationFollowRead(");
const b = src.indexOf("async function relationFollowCommand(");
if (a < 0 || b < 0) { console.error("relationFollowRead extraction failed"); process.exit(1); }
const FN_SRC = src.slice(a, b).trim();

// identity-proof 模块装载（与 identity-proof-check.cjs 同法）。
const ipSrc = fs.readFileSync(path.join(EXT, "identity-proof.js"), "utf8");
const sandbox = {globalThis: {}};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(ipSrc, sandbox);
const MOD = sandbox.YangmaoIdentityProof;
if (!MOD?.source) { console.error("identity-proof module extraction failed"); process.exit(1); }

const ACCOUNT = "@ymtuanlive";
const TARGET = "targetuser";
const UID = "12345";
const EXPECTED = {account: ACCOUNT, target: TARGET, uid: UID};
const FUTURE = new Date(Date.now() + 60000).toISOString();
const PAST = new Date(Date.now() - 60000).toISOString();

let pass = 0, failn = 0;
function ck(name, cond, extra) {
  if (cond) pass++;
  else { failn++; console.log("FAIL", name, extra || ""); }
}

// —— 页面 chrome（viewer 身份锚，identity-proof 新版 markup 形态）——
const NAV = `<nav role="navigation" aria-label="Primary">
  <a href="/home">Home</a><a href="/explore">Explore</a>
  <a href="/notifications">Notifications</a><a href="/messages">Messages</a>
  <a href="/ymtuanlive">Profile</a></nav>`;
const VIEWER = `<header><a href="/ymtuanlive" aria-label="羊毛团 @ymtuanlive">
  <div>羊毛团</div><div>@ymtuanlive</div>
  <img src="https://pbs.twimg.com/profile_images/1999999999/abc_normal.jpg"></a></header>`;
const VIEWER_WRONG = `<header><a href="/otheruser" aria-label="别人 @otheruser">
  <div>别人</div><div>@otheruser</div></a></header>`;
const NAV_WRONG = NAV.replace('/ymtuanlive">Profile', '/otheruser">Profile');

// —— 资料页头（@target 文本 + counts 双链 + 动作按钮区）——
function profileMain(inner, extra = "") {
  return `<main><div class="profhead">${inner}</div>
    <article><div>post body</div></article>${extra}</main>`;
}
const IDLINE = `<div class="idline"><span dir="ltr">@${TARGET}</span></div>`;
const COUNTS = `<div class="counts">
  <a href="/${TARGET}/following">Following <b>321</b></a>
  <a href="/${TARGET}/followers">Followers <b>654</b></a></div>`;
const head = (actionHtml, mid = IDLINE + COUNTS) => profileMain(`<div>${mid}${actionHtml}</div>`);

const SHEET_EN = `<div role="dialog" aria-label="Unfollow confirmation">
  <h2>Unfollow @${TARGET}?</h2>
  <div>They won't be notified.</div>
  <button>Cancel</button><button>Unfollow</button></div>`;
const SHEET_ZH = `<div role="dialog" aria-label="取消关注确认">
  <h2>取消关注 @${TARGET}？</h2>
  <div>对方不会收到通知。</div>
  <button>取消</button><button>确定</button></div>`;
const MENU = `<div role="menu"><div role="menuitem">Unfollow @${TARGET}</div>
  <div role="menuitem">Mute @${TARGET}</div><div role="menuitem">Block @${TARGET}</div></div>`;

function makeDom(html, url) {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`,
    {url: url || `https://x.com/${TARGET}`, pretendToBeVisual: true, runScripts: "outside-only"});
  const w = dom.window;
  Object.defineProperty(w.HTMLElement.prototype, "innerText",
    {get() { return this.textContent; }, configurable: true});
  w.Element.prototype.getClientRects = function () { return [{x: 0, y: 0, width: 10, height: 10}]; };
  if (w.document.readyState === "loading")
    Object.defineProperty(w.document, "readyState", {value: "complete", configurable: true});
  return dom;
}
function runRead(dom, expected, dispatch, night, capture, identitySrc) {
  const fn = dom.window.eval("(" + FN_SRC + ")");
  return fn(expected || EXPECTED, dispatch || null, night || null,
    capture === undefined ? true : capture, identitySrc === undefined ? MOD.source : identitySrc);
}
function page(chrome, mainExtra = "") {
  return `${NAV}${VIEWER}${profileMain(mainExtra)}`;
}

// ============ A. 新版零 testid：Follow 按钮 → observed not_following ============
{
  const dom = makeDom(page("", head(`<div class="actions"><button>Follow</button></div>`)));
  const r = runRead(dom);
  ck("A status observed", r.status === "observed", r.status);
  ck("A viewer_relationship", r.viewer_relationship === "not_following", r.viewer_relationship);
  ck("A uid passthrough", r.uid === UID, r.uid);
  ck("A account", r.account === ACCOUNT);
  ck("A profile_url", r.profile_url === `https://x.com/${TARGET}`, r.profile_url);
  ck("A observed_at", typeof r.observed_at === "string" && r.observed_at.length > 10);
  const ac = r.account_controls || {};
  ck("A controls attached", !!r.account_controls);
  ck("A census testid zero", ac.census && ac.census.testid === 0, JSON.stringify(ac.census));
  ck("A census buttons>0", ac.census && ac.census.buttons > 0);
  ck("A handle_cells>=1", ac.handle_cells >= 1, ac.handle_cells);
  ck("A header_boxes===1", ac.header_boxes === 1, ac.header_boxes);
  ck("A action_candidates", (ac.action_candidates || []).some(s => s.startsWith("not_following:")),
    JSON.stringify(ac.action_candidates));
  ck("A identity confirmed", ac.identity_verdict === "confirmed", ac.identity_verdict);
  ck("A identity_hits>=2", ac.identity_hits >= 2, ac.identity_hits);
  ck("A counts_links", (ac.counts_links || []).length >= 2, JSON.stringify(ac.counts_links));
}

// ============ B. Following 按钮 → observed following ============
{
  const dom = makeDom(page("", head(`<div class="actions"><button>Following</button></div>`)));
  const r = runRead(dom);
  ck("B status observed", r.status === "observed", r.status);
  ck("B viewer_relationship", r.viewer_relationship === "following", r.viewer_relationship);
}

// ============ C. aria-label 图标按钮「Follow @target」→ not_following ============
{
  const dom = makeDom(page("", head(
    `<div class="actions"><button aria-label="Follow @${TARGET}"><svg></svg></button></div>`)));
  const r = runRead(dom);
  ck("C status observed", r.status === "observed", r.status);
  ck("C not_following", r.viewer_relationship === "not_following", r.viewer_relationship);
}

// ============ D. 中文双形态 ============
{
  const d1 = makeDom(page("", head(`<div class="actions"><button>关注</button></div>`)));
  ck("D 关注→not_following", runRead(d1).viewer_relationship === "not_following");
  const d2 = makeDom(page("", head(`<div class="actions"><button>正在关注</button></div>`)));
  ck("D 正在关注→following", runRead(d2).viewer_relationship === "following");
  const d3 = makeDom(page("", head(`<div class="actions"><button aria-label="取消关注 @${TARGET}"></button></div>`)));
  ck("D 取消关注@handle→following", runRead(d3).viewer_relationship === "following");
}

// ============ E. legacy testid 兼容（按文案分类，uid 回落 expected）============
{
  const d1 = makeDom(page("", head(`<div class="actions"><button data-testid="12345-follow">Follow</button></div>`)));
  const r1 = runRead(d1);
  ck("E legacy follow observed", r1.status === "observed" && r1.viewer_relationship === "not_following", r1.status);
  const d2 = makeDom(page("", head(`<div class="actions"><button data-testid="12345-unfollow">Following</button></div>`)));
  const r2 = runRead(d2);
  ck("E legacy unfollow observed", r2.status === "observed" && r2.viewer_relationship === "following", r2.status);
}

// ============ F. 错号防误点：按钮 @handle 不匹配 → 存疑不上 ============
{
  const dom = makeDom(page("", head(`<div class="actions"><button>Follow @otheruser</button></div>`)));
  const r = runRead(dom);
  ck("F wrong-handle button 存疑", r.status === "uid_unconfirmed", r.status);
  ck("F no click possible", !r.clicked_at);
  const ac = r.account_controls || {};
  ck("F action_candidates empty", (ac.action_candidates || []).length === 0, JSON.stringify(ac.action_candidates));
}

// ============ G. 双动作按钮歧义 → 存疑 ============
{
  const dom = makeDom(page("", head(`<div class="actions"><button>Follow</button><button>关注</button></div>`)));
  ck("G ambiguous buttons 存疑", runRead(dom).status === "uid_unconfirmed");
}

// ============ H. 控件缺席 → 存疑 ============
{
  const dom = makeDom(page("", head(`<div class="actions"></div>`)));
  ck("H absent control 存疑", runRead(dom).status === "uid_unconfirmed");
}

// ============ I. 缺 counts 双链 → 头区块不可唯一解析 ============
{
  const dom = makeDom(page("", profileMain(`<div>${IDLINE}<div class="actions"><button>Follow</button></div></div>`)));
  const r = runRead(dom);
  ck("I no counts link 存疑", r.status === "uid_unconfirmed", r.status);
  ck("I header_boxes 0", (r.account_controls || {}).header_boxes === 0);
}

// ============ J. 缺 @target 文本 → profile_unconfirmed ============
{
  const dom = makeDom(page("", profileMain(`<div>${COUNTS}<div class="actions"><button>Follow</button></div></div>`)));
  const r = runRead(dom);
  ck("J no handle cell", r.status === "profile_unconfirmed", r.status);
  ck("J handle_cells 0", (r.account_controls || {}).handle_cells === 0);
}

// ============ K. 错号页面 → wrong_account ============
{
  const html = `${NAV_WRONG}${VIEWER_WRONG}${profileMain(`<div>${IDLINE}${COUNTS}<div class="actions"><button>Follow</button></div></div>`)}`;
  const dom = makeDom(html);
  const r = runRead(dom);
  ck("K wrong account", r.status === "wrong_account", r.status);
  ck("K wrong_handle", (r.account_controls || {}).wrong_handle === "@otheruser",
    (r.account_controls || {}).wrong_handle);
}

// ============ L. identitySrc 缺失 → account_unconfirmed（绝不放行）============
{
  const dom = makeDom(page("", head(`<div class="actions"><button>Follow</button></div>`)));
  const r = runRead(dom, EXPECTED, null, null, true, null);
  ck("L no identity src 存疑", r.status === "account_unconfirmed", r.status);
  ck("L identity_src false", (r.account_controls || {}).identity_src === false);
}

// ============ M. 非 behind 弹层在场 → profile_unconfirmed ============
{
  const dom = makeDom(page("", head(`<div class="actions"><button>Follow</button></div>`) + SHEET_EN));
  ck("M dialog blocks observe", runRead(dom).status === "profile_unconfirmed");
}

// ============ N. night 观察：badge 双形态 ============
{
  const d1 = makeDom(page("", profileMain(`<div>${IDLINE}<span class="fb">Follows you</span>${COUNTS}<div class="actions"><button>Following</button></div></div>`)));
  const r1 = runRead(d1, EXPECTED, null, {});
  ck("N night observed", r1.status === "observed", r1.status);
  ck("N badge true", r1.badge === true, r1.badge);
  ck("N badge field only night", !("badge" in (runRead(makeDom(page("", head(`<div class="actions"><button>Follow</button></div>`)))).valueOf() || {})));
  const d2 = makeDom(page("", head(`<div class="actions"><button>Following</button></div>`)));
  ck("N badge false", runRead(d2, EXPECTED, null, {}).badge === false);
}

// ============ O. night plan 相位 → observed（不动作）============
{
  const dom = makeDom(page("", head(`<div class="actions"><button>Following</button></div>`)));
  const r = runRead(dom, EXPECTED, null, {stage: "plan", expires: FUTURE});
  ck("O plan observed", r.status === "observed", r.status);
}

// ============ P. night open 相位 → control_opened + 真实点击 Following ============
{
  const dom = makeDom(page("", head(`<div class="actions"><button id="fb">Following</button></div>`)));
  let clicked = false;
  dom.window.document.getElementById("fb").addEventListener("click", () => { clicked = true; });
  const r = runRead(dom, EXPECTED, null, {stage: "open", expires: FUTURE});
  ck("P open control_opened", r.status === "control_opened", r.status);
  ck("P following clicked", clicked === true);
}

// ============ Q. night confirmation+submit：英文弹层 ============
{
  const inner = `<div>${IDLINE}${COUNTS}<div class="actions"><button>Following</button></div></div>`;
  const d1 = makeDom(page("", profileMain(inner) + SHEET_EN));
  const r1 = runRead(d1, EXPECTED, null, {stage: "confirmation", expires: FUTURE});
  ck("Q confirmation observed", r1.status === "observed", r1.status);
  const d2 = makeDom(page("", profileMain(inner) + SHEET_EN));
  let confirmClicked = false;
  [...d2.window.document.querySelectorAll("button")].forEach(b => {
    if ((b.textContent || "").trim() === "Unfollow")
      b.addEventListener("click", () => { confirmClicked = true; });
  });
  const r2 = runRead(d2, EXPECTED, null, {stage: "submit", expires: FUTURE});
  ck("Q submit confirmed_once", r2.status === "confirmed_once", r2.status);
  ck("Q confirm clicked", confirmClicked === true);
}

// ============ R. night confirmation+submit：中文弹层 ============
{
  const inner = `<div>${IDLINE}${COUNTS}<div class="actions"><button>正在关注</button></div></div>`;
  const d1 = makeDom(page("", profileMain(inner) + SHEET_ZH));
  const r1 = runRead(d1, EXPECTED, null, {stage: "confirmation", expires: FUTURE});
  ck("R zh confirmation observed", r1.status === "observed", r1.status);
  const d2 = makeDom(page("", profileMain(inner) + SHEET_ZH));
  let confirmClicked = false;
  [...d2.window.document.querySelectorAll("button")].forEach(b => {
    if ((b.textContent || "").trim() === "确定")
      b.addEventListener("click", () => { confirmClicked = true; });
  });
  const r2 = runRead(d2, EXPECTED, null, {stage: "submit", expires: FUTURE});
  ck("R zh submit confirmed_once", r2.status === "confirmed_once", r2.status);
  ck("R zh confirm clicked", confirmClicked === true);
}

// ============ S. 菜单兜底：confirmation 相位见菜单→补点导航项 ============
{
  const inner = `<div>${IDLINE}${COUNTS}<div class="actions"><button>Following</button></div></div>`;
  const dom = makeDom(page("", profileMain(inner) + MENU));
  let menuClicked = false;
  [...dom.window.document.querySelectorAll('[role="menuitem"]')].forEach(el => {
    if ((el.textContent || "").includes("Unfollow"))
      el.addEventListener("click", () => { menuClicked = true; });
  });
  const r = runRead(dom, EXPECTED, null, {stage: "confirmation", expires: FUTURE});
  ck("S menu→confirmation_unconfirmed", r.status === "confirmation_unconfirmed", r.status);
  ck("S menu item clicked", menuClicked === true);
  ck("S probe menu_clicked", (r.account_controls || {}).menu_clicked === true);
  ck("S probe menu_items 1", (r.account_controls || {}).menu_items === 1, (r.account_controls || {}).menu_items);
}

// ============ T. 菜单+弹层并存 → 弹层优先，不点菜单 ============
{
  const inner = `<div>${IDLINE}${COUNTS}<div class="actions"><button>Following</button></div></div>`;
  const dom = makeDom(page("", profileMain(inner) + MENU + SHEET_EN));
  let menuClicked = false;
  [...dom.window.document.querySelectorAll('[role="menuitem"]')].forEach(el => {
    if ((el.textContent || "").includes("Unfollow"))
      el.addEventListener("click", () => { menuClicked = true; });
  });
  const r = runRead(dom, EXPECTED, null, {stage: "confirmation", expires: FUTURE});
  ck("T sheet wins observed", r.status === "observed", r.status);
  ck("T menu not clicked", menuClicked === false);
}

// ============ U. 无弹层无菜单 → confirmation_unconfirmed ============
{
  const inner = `<div>${IDLINE}${COUNTS}<div class="actions"><button>Following</button></div></div>`;
  const dom = makeDom(page("", profileMain(inner)));
  const r = runRead(dom, EXPECTED, null, {stage: "confirmation", expires: FUTURE});
  ck("U bare confirmation 存疑", r.status === "confirmation_unconfirmed", r.status);
  ck("U menu_items 0", (r.account_controls || {}).menu_items === 0);
}

// ============ V. submit 相位无弹层 → confirmation_unconfirmed（不补点）============
{
  const inner = `<div>${IDLINE}${COUNTS}<div class="actions"><button>Following</button></div></div>`;
  const dom = makeDom(page("", profileMain(inner) + MENU));
  let menuClicked = false;
  [...dom.window.document.querySelectorAll('[role="menuitem"]')].forEach(el => {
    if ((el.textContent || "").includes("Unfollow"))
      el.addEventListener("click", () => { menuClicked = true; });
  });
  const r = runRead(dom, EXPECTED, null, {stage: "submit", expires: FUTURE});
  ck("V submit no sheet 存疑", r.status === "confirmation_unconfirmed", r.status);
  ck("V submit never clicks menu", menuClicked === false);
  ck("V probe menu_clicked false", (r.account_controls || {}).menu_clicked === false);
}

// ============ W. 菜单项错号 → 不点 ============
{
  const inner = `<div>${IDLINE}${COUNTS}<div class="actions"><button>Following</button></div></div>`;
  const badMenu = `<div role="menu"><div role="menuitem">Unfollow @otheruser</div></div>`;
  const dom = makeDom(page("", profileMain(inner) + badMenu));
  let menuClicked = false;
  [...dom.window.document.querySelectorAll('[role="menuitem"]')].forEach(el => {
    el.addEventListener("click", () => { menuClicked = true; });
  });
  const r = runRead(dom, EXPECTED, null, {stage: "confirmation", expires: FUTURE});
  ck("W wrong-handle menu 不点", menuClicked === false);
  ck("W confirmation_unconfirmed", r.status === "confirmation_unconfirmed", r.status);
}

// ============ X. night open：非 following 态 → relation_changed ============
{
  const dom = makeDom(page("", head(`<div class="actions"><button>Follow</button></div>`)));
  const r = runRead(dom, EXPECTED, null, {stage: "open", expires: FUTURE});
  ck("X not_following abort", r.status === "relation_changed_before_action", r.status);
}

// ============ Y. night badge「Follows you」→ relation_changed ============
{
  const dom = makeDom(page("", profileMain(`<div>${IDLINE}<span class="fb">关注了你</span>${COUNTS}<div class="actions"><button>Following</button></div></div>`)));
  const r = runRead(dom, EXPECTED, null, {stage: "open", expires: FUTURE});
  ck("Y badge abort", r.status === "relation_changed_before_action", r.status);
}

// ============ Z. protected/aria-busy → profile_unconfirmed（night）============
{
  const d1 = makeDom(page("", profileMain(`<div>${IDLINE}${COUNTS}<svg aria-label="Protected account"></svg><div class="actions"><button>Following</button></div></div>`)));
  ck("Z1 protected", runRead(d1, EXPECTED, null, {}).status === "profile_unconfirmed");
  const d2 = makeDom(page("", profileMain(`<div>${IDLINE}${COUNTS}<div class="actions"><button>Following</button></div></div>`, `<div aria-busy="true">loading</div>`)));
  ck("Z2 aria-busy", runRead(d2, EXPECTED, null, {}).status === "profile_unconfirmed");
}

// ============ AA. uid rest_id 守卫 ============
{
  const ok = page("", head(`<div class="actions"><button>Follow</button></div>`))
    + `<script type="application/json">{"screen_name":"${TARGET}","rest_id":"${UID}"}</script>`;
  const d1 = makeDom(ok);
  const r1 = runRead(d1);
  ck("AA uid match observed", r1.status === "observed" && r1.uid === UID, r1.status);
  ck("AA uid_extracted probe", (r1.account_controls || {}).uid_extracted === true);
  const bad = page("", head(`<div class="actions"><button>Follow</button></div>`))
    + `<script type="application/json">{"screen_name":"${TARGET}","rest_id":"99999"}</script>`;
  const d2 = makeDom(bad);
  const r2 = runRead(d2);
  ck("AA uid mismatch wrong_uid", r2.status === "wrong_uid", r2.status);
}

// ============ AB. dispatch 关注点击 ============
{
  const dispatch = {issued_at: PAST, evidence_valid_until: FUTURE};
  const d1 = makeDom(page("", head(`<div class="actions"><button id="fb">Follow</button></div>`)));
  let clicked = false;
  d1.window.document.getElementById("fb").addEventListener("click", () => { clicked = true; });
  const r1 = runRead(d1, EXPECTED, dispatch);
  ck("AB dispatch clicked_once", r1.status === "follow_clicked_once", r1.status);
  ck("AB follow clicked", clicked === true);
  ck("AB clicked_at", typeof r1.clicked_at === "string");
  const d2 = makeDom(page("", head(`<div class="actions"><button>Following</button></div>`)));
  ck("AB following→reconciliation", runRead(d2, EXPECTED, dispatch).status === "reconciliation_only");
  const d3 = makeDom(page("", head(`<div class="actions"><button>Follow</button></div>`)));
  ck("AB expired→reconciliation",
    runRead(d3, EXPECTED, {issued_at: PAST, evidence_valid_until: PAST}).status === "reconciliation_only");
}

// ============ AC. identity uncertain（仅 nav 单锚）→ account_unconfirmed ============
{
  const html = `${NAV}${profileMain(`<div>${IDLINE}${COUNTS}<div class="actions"><button>Follow</button></div></div>`)}`;
  const dom = makeDom(html);
  const r = runRead(dom);
  ck("AC single-evidence 存疑", r.status === "account_unconfirmed", r.status);
  ck("AC hits===1", (r.account_controls || {}).identity_hits === 1, (r.account_controls || {}).identity_hits);
}

// ============ AD. loading 态 ============
{
  const dom = makeDom(page("", head(`<div class="actions"><button>Follow</button></div>`)));
  Object.defineProperty(dom.window.document, "readyState", {value: "loading", configurable: true});
  ck("AD loading", runRead(dom).status === "loading");
}

console.log(`relationship-anchor-check: ${pass} passed, ${failn} failed`);
process.exit(failn ? 1 : 0);
