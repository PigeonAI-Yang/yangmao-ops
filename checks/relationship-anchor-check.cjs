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
// 页内函数体止于 SW 侧 helper 段（const/async 声明不能进 "(...)" eval 包裹）。
const bPage = src.indexOf("// ===== 12-21 身份通道修复");
const bSw = src.indexOf("async function relationFollowCommand(");
if (a < 0 || bPage < 0 || bSw < 0) { console.error("relationFollowRead extraction failed"); process.exit(1); }
const FN_SRC = src.slice(a, bPage).trim();
// SW 侧段：relationFollowRead + identity helpers + relationFollowReadAuto，
// 整体进 vm 沙箱（同一脚本作用域，const 跨函数可见）。
const SW_SEG = src.slice(a, bSw);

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
function runRead(dom, expected, dispatch, night, capture, identitySrc, identityProof) {
  const fn = dom.window.eval("(" + FN_SRC + ")");
  return fn(expected || EXPECTED, dispatch || null, night || null,
    capture === undefined ? true : capture, identitySrc === undefined ? MOD.source : identitySrc,
    identityProof === undefined ? null : identityProof);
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

// ============ H2. action_probe：分类失败时回传 actionSel 描述符 ============
{
  const dom = makeDom(page("", head(`<div class="actions">
    <button aria-label="More actions" disabled>菜单</button>
    <button aria-label="Not a relationship control" aria-disabled="true">Manage</button>
    <button hidden aria-label="Hidden action">Follow</button>
  </div>`)));
  const r = runRead(dom);
  const probe = r.account_controls && r.account_controls.action_probe;
  ck("H2 action_probe failure status", r.status === "uid_unconfirmed", r.status);
  ck("H2 action_probe array", Array.isArray(probe));
  ck("H2 action_probe <=12", Array.isArray(probe) && probe.length <= 12, probe && probe.length);
  const keys = ["tag", "role", "text_inner", "aria", "textContent_head", "rect_count",
    "visible_pass", "disabled", "aria_disabled"];
  ck("H2 action_probe nine fields", Array.isArray(probe) && probe.every(d =>
    Object.keys(d).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(d, k))));
  ck("H2 action_probe types", Array.isArray(probe) && probe.every(d =>
    typeof d.tag === "string" && typeof d.role === "string" && typeof d.text_inner === "string" &&
    typeof d.aria === "string" && typeof d.textContent_head === "string" && typeof d.rect_count === "number" &&
    typeof d.visible_pass === "boolean" && typeof d.disabled === "boolean" && typeof d.aria_disabled === "boolean"));
  ck("H2 action_probe captures disabled", Array.isArray(probe) && probe.some(d => d.disabled === true));
  ck("H2 action_probe captures hidden", Array.isArray(probe) && probe.some(d => d.visible_pass === false));
}

// ============ H3. follow_button_scan：头区外的 Follow 控件也入证 ============
{
  const dom = makeDom(page("", profileMain(`<div>${IDLINE}${COUNTS}</div>`,
    `<button aria-label="Follow @otheruser">Follow @otheruser</button>`)));
  const r = runRead(dom);
  const scan = r.account_controls && r.account_controls.follow_button_scan;
  ck("H3 follow_button_scan failure status", r.status === "uid_unconfirmed", r.status);
  ck("H3 follow_button_scan array", Array.isArray(scan));
  ck("H3 follow_button_scan captures outside button", Array.isArray(scan) &&
    scan.some(d => d.aria.includes("Follow") && d.in_headerbox === false && d.path_depth === -1),
    JSON.stringify(scan));
}

// ============ H4. pageScope action：头区外真按钮也可观察 ============
{
  const html = `${NAV}${VIEWER}${profileMain(`<div>${IDLINE}${COUNTS}</div>`,
    `<button aria-label="Follow @${TARGET}">Follow</button>`)}`;
  const r = runRead(makeDom(html));
  ck("H4 outside action observed", r.status === "observed", r.status);
  ck("H4 outside not_following", r.viewer_relationship === "not_following", r.viewer_relationship);
}

// ============ H5. 响应式同 aria 双份折叠为一个逻辑动作 ============
{
  const dom = makeDom(page("", head(`<div class="actions">
    <button aria-label="Following">Following</button>
    <button aria-label="Following"></button>
  </div>`)));
  const r = runRead(dom);
  ck("H5 responsive twin observed", r.status === "observed", r.status);
  ck("H5 twin following", r.viewer_relationship === "following", r.viewer_relationship);
  ck("H5 twin action candidate folded", (r.account_controls || {}).action_candidates.length === 1,
    JSON.stringify((r.account_controls || {}).action_candidates));
}

// ============ H6. 推荐位错号 Follow @other 不入选 ============
{
  const html = `${NAV}${VIEWER}${profileMain(`<div>${IDLINE}${COUNTS}
    <div class="actions"><button>Follow</button></div></div>`,
    `<section aria-label="Recommended"><button>Follow @otheruser</button></section>`)}`;
  const r = runRead(makeDom(html));
  ck("H6 recommendation wrong handle ignored", r.status === "observed", r.status);
  ck("H6 real header action retained", r.viewer_relationship === "not_following", r.viewer_relationship);
}

// ============ H7. 推文卡同 handle + 真按钮并存 → 安全闸继续拒绝 ============
{
  const html = `${NAV}${VIEWER}${profileMain(`<div>${IDLINE}${COUNTS}
    <div class="actions"><button id="real-follow">Follow</button></div></div>`,
    `<article><button>Follow @${TARGET}</button></article>`)}`;
  const dom = makeDom(html);
  let clicked = false;
  dom.window.document.getElementById("real-follow").addEventListener("click", () => { clicked = true; });
  const r = runRead(dom, EXPECTED, {issued_at: PAST, evidence_valid_until: FUTURE});
  ck("H7 feed twin remains uid_unconfirmed", r.status === "uid_unconfirmed", r.status);
  ck("H7 feed twin does not click", clicked === false, clicked);
  ck("H7 feed twin candidates remain two", (r.account_controls || {}).action_candidates.length === 2,
    JSON.stringify((r.account_controls || {}).action_candidates));
}

// ============ H8. headerBox 内旧形态 Follow 回归 ============
{
  const dom = makeDom(page("", head(`<div class="actions"><button>Follow</button></div>`)));
  const r = runRead(dom);
  ck("H8 header action observed", r.status === "observed", r.status);
  ck("H8 header action not_following", r.viewer_relationship === "not_following", r.viewer_relationship);
}

// ============ H9. recommendation aria-label filtered ============
{
  const dom = makeDom(page("", profileMain("<div>"+IDLINE+COUNTS+"<div class=\"actions\"><button>Follow</button></div></div>",
    "<section aria-label=\"Recommended\"><button>关注</button></section>")));
  const recBtn = dom.window.document.querySelector("section[aria-label=\"Recommended\"] button");
  recBtn.setAttribute("aria-label","关注 @otheruser");
  const r = runRead(dom);
  ck("H9 recommendation aria-label filtered", r.status === "observed", r.status);
  ck("H9 candidates length 1", (r.account_controls || {}).action_candidates.length === 1,
    JSON.stringify((r.account_controls || {}).action_candidates));
  ck("H9 candidate is real button", (r.account_controls || {}).action_candidates[0] === "not_following:Follow:bare",
    JSON.stringify((r.account_controls || {}).action_candidates));
}

// ============ H10. real button aria ============
{
  const dom = makeDom(page("", head("<div class=\"actions\"><button>正在关注</button></div>")));
  const btn = dom.window.document.querySelector(".actions button");
  btn.setAttribute("aria-label","正在关注 @"+TARGET);
  const r = runRead(dom);
  ck("H10 real button with aria observed", r.status === "observed", r.status);
  ck("H10 viewer_relationship following", r.viewer_relationship === "following", r.viewer_relationship);
  ck("H10 candidate is following", (r.account_controls || {}).action_candidates[0] === "following:正在关注 @targetuser",
    JSON.stringify((r.account_controls || {}).action_candidates));
}

// ============ H11. mixed page ============
{
  const dom = makeDom(page("", profileMain("<div>"+IDLINE+COUNTS+"<div class=\"actions\"><button>正在关注</button></div></div>",
    "<section aria-label=\"Recommended\"><button>关注</button></section>")));
  const recBtn = dom.window.document.querySelector("section[aria-label=\"Recommended\"] button");
  recBtn.setAttribute("aria-label","关注 @otheruser");
  const r = runRead(dom);
  ck("H11 mixed page observed", r.status === "observed", r.status);
  ck("H11 candidates length 1", (r.account_controls || {}).action_candidates.length === 1,
    JSON.stringify((r.account_controls || {}).action_candidates));
  ck("H11 candidate is real", (r.account_controls || {}).action_candidates[0] === "following:正在关注:bare",
    JSON.stringify((r.account_controls || {}).action_candidates));
}

// ============ H12. 响应式多个资料头副本 + 唯一动作 → 仍可观察 ============
{
  const html = `${NAV}${VIEWER}<main>
    <div class="hdr-a"><div class="idline"><span>@${TARGET}</span></div>${COUNTS}</div>
    <div class="hdr-b"><div class="idline"><span>@${TARGET}</span></div>${COUNTS}</div>
    <div class="hdr-c"><div class="idline"><span>@${TARGET}</span></div>${COUNTS}
      <div class="actions"><button>正在关注</button></div></div>
    <article>post body</article></main>`;
  const r = runRead(makeDom(html));
  ck("H12 multi-header status observed", r.status === "observed", r.status);
  ck("H12 multi-header following", r.viewer_relationship === "following", r.viewer_relationship);
  ck("H12 multi-header census=3", (r.account_controls || {}).header_boxes === 3,
    (r.account_controls || {}).header_boxes);
  ck("H12 multi-header unique candidate", (r.account_controls || {}).action_candidates.length === 1,
    JSON.stringify((r.account_controls || {}).action_candidates));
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

// 观察弹层时只读，菜单导航是单独的一次操作。
{
  const inner = `<div>${IDLINE}${COUNTS}<div class="actions"><button>Following</button></div></div>`;
  const dom = makeDom(page("", profileMain(inner) + MENU));
  let menuClicks = 0;
  [...dom.window.document.querySelectorAll('[role="menuitem"]')].forEach(el => {
    if ((el.textContent || "").includes("Unfollow"))
      el.addEventListener("click", () => { menuClicks++; });
  });
  for (let n=0;n<2;n++) {
    const read=runRead(dom, EXPECTED, null, {stage:"confirmation",expires:FUTURE});
    ck("S menu observation never clicks",read.status==="menu_available"&&menuClicks===0,menuClicks);
  }
  const r = runRead(dom, EXPECTED, null, {stage: "menu", expires: FUTURE});
  ck("S menu item clicked once", r.status==="menu_opened"&&menuClicks===1, menuClicks);
  ck("S probe menu_clicked", (r.account_controls || {}).menu_clicked === true);
  ck("S probe menu_items 1", (r.account_controls || {}).menu_items === 1, (r.account_controls || {}).menu_items);
}

for(const [name,menu,extra,expires] of [
  ["anonymous",MENU.replace("Unfollow @"+TARGET,"Unfollow"),"",FUTURE],
  ["expired",MENU,"",PAST],
  ["badge",MENU,"<span>Follows you</span>",FUTURE],
  ["protected",MENU,'<svg aria-label="Protected"></svg>',FUTURE],
  ["uid",MENU,'<script type="application/json">{"screen_name":"targetuser","rest_id":"7890"}</script>',FUTURE],
  ["other dialog",MENU+'<div role="dialog">Another action</div>',"",FUTURE]
]){
  const dom=makeDom(page("",head(extra+"<button>Following</button>")+menu));
  let clicked=0;
  dom.window.document.addEventListener("click",()=>clicked++);
  for(const stage of ["confirmation","menu"])runRead(dom,EXPECTED,null,{stage,expires});
  ck("S never opens menu: "+name,clicked===0,clicked);
}

for(const [name,sheet] of [
  ["different target", SHEET_EN.replace("Unfollow @"+TARGET+"?", "Unfollow @other? @"+TARGET)],
  ["hidden", SHEET_EN.replace('<button>Unfollow','<button aria-hidden="true">Unfollow')],
  ["negative",SHEET_EN.replace("<button>Unfollow","<button>Don't unfollow")],
  ["wrong aria",SHEET_EN.replace("<button>Unfollow",'<button aria-label="Unfollow @other">Unfollow')]
]){
  const dom=makeDom(page("",head("<button>Following</button>")+sheet));
  let clicks=0;
  dom.window.document.addEventListener("click",()=>clicks++);
  runRead(dom,EXPECTED,null,{stage:"submit",expires:FUTURE});
  ck("S reject confirmation: "+name,clicks===0,clicks);
}

for(const [name,html] of [
  ["feed",'<article><button>Follow</button></article>'],
  ["bare recommendation",'<section><button>Follow</button></section>']
]){
  const dom=makeDom(NAV+VIEWER+profileMain("<div>"+IDLINE+COUNTS+"</div>",html));
  let clicks=0;
  dom.window.document.addEventListener("click",()=>clicks++);
  const r=runRead(dom,EXPECTED,{issued_at:PAST,evidence_valid_until:FUTURE});
  ck("S reject unrelated follow: "+name,r.status==="uid_unconfirmed"&&clicks===0,r.status);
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

// ============ AE. 12-21 身份通道矩阵（eval CSP 拒的生产实证修复）============
// 通道优先级：identityProof（SW func 直引）> identitySrc（页内 eval）。
// eval 死时必须显式记账 identity_eval_error，不静默；func proof 照常判定。
{
  // AE1 eval 正常 → channel=eval、eval_error=null
  const dom = makeDom(page("", head(`<div class="actions"><button>Follow</button></div>`)));
  const r = runRead(dom);
  const ac = r.account_controls || {};
  ck("AE1 observed", r.status === "observed", r.status);
  ck("AE1 channel eval", ac.identity_channel === "eval", ac.identity_channel);
  ck("AE1 eval_error null", ac.identity_eval_error === null, ac.identity_eval_error);
  ck("AE1 identity_src true", ac.identity_src === true);
}
{
  // AE2 eval 被 CSP 拒 → 显式降级记账（不静默），绝不放行点击
  const dom = makeDom(page("", head(`<div class="actions"><button>Follow</button></div>`)));
  const fn = dom.window.eval("(" + FN_SRC + ")");
  Object.defineProperty(dom.window, "eval", {value: () => {
    throw new Error("Refused to evaluate a string as JavaScript because 'unsafe-eval' is not an allowed source of script");
  }, configurable: true});
  const r = fn(EXPECTED, null, null, true, MOD.source, null);
  const ac = r.account_controls || {};
  ck("AE2 eval死 account_unconfirmed", r.status === "account_unconfirmed", r.status);
  ck("AE2 identity_src false", ac.identity_src === false);
  ck("AE2 channel null", ac.identity_channel === null, ac.identity_channel);
  ck("AE2 eval_error 非空", typeof ac.identity_eval_error === "string" && ac.identity_eval_error.length > 0,
    ac.identity_eval_error);
  ck("AE2 eval_error 含 CSP 字样", /unsafe-eval|Refused/i.test(ac.identity_eval_error || ""), ac.identity_eval_error);
  ck("AE2 不点击", !r.clicked_at);
}
{
  // AE3 生产形态：eval 死 + func proof 直引 → observed（scripting_func 通道）
  const dom = makeDom(page("", head(`<div class="actions"><button>Follow</button></div>`)));
  dom.window.eval(ipSrc);
  const proof = dom.window.YangmaoIdentityProof.inPage(ACCOUNT, `https://x.com/${TARGET}`);
  ck("AE3 proof confirmed", proof && proof.verdict === "confirmed", proof && proof.verdict);
  const fn = dom.window.eval("(" + FN_SRC + ")");
  Object.defineProperty(dom.window, "eval", {value: () => {
    throw new Error("Refused to evaluate a string as JavaScript");
  }, configurable: true});
  const r = fn(EXPECTED, null, null, true, MOD.source, proof);
  const ac = r.account_controls || {};
  ck("AE3 func proof observed", r.status === "observed", r.status);
  ck("AE3 channel scripting_func", ac.identity_channel === "scripting_func", ac.identity_channel);
  ck("AE3 eval_error 仍记账", typeof ac.identity_eval_error === "string", ac.identity_eval_error);
  ck("AE3 verdict confirmed", ac.identity_verdict === "confirmed", ac.identity_verdict);
}
{
  // AE4 func proof 判 wrong → wrong_account（func 通道不放宽矛盾判定）
  const html = `${NAV_WRONG}${VIEWER_WRONG}${profileMain(`<div>${IDLINE}${COUNTS}<div class="actions"><button>Follow</button></div></div>`)}`;
  const dom = makeDom(html);
  dom.window.eval(ipSrc);
  const proof = dom.window.YangmaoIdentityProof.inPage(ACCOUNT, `https://x.com/${TARGET}`);
  ck("AE4 proof wrong", proof && proof.verdict === "wrong", proof && proof.verdict);
  const r = runRead(dom, EXPECTED, null, null, true, MOD.source, proof);
  ck("AE4 wrong_account", r.status === "wrong_account", r.status);
  ck("AE4 channel scripting_func", (r.account_controls || {}).identity_channel === "scripting_func");
}
{
  // AE5 func proof 存疑（单锚 hits=1）→ account_unconfirmed，不盲信
  const html = `${NAV}${profileMain(`<div>${IDLINE}${COUNTS}<div class="actions"><button>Follow</button></div></div>`)}`;
  const dom = makeDom(html);
  dom.window.eval(ipSrc);
  const proof = dom.window.YangmaoIdentityProof.inPage(ACCOUNT, `https://x.com/${TARGET}`);
  const r = runRead(dom, EXPECTED, null, null, true, MOD.source, proof);
  const ac = r.account_controls || {};
  ck("AE5 单锚 proof 存疑", r.status === "account_unconfirmed", r.status);
  ck("AE5 hits===1", ac.identity_hits === 1, ac.identity_hits);
  ck("AE5 channel scripting_func", ac.identity_channel === "scripting_func", ac.identity_channel);
}

// ============ AF. SW 侧 relationFollowReadAuto（惰性取证+缓存+钉 documentId）============
// chrome.scripting 桩：func=inPage → 页内 inPage 直取（等价 CDP func 注入，
// 不经页内 eval）；func=relationFollowRead → 页内真身执行（window.eval 已按
// 场景封死时内部 (0,eval) 走 CSP 拒绝路径，与生产同形）。
function makeSwWorld({blockEval, html}) {
  const dom = makeDom(html || page("", head(`<div class="actions"><button>Follow</button></div>`)));
  const w = dom.window;
  w.eval(ipSrc);
  w.eval(FN_SRC);
  if (blockEval) {
    Object.defineProperty(w, "eval", {value: () => {
      throw new Error("Refused to evaluate a string as JavaScript because 'unsafe-eval' is not an allowed source of script");
    }, configurable: true});
  }
  const calls = [];
  const chrome = {scripting: {executeScript: async ({target, func, args}) => {
    calls.push(func && func.name);
    const documentId = target.documentIds ? target.documentIds[0] : "doc-1";
    if (func === w.YangmaoIdentityProof.inPage || (func && func.name === "identityProofInPage")) {
      return [{frameId: 0, documentId, result: w.YangmaoIdentityProof.inPage(args[0], args[1], args[2])}];
    }
    if (func && func.name === "relationFollowRead") {
      return [{frameId: 0, documentId, result: w.relationFollowRead(...args)}];
    }
    return [{frameId: 0, documentId, result: null}];
  }}};
  const sandbox = {chrome, console, Date, Map, Set, JSON, Math, Number, Boolean, String,
    Array, Object, RegExp, Promise, Error, TypeError, YangmaoIdentityProof: w.YangmaoIdentityProof};
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SW_SEG, sandbox);
  return {sandbox, w, calls};
}

(async () => {
  // AF1 eval 死的生产形态：首读 unconfirmed → 惰性取证 → 重读 observed → 缓存后 1 跳
  {
    const {sandbox, calls} = makeSwWorld({blockEval: true});
    const tabId = 501, url = `https://x.com/${TARGET}`;
    const target = {tabId, documentIds: ["doc-1"]};
    const r1 = await sandbox.relationFollowReadAuto(tabId, target, [EXPECTED, null, null, true], url);
    ck("AF1 首读后 observed", r1.result && r1.result.status === "observed", r1.result && r1.result.status);
    ck("AF1 channel scripting_func",
      r1.entry && r1.entry.result && r1.entry.result.account_controls
        && r1.entry.result.account_controls.identity_channel === "scripting_func",
      r1.entry && r1.entry.result && r1.entry.result.account_controls
        && r1.entry.result.account_controls.identity_channel);
    ck("AF1 首轮 3 跳（读+取证+重读）", calls.length === 3, calls.length);
    calls.length = 0;
    const r2 = await sandbox.relationFollowReadAuto(tabId, target, [EXPECTED, null, null, true], url);
    ck("AF2 缓存后 observed", r2.result && r2.result.status === "observed", r2.result && r2.result.status);
    ck("AF2 缓存后 1 跳", calls.length === 1, calls.length);
  }
  // AF3 eval 活：eval 通道直接过，不取证不重读（1 跳）
  {
    const {sandbox, calls} = makeSwWorld({blockEval: false});
    const r = await sandbox.relationFollowReadAuto(501, {tabId: 501, documentIds: ["doc-1"]},
      [EXPECTED, null, null, true], `https://x.com/${TARGET}`);
    ck("AF3 eval活 observed", r.result && r.result.status === "observed", r.result && r.result.status);
    ck("AF3 channel eval",
      r.entry && r.entry.result && r.entry.result.account_controls
        && r.entry.result.account_controls.identity_channel === "eval",
      r.entry && r.entry.result && r.entry.result.account_controls
        && r.entry.result.account_controls.identity_channel);
    ck("AF3 1 跳零取证", calls.length === 1, calls.length);
  }
  // AF4 非身份失败不取证（wrong_page → 1 跳）
  {
    const {sandbox, calls} = makeSwWorld({blockEval: true});
    const badExpected = Object.assign({}, EXPECTED, {target: "otherhandle"});
    const r = await sandbox.relationFollowReadAuto(501, {tabId: 501, frameIds: [0]},
      [badExpected, null, null, true], `https://x.com/${TARGET}`);
    ck("AF4 wrong_page 不取证", r.result && r.result.status === "wrong_page" && calls.length === 1,
      (r.result && r.result.status) + "/" + calls.length);
  }
  // AF5 frameIds 首读（无 docId 钉住）→ unconfirmed → 取证钉 documentId → observed
  {
    const {sandbox, calls} = makeSwWorld({blockEval: true});
    const r = await sandbox.relationFollowReadAuto(501, {tabId: 501, frameIds: [0]},
      [EXPECTED, null, null, true], `https://x.com/${TARGET}`);
    ck("AF5 frameIds 首读 observed", r.result && r.result.status === "observed", r.result && r.result.status);
    ck("AF5 3 跳", calls.length === 3, calls.length);
    ck("AF5 documentId doc-1", r.entry && r.entry.documentId === "doc-1", r.entry && r.entry.documentId);
  }
  // AF6 eval 死 + proof wrong → wrong_account（func 通道矛盾判定不放宽）
  {
    const html = `${NAV_WRONG}${VIEWER_WRONG}${profileMain(`<div>${IDLINE}${COUNTS}<div class="actions"><button>Follow</button></div></div>`)}`;
    const {sandbox, calls} = makeSwWorld({blockEval: true, html});
    const r = await sandbox.relationFollowReadAuto(501, {tabId: 501, documentIds: ["doc-1"]},
      [EXPECTED, null, null, true], `https://x.com/${TARGET}`);
    ck("AF6 wrong_account", r.result && r.result.status === "wrong_account", r.result && r.result.status);
    ck("AF6 3 跳", calls.length === 3, calls.length);
  }
  // AF7 profile_unconfirmed 不浪费 func 往返（proof 已供证时 func 重取同 DOM 同判）
  {
    const html = page("", head(`<div class="actions"><button>Follow</button></div>`) + SHEET_EN);
    const {sandbox, calls} = makeSwWorld({blockEval: false, html});
    const r = await sandbox.relationFollowReadAuto(501, {tabId: 501, documentIds: ["doc-1"]},
      [EXPECTED, null, null, true], `https://x.com/${TARGET}`);
    ck("AF7 弹层在场 profile_unconfirmed", r.result && r.result.status === "profile_unconfirmed",
      r.result && r.result.status);
    ck("AF7 1 跳不取证", calls.length === 1, calls.length);
  }
  // AF8 Issue #220 回归：eval 死 + 取关确认弹层把背景壳设为 aria-hidden="true"，
  // stage="submit" 绕过缓存做活体复核时必须仍能识别背景身份并点击确认按钮
  {
    const html = `<div aria-hidden="true">${NAV}${VIEWER}${profileMain(`<div>${IDLINE}${COUNTS}<div class="actions"><button aria-label="Following @${TARGET}">Following</button></div></div>`)}</div>${SHEET_EN}`;
    const {sandbox, w, calls} = makeSwWorld({blockEval: true, html});
    let clicked = 0;
    const confirmBtn = [...w.document.querySelectorAll('[role="dialog"] button')].find(b => /unfollow/i.test(b.innerText));
    confirmBtn.click = () => { clicked++; };
    const night = {stage: "submit", expires: new Date(Date.now() + 60000).toISOString()};
    const r = await sandbox.relationFollowReadAuto(501, {tabId: 501, documentIds: ["doc-1"]},
      [EXPECTED, null, night, true], `https://x.com/${TARGET}`);
    ck("AF8 modal-behind submit confirmed_once", r.result && r.result.status === "confirmed_once",
      r.result && r.result.status);
    ck("AF8 confirm button clicked once", clicked === 1, clicked);
    ck("AF8 活体取证 3 跳", calls.length === 3, calls.length);
  }
  // AF9 Issue #220 安全不变量：背景 inert 且账号被切换为错号时，stage="submit" 仍判 wrong_account 且绝不点击
  {
    const html = `<div inert>${NAV_WRONG}${VIEWER_WRONG}${profileMain(`<div>${IDLINE}${COUNTS}<div class="actions"><button aria-label="Following @${TARGET}">Following</button></div></div>`)}</div>${SHEET_EN}`;
    const {sandbox, w} = makeSwWorld({blockEval: true, html});
    let clicked = 0;
    const confirmBtn = [...w.document.querySelectorAll('[role="dialog"] button')].find(b => /unfollow/i.test(b.innerText));
    confirmBtn.click = () => { clicked++; };
    const night = {stage: "submit", expires: new Date(Date.now() + 60000).toISOString()};
    const r = await sandbox.relationFollowReadAuto(501, {tabId: 501, documentIds: ["doc-1"]},
      [EXPECTED, null, night, true], `https://x.com/${TARGET}`);
    ck("AF9 modal-behind wrong_account", r.result && r.result.status === "wrong_account",
      r.result && r.result.status);
    ck("AF9 错号绝不点击", clicked === 0, clicked);
  }
  // AF10 Issue #220 弹层内含目标 @handle 链接时，不污染账号行矛盾判定
  {
    const sheetWithLink = `<div role="dialog"><h2>Unfollow <a href="/${TARGET}">@${TARGET}</a>?</h2><button>Unfollow</button><button>Cancel</button></div>`;
    const html = `<div aria-hidden="true">${NAV}${VIEWER}${profileMain(`<div>${IDLINE}${COUNTS}<div class="actions"><button aria-label="Following @${TARGET}">Following</button></div></div>`)}</div>${sheetWithLink}`;
    const {sandbox, w} = makeSwWorld({blockEval: true, html});
    let clicked = 0;
    const confirmBtn = [...w.document.querySelectorAll('[role="dialog"] button')].find(b => /unfollow/i.test(b.innerText));
    confirmBtn.click = () => { clicked++; };
    const night = {stage: "submit", expires: new Date(Date.now() + 60000).toISOString()};
    const r = await sandbox.relationFollowReadAuto(501, {tabId: 501, documentIds: ["doc-1"]},
      [EXPECTED, null, night, true], `https://x.com/${TARGET}`);
    ck("AF10 弹层含目标链接不误判错号", r.result && r.result.status === "confirmed_once",
      r.result && r.result.status);
    ck("AF10 confirm button clicked once", clicked === 1, clicked);
  }

  console.log(`relationship-anchor-check: ${pass} passed, ${failn} failed`);
  process.exit(failn ? 1 : 0);
})().catch(e => { console.error("harness crashed:", e); process.exit(1); });
