// growth-visible testid-free 重建 harness（12-20 X 改版回归门）。
// 覆盖：①新 markup 四 mode ②legacy testid 并联 ③降级形态（身份单证据/
// 控件缺席/time 缺失走 snowflake）④矛盾形态（错号判 wrong 优先）
// ⑤hydration 死亡取证字段（census+identity 现场）⑥visibility 超时退化
// （10 分钟 hidden 判技术死+证据字段齐全，vm 沙箱+假时钟行为级）。
const fs = require("fs");
const vm = require("vm");
const path = require("path");
const {JSDOM} = require(path.join(__dirname, "harness-env", "node_modules", "jsdom"));

const REPO = path.join(__dirname, "..");
const GV_SRC = fs.readFileSync(path.join(REPO, "browser-extension", "growth-visible.js"), "utf8");
const GC_SRC = fs.readFileSync(path.join(REPO, "browser-extension", "growth-chrome.js"), "utf8");
const XT_SRC = fs.readFileSync(path.join(REPO, "browser-extension", "x-list-transport.js"), "utf8");
const IP_SRC = fs.readFileSync(path.join(REPO, "browser-extension", "identity-proof.js"), "utf8");

const ipSandbox = {globalThis: {}};
ipSandbox.globalThis = ipSandbox;
vm.createContext(ipSandbox);
vm.runInContext(IP_SRC, ipSandbox);
const MOD = ipSandbox.YangmaoIdentityProof;
if (!MOD?.source || !MOD?.forensicsSource) { console.error("identity-proof module extraction failed"); process.exit(1); }

let pass = 0, failn = 0;
function ck(name, cond, extra) {
  if (cond) pass++;
  else { failn++; console.log("FAIL", name, extra === undefined ? "" : JSON.stringify(extra).slice(0, 300)); }
}

function makeDom(html, url) {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`,
    {url: url || "https://x.com/home", pretendToBeVisual: true, runScripts: "outside-only"});
  const w = dom.window;
  Object.defineProperty(w.document, "readyState", {get: () => "complete", configurable: true});
  Object.defineProperty(w.HTMLElement.prototype, "innerText",
    {get() { return this.textContent; }, configurable: true});
  w.Element.prototype.getClientRects = function () { return [{x: 0, y: 0, width: 10, height: 10}]; };
  w.Element.prototype.getBoundingClientRect = function () {
    return {x: 0, y: 0, top: 10, bottom: 110, left: 0, right: 100, width: 100, height: 100};
  };
  return dom;
}
async function runVisible(dom, expected, identitySrc, proof) {
  const fn = dom.window.eval("(" + GV_SRC + ")");
  const raw = await fn(expected, identitySrc === undefined ? MOD.source : identitySrc, proof);
  return JSON.parse(raw);
}

// —— 共享 fixture（形态提炼自 job44/46 实据：article+header 单 div+
// div[lang] 正文+div[role=group] aria 互动数+div[role=link] 引用卡，
// time 元素可拆光，canonical /status/ 链接是锚）。
const NAV = `<nav role="navigation" aria-label="Primary">
  <a href="/home">Home</a><a href="/explore">Explore</a><a href="/notifications">Notifications</a>
  <a href="/messages">Messages</a><a href="/i/bookmarks">Bookmarks</a><a href="/jobs">Jobs</a>
  <a href="/i/communities">Communities</a><a href="/settings">Settings</a><a href="/more">More</a>
  <a href="/ymtuanlive">Profile</a><a href="/compose/post">Post</a></nav>`;
const CHIP = `<header><a href="/ymtuanlive">羊毛团 | Dibo @ymtuanlive</a><a href="/compose/post">发帖</a></header>`;
const TWEET_NEW = (author, id, body, extra="") => `
  <article role="none"><div>
    <div><a href="/${author}"><span>${author} name</span></a><a href="/${author}"><span>@${author}</span></a>
      <a href="/${author}/status/${id}"><span>2h</span></a></div>
    <div lang="en">${body}</div>
    <div role="group" aria-label="26 replies, 155 reposts"></div>${extra}
  </div></article>`;
const HOME_NEW = `${NAV}${CHIP}<main role="main">
  <div role="tablist"><div role="tab" aria-selected="true">For you</div>
  <div role="tab" aria-selected="false">Following</div></div>
  ${TWEET_NEW("author1","1901234567890123456","First post body text.")}
  ${TWEET_NEW("author2","1901234567890123457","Second post body text.")}
</main>`;
const HOME_LEGACY = `
<header><nav role="navigation">
  <a href="/home">Home</a><a href="/ymtuanlive" data-testid="AppTabBar_Profile_Link">Profile</a></nav>
  <button data-testid="SideNav_AccountSwitcher_Button" aria-label="Dibo @ymtuanlive">
    <div data-testid="UserAvatar-Container-ymtuanlive"><img alt="" src="https://pbs.twimg.com/profile_images/1/x.jpg"></div>
    <div>Dibo</div><div>@ymtuanlive</div></button></header>
<main data-testid="primaryColumn">
  <div role="tablist"><div role="tab" aria-selected="true">For you</div></div>
  ${TWEET_NEW("author1","1901234567890123456","First post body text.")}
</main>`;
const PROFILE_NEW = `${NAV}${CHIP}<main role="main">
  <div id="ph">
    <div>Test User <span>@ymtuanlive</span></div>
    <a href="/ymtuanlive">avatar</a>
    <a href="/ymtuanlive/following">123 Following</a>
    <a href="/ymtuanlive/followers">456 Followers</a>
    <button>Follow</button><span>Follows you</span>
  </div>
  <div id="tl">
    ${TWEET_NEW("ymtuanlive","1901234567890123456","My own post body.")}
    ${TWEET_NEW("otherguy","1901234567890123458","Nice work!")}
  </div>
</main>
<script type="application/json">{"screen_name":"ymtuanlive","rest_id":"1901234567890123456","name":"Test User"}</script>`;
const THREAD_NEW = `${NAV}${CHIP}<main role="main">
  <article role="none"><div>
    <div><a href="/author1"><span>author1 name</span></a><a href="/author1"><span>@author1</span></a>
      <a href="/author1/status/1901234567890123456"><span>2h</span></a></div>
    <div lang="en">Root post body text.</div>
    <div role="group" aria-label="5 replies, 2 reposts"></div>
    <div role="tab" aria-selected="true">Latest</div>
  </div></article>
  ${TWEET_NEW("author2","1901234567890123457","Nice post reply body.")}
</main>`;

// 12-22 新版资料页：@handle 同时出现在 handle 行 / bio / 关注按钮 aria-label 三处
// （roy_gtt 实证 handleCells=3），headerBox（双 counts 链收敛）仍唯一。
const PROFILE_NEW_MULTICELL = `${NAV}${CHIP}<main role="main">
  <div id="ph">
    <div>Test User <span>@ymtuanlive</span></div>
    <a href="/ymtuanlive">avatar</a>
    <div>bio text mentioning @ymtuanlive here</div>
    <a href="/ymtuanlive/following">123 Following</a>
    <a href="/ymtuanlive/followers">456 Followers</a>
    <button aria-label="关注 @ymtuanlive">Follow</button><span>Follows you</span>
  </div>
  <div id="tl">
    ${TWEET_NEW("ymtuanlive","1901234567890123456","My own post body.")}
  </div>
</main>
<script type="application/json">{"screen_name":"ymtuanlive","rest_id":"1901234567890123456","name":"Test User"}</script>`;

// 12-22 bufcapy 实证：计数链（following/followers）收敛出的头部 box 不含关注按钮
// （box 只有 bio/地点 153 字），按钮在另一个容器。全 pageScope 扫动作后应放行。
const PROFILE_NEW_OUTSIDE = `${NAV}${CHIP}<main role="main">
  <div id="ph">
    <div>Test User <span>@ymtuanlive</span></div>
    <div id="counts"><a href="/ymtuanlive/following">123 Following</a><a href="/ymtuanlive/followers">456 Followers</a></div>
  </div>
  <div id="actions"><button>Follow</button></div>
  <div id="tl">
    ${TWEET_NEW("ymtuanlive","1901234567890123456","My own post body.")}
  </div>
</main>
<script type="application/json">{"screen_name":"ymtuanlive","rest_id":"1901234567890123456","name":"Test User"}</script>`;

// 12-22 leo114119 实证：资料页 DOM 已无任何 rest_id（整页 HTML 0 次），但
// verified_followers 替代 /followers 仍能收敛 headerBox；uid 只能从 SSR HTML 取。
const PROFILE_SSR_UID = `${NAV}${CHIP}<main role="main">
  <div id="ph">
    <div>LeoChenX <span>@leo114119</span></div>
    <a href="/leo114119/following">9,537 正在关注</a><a href="/leo114119/verified_followers">1.6万 关注者</a>
  </div>
  <div id="actions"><button aria-label="Follow @leo114119">Follow</button></div>
  <div id="tl">${TWEET_NEW("leo114119","1901234567890999999","My own post body.")}</div>
</main>`;
const SSR_LEO_HTML = String.raw`<html><body><script>self.__r={kind:0,value:"{\"data\":{\"user_result_by_screen_name\":{\"id\":\"VXNlclJlc3VsdHM6MTY0Nzk1ODUzMTQ2MTQ4MDQ0OA==\",\"result\":{\"__typename\":\"User\",\"core\":{\"screen_name\":\"leo114119\"},\"id\":\"VXNlcjoxNjQ3OTU4NTMxNDYxNDgwNDQ4\",\"legacy\":{\"withheld_scope\":\"\"},\"relationship_perspectives\":{\"muting\":false},\"rest_id\":\"1647958531461480448\"}}}}"}};</script></body></html>`;
// /with_replies 实测：screen_name 出现 8 次，后几次 3000 字窗口混入别的 rest_id；
// 旧逻辑全窗口收集 → hits>1 → null；新逻辑只认 core 后 base64 id 与 relationship_perspectives 后的 rest_id。
const SSR_LEO_NOISY = SSR_LEO_HTML.replace("</script>", ',"screen_name\\":\\"leo114119\\",\\"rest_id\\":\\"2135355124323397650\\"</script>');
// 12-22 jjbrainloot 实证：作者名小写、SSR 规范大小写（JJBrainLoot）；旧 indexOf 精确匹配 occ=0。
const SSR_LEO_CASE = SSR_LEO_HTML.replace('\\"screen_name\\":\\"leo114119\\"','\\"screen_name\\":\\"Leo114119\\"');
// 12-31 实盘 shell-only 漂移：/with_replies 200/320KB 但 SSR 已不内嵌目标用户对象；
// 与 nightSsrSignal 同规，用同页登录态合成只读 UserByScreenName 结构化取 UID。
const SSR_SHELL_HTML = `<html><body><script>${"x".repeat(4096)}</script></body></html>`;
const GQL_LEO_BODY = JSON.stringify({data:{user:{result:{__typename:"User",rest_id:"1647958531461480448",
  id:"VXNlcjoxNjQ3OTU4NTMxNDYxNDgwNDQ4",core:{screen_name:"leo114119"},relationship_perspectives:{following:false}}}}});
const shellThenGql=(calls,body=GQL_LEO_BODY,status=200)=>async(url,init)=>{
  calls.push({url:String(url),init});
  if(String(url).includes("/graphql/")&&String(url).includes("/UserByScreenName"))
    return {status,text:async()=>body};
  return {status:200,text:async()=>SSR_SHELL_HTML};
};
(async () => {
// —— ① 新 markup 四 mode

  {
    const dom = makeDom(HOME_NEW, "https://x.com/home");
    const r = await runVisible(dom, {origin:"https://x.com",account:"@ymtuanlive",mode:"home",path:"/home"});
    ck("home.new.status", r.status === "home", r);
    ck("home.new.feed", r.selected_feed === "for_you", r);
    ck("home.new.articles", r.article_count === 2, r);
    ck("home.new.column_source", r.column_source === "main_landmark", r);
    ck("home.new.roots", Array.isArray(r.roots) && r.roots.length === 2 && r.roots[0].url === "https://x.com/author1/status/1901234567890123456" && /First post body text\./.test(r.roots[0].text || ""), JSON.stringify(r.roots));
  }
  {
    const dom = makeDom(PROFILE_NEW, "https://x.com/ymtuanlive/with_replies");
    const r = await runVisible(dom, {origin:"https://x.com",account:"@ymtuanlive",mode:"profile",
      path:"/ymtuanlive/with_replies",handle:"ymtuanlive"});
    ck("profile.new.status", r.status === "profile", r);
    ck("profile.new.uid", r.uid === "1901234567890123456", r);
    ck("profile.new.rows", Array.isArray(r.rows) && r.rows.length === 1 && r.rows[0].id === "1901234567890123456", r.rows);
    ck("profile.new.row_fields", r.rows?.[0] && r.rows[0].reply === false && r.rows[0].repost === false &&
      Number.isFinite(Date.parse(r.rows[0].timestamp)), r.rows?.[0]);
    ck("profile.new.viewport", r.activity_viewport && typeof r.activity_viewport.empty === "boolean" &&
      typeof r.activity_viewport.busy === "boolean", r.activity_viewport);
  }
  {
    const dom = makeDom(PROFILE_NEW, "https://x.com/ymtuanlive");
    const r = await runVisible(dom, {origin:"https://x.com",account:"@ymtuanlive",mode:"relationship",path:"/ymtuanlive",handle:"ymtuanlive"});
    ck("rel.new.status", r.status === "relationship", r);
    ck("rel.new.uid", r.uid === "1901234567890123456" && r.uid_source === "dom_script", r);
    ck("rel.new.viewer", r.viewer_relationship === "not_following", r);
    ck("rel.new.followback", r.followback === "confirmed" && r.followback_label === "Follows you", r);
    ck("rel.new.control", r.follow_control === "present", r);
  }
  {
    const dom = makeDom(PROFILE_NEW_MULTICELL, "https://x.com/ymtuanlive");
    const r = await runVisible(dom, {origin:"https://x.com",account:"@ymtuanlive",mode:"relationship",path:"/ymtuanlive",handle:"ymtuanlive"});
    ck("rel.multicell.status", r.status === "relationship", r);
    ck("rel.multicell.uid", r.uid === "1901234567890123456", r);
    ck("rel.multicell.viewer", r.viewer_relationship === "not_following", r);
    ck("rel.multicell.followback", r.followback === "confirmed" && r.followback_label === "Follows you", r);
  }
  {
    const dom = makeDom(PROFILE_NEW_OUTSIDE, "https://x.com/ymtuanlive");
    const r = await runVisible(dom, {origin:"https://x.com",account:"@ymtuanlive",mode:"relationship",path:"/ymtuanlive",handle:"ymtuanlive"});
    ck("rel.outside.status", r.status === "relationship", r);
    ck("rel.outside.uid", r.uid === "1901234567890123456", r);
    ck("rel.outside.viewer", r.viewer_relationship === "not_following", r);
    ck("rel.outside.followback", r.followback === "unknown", r);
  }
  {
    const dom = makeDom(PROFILE_SSR_UID, "https://x.com/leo114119/with_replies");
    dom.window.fetch = async () => ({status: 200, text: async () => SSR_LEO_CASE});
    const r = await runVisible(dom, {origin:"https://x.com",account:"@ymtuanlive",mode:"relationship",path:"/leo114119/with_replies",handle:"leo114119"});
    ck("rel.ssruid.case", r.status === "relationship" && r.uid === "1647958531461480448" && r.uid_source === "ssr_html", r);
  }
  {
    const dom = makeDom(PROFILE_SSR_UID, "https://x.com/leo114119/with_replies");
    dom.window.fetch = async () => ({status: 200, text: async () => SSR_LEO_NOISY});
    const r = await runVisible(dom, {origin:"https://x.com",account:"@ymtuanlive",mode:"relationship",path:"/leo114119/with_replies",handle:"leo114119"});
    ck("rel.ssruid.noisy", r.status === "relationship" && r.uid === "1647958531461480448" && r.uid_source === "ssr_html", r);
  }
  {
    const dom = makeDom(PROFILE_SSR_UID, "https://x.com/leo114119");
    dom.window.fetch = async () => ({status: 200, text: async () => SSR_LEO_HTML});
    const r = await runVisible(dom, {origin:"https://x.com",account:"@ymtuanlive",mode:"relationship",path:"/leo114119",handle:"leo114119"});
    ck("rel.ssruid.status", r.status === "relationship", r);
    ck("rel.ssruid.uid", r.uid === "1647958531461480448", r);
    ck("rel.ssruid.source", r.uid_source === "ssr_html", r);
    ck("rel.ssruid.control", r.viewer_relationship === "not_following" && r.follow_control === "present", r);
  }
  {
    // 12-31 shell-only 实盘形态：SSR 200 但无 screen_name/rest_id；必须落 UserByScreenName 结构化兜底。
    const dom = makeDom(PROFILE_SSR_UID, "https://x.com/leo114119/with_replies");
    dom.window.document.cookie = "ct0=test-csrf";
    const calls = [];
    dom.window.fetch = shellThenGql(calls);
    const r = await runVisible(dom, {origin:"https://x.com",account:"@ymtuanlive",mode:"relationship",path:"/leo114119/with_replies",handle:"leo114119"});
    ck("rel.shellgql.status", r.status === "relationship", r);
    ck("rel.shellgql.uid", r.uid === "1647958531461480448" && r.uid_source === "graphql_user_by_screen_name", r);
    const gql = calls.find(c=>c.url.includes("/graphql/")&&c.url.includes("/UserByScreenName"));
    ck("rel.shellgql.request", gql && decodeURIComponent(gql.url).includes('"screen_name":"leo114119"') &&
      gql.init?.credentials === "include" && gql.init?.headers?.["x-csrf-token"] === "test-csrf", gql && {url:gql.url,init:gql.init});
  }
  {
    // SSR 已给出 UID 时不追加 GraphQL 读请求。
    const dom = makeDom(PROFILE_SSR_UID, "https://x.com/leo114119/with_replies");
    dom.window.document.cookie = "ct0=test-csrf";
    const calls = [];
    dom.window.fetch = async url => { calls.push(String(url)); return {status:200,text:async()=>SSR_LEO_HTML}; };
    const r = await runVisible(dom, {origin:"https://x.com",account:"@ymtuanlive",mode:"relationship",path:"/leo114119/with_replies",handle:"leo114119"});
    ck("rel.ssruid.no_extra_gql", r.status === "relationship" && r.uid_source === "ssr_html" &&
      !calls.some(url=>url.includes("/graphql/")), {r,calls});
  }
  {
    // 控件尚未水合的重复探针不得重复打 GraphQL：同一 document/handle 的 UID 证据页内缓存复用。
    const noControl = PROFILE_SSR_UID.replace('<div id="actions"><button aria-label="Follow @leo114119">Follow</button></div>','<div id="actions"></div>');
    const dom = makeDom(noControl, "https://x.com/leo114119/with_replies");
    dom.window.document.cookie = "ct0=test-csrf";
    const calls = [];
    dom.window.fetch = shellThenGql(calls);
    const expected = {origin:"https://x.com",account:"@ymtuanlive",mode:"relationship",path:"/leo114119/with_replies",handle:"leo114119"};
    const r1 = await runVisible(dom, expected);
    const r2 = await runVisible(dom, expected);
    const gqlCalls = calls.filter(c=>c.url.includes("/graphql/")&&c.url.includes("/UserByScreenName"));
    ck("rel.shellgql.repeat_status", r1.status === "uid_unconfirmed" && r2.status === "uid_unconfirmed", {r1,r2});
    ck("rel.shellgql.repeat_single_fetch", gqlCalls.length === 1, {calls:gqlCalls.length});
  }
  {
    // GraphQL 返回对象账号不符时宁缺勿猜，仍按 uid_unconfirmed 存疑重试。
    const dom = makeDom(PROFILE_SSR_UID, "https://x.com/leo114119/with_replies");
    dom.window.document.cookie = "ct0=test-csrf";
    const calls = [];
    const wrong = JSON.stringify({data:{user:{result:{rest_id:"1647958531461480448",core:{screen_name:"otheruser"},relationship_perspectives:{following:false}}}}});
    dom.window.fetch = shellThenGql(calls,wrong);
    const r = await runVisible(dom, {origin:"https://x.com",account:"@ymtuanlive",mode:"relationship",path:"/leo114119/with_replies",handle:"leo114119"});
    ck("rel.shellgql.wrong_user", r.status === "uid_unconfirmed", r);
  }
  {
    const dom = makeDom(PROFILE_SSR_UID, "https://x.com/leo114119");
    dom.window.fetch = async () => ({status: 404, text: async () => ""});
    const r = await runVisible(dom, {origin:"https://x.com",account:"@ymtuanlive",mode:"relationship",path:"/leo114119",handle:"leo114119"});
    ck("rel.ssruid.fetch404", r.status === "uid_unconfirmed", r);
  }
  {
    const dom = makeDom(THREAD_NEW, "https://x.com/author1/status/1901234567890123456");
    const r = await runVisible(dom, {origin:"https://x.com",account:"@ymtuanlive",mode:"thread",
      path:"/author1/status/1901234567890123456"});
    ck("thread.new.status", r.status === "thread", r);
    ck("thread.new.replies", Array.isArray(r.replies) && r.replies.length === 1 &&
      r.replies[0].id === "1901234567890123457", r.replies);
    ck("thread.new.root_count", r.reply_diagnostic?.root_reply_count === 5, r.reply_diagnostic);
    ck("thread.new.root", r.root && r.root.handle === "author1" && r.root.id === "1901234567890123456", r.root);
  }
// —— ② legacy testid 并联 + ③ 降级 + ④ 矛盾

  {
    const dom = makeDom(HOME_LEGACY, "https://x.com/home");
    const r = await runVisible(dom, {origin:"https://x.com",account:"@ymtuanlive",mode:"home",path:"/home"}, null);
    ck("legacy.home.status", r.status === "home", r);
    ck("legacy.home.feed", r.selected_feed === "for_you", r);
    ck("legacy.home.column", r.column_source === "testid", r);
  }
  {
    // 身份单证据（仅 nav 锚，无账号行）→ uncertain → account_unconfirmed 存疑不判死
    const dom = makeDom(`${NAV}<main role="main"><div role="tab" aria-selected="true">For you</div>
      ${TWEET_NEW("author1","1901234567890123456","Body.")}</main>`, "https://x.com/home");
    const r = await runVisible(dom, {origin:"https://x.com",account:"@ymtuanlive",mode:"home",path:"/home"});
    ck("degrade.identity_single", r.status === "account_unconfirmed", r);
  }
  {
    // profile 控件缺席 → uid_unconfirmed（存疑族）
    const dom = makeDom(PROFILE_NEW.replace("<button>Follow</button>",""), "https://x.com/ymtuanlive/with_replies");
    const r = await runVisible(dom, {origin:"https://x.com",account:"@ymtuanlive",mode:"profile",
      path:"/ymtuanlive/with_replies",handle:"ymtuanlive"});
    ck("degrade.control_absent", r.status === "uid_unconfirmed", r);
  }
  {
    // profile 无 script JSON → uid 取不到 → uid_unconfirmed
    const dom = makeDom(PROFILE_NEW.replace(/<script[\s\S]*?<\/script>/,""), "https://x.com/ymtuanlive/with_replies");
    const r = await runVisible(dom, {origin:"https://x.com",account:"@ymtuanlive",mode:"profile",
      path:"/ymtuanlive/with_replies",handle:"ymtuanlive"});
    ck("degrade.uid_absent", r.status === "uid_unconfirmed", r);
  }
  {
    // 错号：nav 指向他人 → account_mismatch 优先于一切
    const evilNav = NAV.replace('href="/ymtuanlive"','href="/eviluser"');
    const dom = makeDom(`${evilNav}${CHIP}<main role="main"><div role="tab" aria-selected="true">For you</div>
      ${TWEET_NEW("author1","1901234567890123456","Body.")}</main>`, "https://x.com/home");
    const r = await runVisible(dom, {origin:"https://x.com",account:"@ymtuanlive",mode:"home",path:"/home"});
    ck("conflict.wrong_account", r.status === "account_mismatch", r);
  }
  {
    // 正文提取：time 缺失走 snowflake（TWEET_NEW 本就无 time 元素）+
    // repost/explicitPeer 行为
    const repostArticle = `<article role="none"><div>
      <div>author1 reposted</div>
      <div><a href="/author2"><span>author2 name</span></a><a href="/author2"><span>@author2</span></a>
        <a href="/author2/status/1901234567890123459"><span>1h</span></a></div>
      <div lang="en">Original post body.</div></div></article>`;
    const replyArticle = `<article role="none"><div>
      <div>Replying to <a href="/peer1">@peer1</a></div>
      <div><a href="/ymtuanlive"><span>ymtuanlive name</span></a><a href="/ymtuanlive"><span>@ymtuanlive</span></a>
        <a href="/ymtuanlive/status/1901234567890123460"><span>1h</span></a></div>
      <div lang="en">Reply body text.</div></div></article>`;
    const dom = makeDom(`${NAV}${CHIP}<main role="main">
      <div id="ph"><div>Test User <span>@ymtuanlive</span></div>
        <a href="/ymtuanlive/following">1 Following</a><a href="/ymtuanlive/followers">2 Followers</a><button>Follow</button></div>
      <div id="tl">${TWEET_NEW("ymtuanlive","1901234567890123456","My own post body.")}
        ${repostArticle}${replyArticle}</div>
    </main><script type="application/json">{"screen_name":"ymtuanlive","rest_id":"1901234567890123456"}</script>`,
      "https://x.com/ymtuanlive/with_replies");
    const r = await runVisible(dom, {origin:"https://x.com",account:"@ymtuanlive",mode:"profile",
      path:"/ymtuanlive/with_replies",handle:"ymtuanlive"});
    ck("rows.mixed.status", r.status === "profile", r);
    const byId = Object.fromEntries((r.rows||[]).map(x=>[x.id,x]));
    ck("rows.own", byId["1901234567890123456"] && byId["1901234567890123456"].reply === false, r.rows);
    ck("rows.repost", byId["1901234567890123459"] && byId["1901234567890123459"].repost === true &&
      byId["1901234567890123459"].reply === false, byId["1901234567890123459"]);
    ck("rows.reply", byId["1901234567890123460"] && byId["1901234567890123460"].reply === true &&
      byId["1901234567890123460"].peer === "peer1", byId["1901234567890123460"]);
    ck("rows.timestamps", Object.values(byId).every(x=>Number.isFinite(Date.parse(x.timestamp))),
      Object.values(byId).map(x=>x.timestamp));
  }
  {
    // 12-22 xuanbai350 实证：新版 with_replies 无连接线、无 "Replying to" 文案；
    // 父帖与本人回复同处一个 LI 容器（ul>li 内 2 个 article）→ 前一个 article 作者即 peer。
    const parentArt = `<article role="none"><div>
      <div><a href="/allinsemi"><span>借个火</span></a><a href="/allinsemi"><span>@allinsemi</span></a>
        <a href="/allinsemi/status/1901234567890123470"><span>13h</span></a></div>
      <div lang="en">Parent post body.</div></div></article>`;
    const ownReply = `<article role="none"><div>
      <div><a href="/ymtuanlive"><span>ymtuanlive name</span></a><a href="/ymtuanlive"><span>@ymtuanlive</span></a>
        <a href="/ymtuanlive/status/1901234567890123471"><span>5s</span></a></div>
      <div lang="en">Own reply body text.</div></div></article>`;
    const dom = makeDom(`${NAV}${CHIP}<main role="main">
      <div id="ph"><div>Test User <span>@ymtuanlive</span></div>
        <a href="/ymtuanlive/following">1 Following</a><a href="/ymtuanlive/followers">2 Followers</a><button>Follow</button></div>
      <ul class="convo"><li><div>${parentArt}</div><div>${ownReply}</div></li></ul>
    </main><script type="application/json">{"screen_name":"ymtuanlive","rest_id":"1901234567890123456"}</script>`,
      "https://x.com/ymtuanlive/with_replies");
    const r = await runVisible(dom, {origin:"https://x.com",account:"@ymtuanlive",mode:"profile",
      path:"/ymtuanlive/with_replies",handle:"ymtuanlive"});
    const row = (r.rows||[]).find(x=>x.id==="1901234567890123471");
    ck("rows.container_reply", r.status === "profile" && row && row.reply === true && row.peer === "allinsemi",
      {status:r.status, row});
  }
// —— ⑤ hydration 死亡取证（census 数据源行为级 + 接线静态断言）

  {
    const dom = makeDom(HOME_NEW, "https://x.com/home");
    const census = dom.window.eval("(" + MOD.forensicsSource + ")")(
      {basics:true,census:true,links:true,aria:false,skeleton:false,compose:false});
    ck("death.census.testid0", census.testid_census && census.testid_census.total === 0, census.testid_census);
    ck("death.census.basics", census.readyState === "complete" && typeof census.body_text === "string", census.readyState);
    ck("death.census.nav", census.profile_links?.nav_anchors?.total >= 10, census.profile_links?.nav_anchors?.total);
    ck("death.census.own", census.profile_links?.ymtuanlive?.total >= 1, census.profile_links?.ymtuanlive?.total);
    const proof = dom.window.eval("(" + MOD.source + ")")("@ymtuanlive", null);
    ck("death.identity.hits", proof.hits >= 2 && proof.contradictions === 0, {hits:proof.hits,contra:proof.contradictions});
  }
  ck("wire.probe_identity_src", GC_SRC.includes("globalThis.YangmaoIdentityProof?.source"), "");
  ck("wire.profile_uid_gql_surface", GC_SRC.includes('["UserByScreenName","profile"]'), "");
  // —— ⑦ SW 直引 proof 通道（12-21 CSP 修复回归门）——
  {
    // proof 对象由 SW func 直引产出（与页内 eval 同函数同参），优先于
    // identitySrc——传入 confirmed proof 时 eval 结果被旁路。
    const dom = makeDom(HOME_NEW, "https://x.com/home");
    const swProof = dom.window.eval("(" + MOD.source + ")")("@ymtuanlive", "https://x.com/home");
    ck("proof.src.confirmed", swProof.verdict === "confirmed" && swProof.hits >= 2, swProof);
    const r1 = await runVisible(dom, {origin:"https://x.com",account:"@ymtuanlive",mode:"home",path:"/home"}, MOD.source, swProof);
    ck("proof.passed_priority", r1.status === "home", r1);
    // 传 null 回落 eval：identitySrc 有效时行为同现状（既有用例全走此径）。
    const dom2 = makeDom(HOME_NEW, "https://x.com/home");
    const r2 = await runVisible(dom2, {origin:"https://x.com",account:"@ymtuanlive",mode:"home",path:"/home"}, MOD.source, null);
    ck("proof.null_fallback_eval", r2.status === "home", r2);
    // eval 死（CSP 形态：identitySrc 是死字符串）但 proof 在 → home 可达。
    const dom3 = makeDom(HOME_NEW, "https://x.com/home");
    const r3 = await runVisible(dom3, {origin:"https://x.com",account:"@ymtuanlive",mode:"home",path:"/home"}, "deadbeef", swProof);
    ck("proof.eval_dead_still_home", r3.status === "home", r3);
    // eval 死且 proof 缺 → 双通道皆灭 → account_unconfirmed（存疑不判死）。
    const dom4 = makeDom(HOME_NEW, "https://x.com/home");
    const r4 = await runVisible(dom4, {origin:"https://x.com",account:"@ymtuanlive",mode:"home",path:"/home"}, "deadbeef", null);
    ck("proof.both_dead_unconfirmed", r4.status === "account_unconfirmed", r4);
    // verdict=wrong → account_mismatch 优先（与 eval 路径同判定矩阵）。
    const wrongProof = {...swProof, verdict:"wrong", contradictions:1};
    const dom5 = makeDom(HOME_NEW, "https://x.com/home");
    const r5 = await runVisible(dom5, {origin:"https://x.com",account:"@ymtuanlive",mode:"home",path:"/home"}, "deadbeef", wrongProof);
    ck("proof.wrong_mismatch", r5.status === "account_mismatch", r5);
  }
  ck("wire.probe_identity_inpage", GC_SRC.includes("YangmaoIdentityProof?.inPage") &&
    GC_SRC.includes("identityProof") && GC_SRC.includes("func:proofFn"), "");
  ck("wire.probe_passes_proof", GC_SRC.includes("YangmaoIdentityProof?.source,identityProof"), "");
  ck("wire.death_census", GC_SRC.includes("census:deathCensus"), "");
  ck("wire.death_evidence_fn", GC_SRC.includes("growthHomeDeathEvidence"));
  ck("wire.death_forensics", GC_SRC.includes("YangmaoIdentityProof?.domForensics") &&
    GC_SRC.includes("YangmaoIdentityProof?.inPage"), "");
  // —— ⑥ visibility 超时退化（vm 沙箱提取 awaitVisible + 假时钟行为级）
  {
    const start = XT_SRC.indexOf("async function awaitVisible");
    const end = XT_SRC.indexOf("function guard(", start);
    ck("xt.awaitVisible.extract", start > 0 && end > start, {start, end});
    if (start > 0 && end > start) {
      const fnSrc = XT_SRC.slice(start, end);
      let fakeNow = 1_000_000;
      const winId = 42, tabId = 7, expectedUrl = "https://x.com/i/lists/160";
      const sandbox = {
        console,
        Date: {now: () => fakeNow},
        VISIBILITY_WAIT_CAP_MS: 10 * 60 * 1000,
        activationTelemetry: {window_birth: {at: 1, document: {visibility: "hidden"}, window: {id: winId, state: "normal", focused: false}}},
        win: {id: winId},
        token: "tok", job: {id: 1}, lease: "lease", ep: "ep",
        assertWindow: () => {}, guardStop: () => {},
        waiting: async () => { fakeNow += 120000; },
        call: async () => ({}),
        tabLedger: {annotate: async () => {}},
        chrome: {
          tabs: {get: async () => ({incognito: false, windowId: winId, id: tabId,
            url: expectedUrl, pendingUrl: null, status: "complete", active: true})},
          scripting: {executeScript: async () => ([{documentId: "doc1", frameId: 0, result: "hidden", error: null}])},
          windows: {
            get: async () => ({id: winId, state: "normal", focused: false, left: 0, top: 0, width: 800, height: 600, type: "normal"}),
            getAll: async () => [{id: 99, focused: true, state: "normal"}],
          },
        },
      };
      sandbox.globalThis = sandbox;
      vm.createContext(sandbox);
      const fn = vm.runInContext(fnSrc + ";awaitVisible", sandbox);
      let threw = null;
      try { await fn(tabId, expectedUrl, null, "during_capture"); }
      catch (e) { threw = e; }
      ck("vis.timeout.threw", threw && threw.message === "list_intake_document_changed", threw && threw.message);
      const vt = threw?.visibilityTimeout;
      ck("vis.timeout.evidence", !!vt && vt.phase === "during_capture" &&
        vt.waited_ms >= vt.cap_ms && vt.cap_ms === 600000 &&
        vt.last_visibility_state === "hidden" &&
        vt.window?.id === winId && vt.window?.focused === false &&
        vt.tab?.status === "complete" && vt.tab?.url === expectedUrl &&
        vt.foreground_window?.id === 99 &&
        vt.window_birth?.document?.visibility === "hidden", vt);
    }
  }
  ck("wire.xt_cap", XT_SRC.includes("VISIBILITY_WAIT_CAP_MS") && XT_SRC.includes("10*60*1000"), "");
  ck("wire.xt_throw", XT_SRC.includes("err.visibilityTimeout") && XT_SRC.includes("list_intake_document_changed"), "");
  ck("wire.xt_detail", XT_SRC.includes("visibility_timeout:error.visibilityTimeout"), "");
  ck("wire.xt_birth", XT_SRC.includes("window_birth"), "");
  console.log('growth-visible-check: '+pass+' pass, '+failn+' fail');
  process.exit(failn ? 1 : 0);
})();

