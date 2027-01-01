// following-scan harness（Issue #373 全量 following 扫描回归门）。
// 从真实 browser-extension/relationship-following-scan.js 提取 chromeFollowingScanPage 在 vm 里跑
//（假 __ymGqlHook/fetch/location/document），覆盖：
//  - 计数双源不一致 / 账号不符 / 模板缺失 / uid 模板错位 → 一律 fail-closed 不出页数据；
//  - 正常分页：user 条目解析、rp/legacy 冲突 → unknown、底部游标、malformed 计数；
//  - cursor 续页时 variables.cursor 注入与首页删除；
//  - 非 200 / 429 → rate_limited 或 http_error，绝不静默成功。
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const SRC = fs.readFileSync(path.join(__dirname, "..", "browser-extension", "relationship-following-scan.js"), "utf8");
let pass = 0, failn = 0;
function ck(name, cond, extra) {
  if (cond) pass++;
  else { failn++; console.log("FAIL", name, extra || ""); }
}

const A = SRC.indexOf("async function chromeFollowingScanPage(");
const B = SRC.indexOf("if (typeof globalThis");
ck("提取 chromeFollowingScanPage 源码块", A >= 0 && B > A, `a=${A} b=${B}`);
const FN = SRC.slice(A, B);

const ACCOUNT_UID = "900";
const HANDLE = "ymtuanlive";
const URL_FOLLOWING = "https://x.com/ymtuanlive/following";

function gqlUrl(op, variables) {
  return `https://x.com/i/api/graphql/AbCdEf/${op}?variables=${encodeURIComponent(JSON.stringify(variables))}&features=${encodeURIComponent("{}")}`;
}
function userEntry(uid, screen, { rp = null, legacy = null, entryId } = {}) {
  const result = {
    __typename: "User",
    rest_id: uid,
    core: { screen_name: screen, name: screen },
  };
  if (rp != null) result.relationship_perspectives = { followed_by: rp };
  if (legacy != null) result.legacy = { followed_by: legacy, screen_name: screen };
  return { entryId: entryId || ("user-" + uid), content: { itemContent: { itemType: "TimelineUser", user_results: { result } } } };
}
function timelinePayload(entries) {
  return {
    data: { user: { result: { timeline_v2: { timeline: { instructions: [{ type: "TimelineAddEntries", entries }] } } } } },
  };
}
function accountPayload({ screen = HANDLE, uid = ACCOUNT_UID, relCount = 300, friendsCount = 300 } = {}) {
  return {
    data: { user: { result: {
      __typename: "User", rest_id: uid,
      core: { screen_name: screen },
      relationship_counts: { followers: 10, following: relCount },
      legacy: { screen_name: screen, friends_count: friendsCount },
    } } },
  };
}

async function runPage({ hookEntries = [], fetchMap = {}, cookie = "ct0=tok", href = URL_FOLLOWING, input = {} } = {}) {
  const sandbox = {
    window: { __ymGqlHook: { version: 1, entries: hookEntries } },
    location: { href },
    document: { cookie, visibilityState: "visible" },
    navigator: { language: "en" },
    URL, JSON, Number, String, Array, Object, RegExp, Math, Promise, Error, Date, setTimeout: (fn) => fn(),
    fetch: async (url) => {
      const key = Object.keys(fetchMap).find(k => String(url).startsWith(k) || String(url) === k);
      if (!key) return { status: 404, text: async () => "not found" };
      const v = fetchMap[key];
      if (v.throw) throw new Error(v.throw);
      return { status: v.status, text: async () => v.body };
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(FN + "\n;globalThis.__scan=chromeFollowingScanPage;", sandbox);
  const raw = await sandbox.__scan({ url: href, handle: HANDLE, ...input });
  return JSON.parse(raw);
}

function captured(op, variables) {
  return { op, status: 200, url: gqlUrl(op, variables) };
}

(async () => {
  // ---- 1. 正常首页：计数+用户+游标 ----
  {
    const accUrl = gqlUrl("UserByScreenName", { screen_name: HANDLE });
    const folUrl = gqlUrl("Following", { userId: ACCOUNT_UID, count: 20 });
    const entries = [
      userEntry("101", "alice", { rp: false, legacy: false }),
      userEntry("102", "bob", { rp: true, legacy: true }),
      userEntry("103", "carol", { rp: true, legacy: false }), // 冲突 → unknown
      userEntry("104", "dave", {}),                          // 无任何信号 → unknown
      { entryId: "cursor-bottom-1", content: { cursorType: "Bottom", value: "CURSOR2" } },
      { entryId: "user-bad", content: { itemContent: { itemType: "TimelineUser", user_results: { result: { legacy: {} } } } } },
    ];
    const res = await runPage({
      hookEntries: [captured("UserByScreenName", { screen_name: HANDLE }), captured("Following", { userId: ACCOUNT_UID, count: 20 })],
      fetchMap: {
        [accUrl]: { status: 200, body: JSON.stringify(accountPayload({})) },
        [folUrl]: { status: 200, body: JSON.stringify(timelinePayload(entries)) },
      },
    });
    ck("正常首页返回 page", res.status === "page", JSON.stringify(res).slice(0, 300));
    ck("account_uid 正确", res.account_uid === ACCOUNT_UID, res.account_uid);
    ck("expected_count=300", res.expected_count === 300, res.expected_count);
    ck("解析出 4 个有效用户", res.users && res.users.length === 4, res.users && res.users.length);
    const byUid = Object.fromEntries((res.users || []).map(u => [u.uid, u]));
    ck("alice followback=no", byUid["101"] && byUid["101"].followback === "no");
    ck("bob followback=yes", byUid["102"] && byUid["102"].followback === "yes");
    ck("carol rp/legacy 冲突 → unknown", byUid["103"] && byUid["103"].followback === "unknown");
    ck("dave 无信号 → unknown", byUid["104"] && byUid["104"].followback === "unknown");
    ck("bad uid 计入 malformed", res.diagnostics && res.diagnostics.malformed_user_entries === 1, res.diagnostics && res.diagnostics.malformed_user_entries);
    ck("底部游标 CURSOR2", res.bottom_cursor === "CURSOR2", res.bottom_cursor);
    ck("alice 证据带双源字段", byUid["101"] && byUid["101"].evidence && byUid["101"].evidence.relationship_perspectives_followed_by === false && byUid["101"].evidence.legacy_followed_by === false);
  }

  // ---- 2. 计数双源不一致 → count_unconfirmed ----
  {
    const accUrl = gqlUrl("UserByScreenName", { screen_name: HANDLE });
    const res = await runPage({
      hookEntries: [captured("UserByScreenName", { screen_name: HANDLE }), captured("Following", { userId: ACCOUNT_UID })],
      fetchMap: { [accUrl]: { status: 200, body: JSON.stringify(accountPayload({ relCount: 300, friendsCount: 299 })) } },
    });
    ck("计数不一致 → count_unconfirmed", res.status === "count_unconfirmed", res.status);
  }

  // ---- 3. 账号模板缺失 → 静态合同兜底；合同不可达仍 fail-closed ----
  {
    const res = await runPage({ hookEntries: [captured("Following", { userId: ACCOUNT_UID })] });
    ck("无捕获且静态合同 404 → account_unconfirmed", res.status === "account_unconfirmed", res.status);
    ck("诊断带 hook_ops 证据", res.diagnostics && Array.isArray(res.diagnostics.hook_ops) && res.diagnostics.hook_ops.includes("Following"), JSON.stringify(res.diagnostics));
  }

  // ---- 3b. 静态合同成功：无捕获也能确认账号计数 ----
  {
    let staticUrl = null;
    const folVars = { userId: ACCOUNT_UID, count: 20 };
    const folUrl = gqlUrl("Following", folVars);
    const entries = [userEntry("101", "alice", { rp: false, legacy: false }), { entryId: "cursor-bottom-1", content: { cursorType: "Bottom", value: "" } }];
    const sandbox = {
      window: { __ymGqlHook: { version: 1, entries: [captured("Following", folVars)] } },
      location: { href: URL_FOLLOWING },
      document: { cookie: "ct0=tok", visibilityState: "visible" },
      navigator: { language: "en" },
      URL, JSON, Number, String, Array, Object, RegExp, Math, Promise, Error, Date, setTimeout: (fn) => fn(),
      fetch: async (url) => {
        const u = String(url);
        if (u.includes("/UserByScreenName")) { staticUrl = u; return { status: 200, text: async () => JSON.stringify(accountPayload({})) }; }
        return { status: 200, text: async () => JSON.stringify(timelinePayload(entries)) };
      },
    };
    vm.createContext(sandbox);
    vm.runInContext(FN + "\n;globalThis.__scan=chromeFollowingScanPage;", sandbox);
    const res = JSON.parse(await sandbox.__scan({ url: URL_FOLLOWING, handle: HANDLE }));
    ck("静态合同兜底返回 page", res.status === "page", res.status + " " + JSON.stringify(res.diagnostics || {}).slice(0, 200));
    ck("静态合同 url 含固定 queryId", staticUrl && staticUrl.includes("/graphql/AMIBMjtxEEATh4z8V9GtRg/UserByScreenName"), staticUrl);
    const sv = staticUrl ? JSON.parse(new URL(staticUrl).searchParams.get("variables")) : {};
    ck("variables.screen_name locked to ymtuanlive", sv.screen_name === "ymtuanlive", JSON.stringify(sv));
    ck("account_template_source 标记静态合同", res.diagnostics && res.diagnostics.account_template_source === "static_user_by_screen_name_contract", res.diagnostics && res.diagnostics.account_template_source);
    ck("expected_count=300", res.expected_count === 300, res.expected_count);
  }

  // ---- 3c. 他账号捕获模板被重写为本号 ----
  {
    let rewrittenUrl = null;
    const folVars = { userId: ACCOUNT_UID, count: 20 };
    const entries = [userEntry("101", "alice", { rp: false }), { entryId: "cursor-bottom-1", content: { cursorType: "Bottom", value: "" } }];
    const sandbox = {
      window: { __ymGqlHook: { version: 1, entries: [
        captured("UserByScreenName", { screen_name: "someoneelse", withGrokTranslatedBio: true }),
        captured("Following", folVars),
      ] } },
      location: { href: URL_FOLLOWING },
      document: { cookie: "ct0=tok", visibilityState: "visible" },
      navigator: { language: "en" },
      URL, JSON, Number, String, Array, Object, RegExp, Math, Promise, Error, Date, setTimeout: (fn) => fn(),
      fetch: async (url) => {
        const u = String(url);
        if (u.includes("/UserByScreenName")) { rewrittenUrl = u; return { status: 200, text: async () => JSON.stringify(accountPayload({})) }; }
        return { status: 200, text: async () => JSON.stringify(timelinePayload(entries)) };
      },
    };
    vm.createContext(sandbox);
    vm.runInContext(FN + "\n;globalThis.__scan=chromeFollowingScanPage;", sandbox);
    const res = JSON.parse(await sandbox.__scan({ url: URL_FOLLOWING, handle: HANDLE }));
    ck("他账号模板重写后返回 page", res.status === "page", res.status);
    const rw = rewrittenUrl ? JSON.parse(new URL(rewrittenUrl).searchParams.get("variables")) : {};
    ck("variables.screen_name 重写为 ymtuanlive", rw.screen_name === "ymtuanlive", JSON.stringify(rw));
    ck("其余 variables 字段逐字段保留", rw.withGrokTranslatedBio === true, JSON.stringify(rw));
    ck("标记 captured 来源", res.diagnostics && res.diagnostics.account_template_source === "captured_user_by_screen_name", res.diagnostics && res.diagnostics.account_template_source);
  }

  // ---- 4. Following 模板 uid 错位 → fail-closed ----
  {
    const accUrl = gqlUrl("UserByScreenName", { screen_name: HANDLE });
    const res = await runPage({
      hookEntries: [captured("UserByScreenName", { screen_name: HANDLE }), captured("Following", { userId: "999999" })],
      fetchMap: { [accUrl]: { status: 200, body: JSON.stringify(accountPayload({})) } },
    });
    // uid 不匹配的模板不得被采用（validate 拒绝），应为 following_template_absent
    ck("uid 错位模板不被采用", res.status === "following_template_absent", res.status);
  }

  // ---- 5. 服务端已给 uid/count 时跳过账号重取，cursor 注入 variables ----
  {
    const folVars = { userId: ACCOUNT_UID, count: 20 };
    const folUrl = gqlUrl("Following", folVars);
    const entries = [userEntry("105", "erin", { rp: false }), { entryId: "cursor-bottom-1", content: { cursorType: "Bottom", value: "" } }];
    let seenUrl = null;
    const sandbox = {
      window: { __ymGqlHook: { version: 1, entries: [captured("Following", folVars)] } },
      location: { href: URL_FOLLOWING },
      document: { cookie: "ct0=tok", visibilityState: "visible" },
      navigator: { language: "en" },
      URL, JSON, Number, String, Array, Object, RegExp, Math, Promise, Error, Date, setTimeout: (fn) => fn(),
      fetch: async (url) => {
        seenUrl = String(url);
        return { status: 200, text: async () => JSON.stringify(timelinePayload(entries)) };
      },
    };
    vm.createContext(sandbox);
    vm.runInContext(FN + "\n;globalThis.__scan=chromeFollowingScanPage;", sandbox);
    const raw = await sandbox.__scan({ url: URL_FOLLOWING, handle: HANDLE, cursor: "CURSOR2", account_uid: ACCOUNT_UID, expected_count: 300 });
    const res = JSON.parse(raw);
    ck("续页返回 page", res.status === "page", res.status);
    const sentVars = JSON.parse(new URL(seenUrl).searchParams.get("variables"));
    ck("cursor 注入 variables", sentVars.cursor === "CURSOR2", JSON.stringify(sentVars));
    ck("cursor 为空字符串时 bottom_cursor 为 null", res.bottom_cursor == null, res.bottom_cursor);
    ck("erin 仅 rp=false → no", res.users[0].followback === "no", res.users[0].followback);
  }

  // ---- 6. 429 → rate_limited ----
  {
    const folVars = { userId: ACCOUNT_UID, count: 20 };
    const folUrl = gqlUrl("Following", folVars);
    const res = await runPage({
      input: { account_uid: ACCOUNT_UID, expected_count: 300 },
      hookEntries: [captured("Following", folVars)],
      fetchMap: { [folUrl]: { status: 429, body: "rate limited" } },
    });
    ck("429 → rate_limited", res.status === "rate_limited", res.status);
  }

  // ---- 7. 错误文档 / hook 缺失 ----
  {
    const res = await runPage({ href: "https://x.com/other/following", input: { url: "https://x.com/other/following" } });
    // input.url 与 href 相同则不报 wrong_document；传不同 url 才报
    const res2 = await runPage({ href: URL_FOLLOWING, input: { url: "https://x.com/elsewhere" } });
    ck("url 不一致 → wrong_document", res2.status === "wrong_document", res2.status);
    void res;
    const sandbox = {
      window: {},
      location: { href: URL_FOLLOWING },
      document: { cookie: "ct0=tok", visibilityState: "visible" },
      navigator: { language: "en" },
      URL, JSON, Number, String, Array, Object, RegExp, Math, Promise, Error, Date, setTimeout: (fn) => fn(),
      fetch: async () => ({ status: 200, text: async () => "{}" }),
    };
    vm.createContext(sandbox);
    vm.runInContext(FN + "\n;globalThis.__scan=chromeFollowingScanPage;", sandbox);
    const res3 = JSON.parse(await sandbox.__scan({ url: URL_FOLLOWING, handle: HANDLE }));
    ck("hook 缺失 → hook_uninstalled", res3.status === "hook_uninstalled", res3.status);
  }

  // ---- 8. 传输层 busy 语义（2027-01-01 车道饿死回归）----
  // alarm 每拍顶部 void scanTransport.poll() 后,同一同步段内关系车道闸门读取
  // busy():busy 必须在首个 await 之后才可能置位(仅真实扫页执行期),否则闸门
  // 每拍必见 true,follow/unfollow 尾巴被确定性饿死。
  {
    const sandbox = {
      chrome: { scripting: {} },
      window: {}, location: { href: URL_FOLLOWING },
      document: { cookie: "", visibilityState: "visible" },
      navigator: { language: "en" },
      URL, JSON, Number, String, Array, Object, RegExp, Math, Promise, Error, Date,
      setTimeout: (fn) => fn(), clearTimeout: () => {},
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ job: null }), text: async () => "{\"job\":null}" }),
      console,
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(SRC, sandbox);
    ck("传输工厂已注册", typeof sandbox.YangmaoFollowingScanTransport === "object" &&
      typeof sandbox.YangmaoFollowingScanTransport.create === "function");
    const transport = sandbox.YangmaoFollowingScanTransport.create({
      pairingToken: async () => "tok", waiting: async () => {}, reloading: () => false,
    });
    const pending = transport.poll();
    ck("poll 同步段不置 busy(闸门不被饿死)", transport.busy() === false);
    await pending;
    ck("无单时 poll 完成后 busy 仍为 false", transport.busy() === false);
  }

  console.log(`PASS ${pass} FAIL ${failn}`);
  process.exit(failn ? 1 : 0);
})().catch(e => { console.error("harness error", e); process.exit(1); });
